import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Finding, ReproRun } from "../../shared/types.js";
import { findingPath } from "../../shared/findings.js";
import { isSlackDirectMessageChannel } from "../../shared/slack-agent.js";
import type { CatalogRow, CatalogStore, CatalogValue } from "./catalog-store.js";
import { requireSlackReviewer, type SlackFindingDependencies } from "./slack-finding-actions.js";
import { escapeSlack, slackCall, SlackApiError } from "./slack.js";
import { HttpError } from "./validation.js";

const slackId = z.string().regex(/^[A-Z][A-Z0-9]{1,199}$/);
const timestamp = z.string().regex(/^\d{1,20}\.\d{1,6}$/);
export const slackMessageSchema = z.object({ team_id: slackId, channel_id: slackId, message_ts: timestamp }).strict();
export const slackRetestSchema = z.object({ findingId: z.string().min(1), slackMessage: slackMessageSchema }).strict();
const leaseMs = 120_000;
const requestLifetimeMs = 60 * 60_000;
type Origin = z.infer<typeof slackMessageSchema>;

function requestId(origin: Origin) {
  return createHash("sha256").update(JSON.stringify(origin)).digest("hex");
}

/** Records only an ingress-verified request; the tool cannot manufacture a delivery destination. */
export async function rememberSlackRetestOrigin(store: CatalogStore, input: Origin & { thread_ts: string; user_id: string }) {
  const origin = slackMessageSchema.parse({ team_id: input.team_id, channel_id: input.channel_id, message_ts: input.message_ts });
  timestamp.parse(input.thread_ts);
  slackId.parse(input.user_id);
  await store.batch([{ sql: `INSERT OR IGNORE INTO slack_retest_requests
    (id, team_id, channel_id, message_ts, thread_ts, user_id, authorized_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  values: [requestId(origin), origin.team_id, origin.channel_id, origin.message_ts, input.thread_ts, input.user_id, new Date().toISOString()] }]);
}

type Dependencies = SlackFindingDependencies & {
  startRepro: (findingId: string, reproRunId: string) => Promise<unknown>;
  getRun: (id: string) => Pick<ReproRun, "id" | "findingId" | "finishedAt" | "outcome" | "summary"> | null |
    Promise<Pick<ReproRun, "id" | "findingId" | "finishedAt" | "outcome" | "summary"> | null>;
  enqueue: (id: string) => Promise<void>;
};

/** Owns durable retest execution and terminal Slack delivery independently of model polling. */
export function createSlackRetests(deps: Dependencies) {
  const rows = (sql: string, values: CatalogValue[] = []) => deps.store.all(sql, values);
  const execute = (sql: string, values: CatalogValue[] = []) => deps.store.batch([{ sql, values }]);

  async function connection(request: CatalogRow) {
    const read = async () => (await rows("SELECT slack_team_id, slack_channel_id, slack_access_token FROM settings WHERE id=1"))[0];
    const before = await read();
    if (!before?.slack_access_token || before.slack_team_id !== request.team_id ||
      (before.slack_channel_id !== request.channel_id && !isSlackDirectMessageChannel(String(request.channel_id))))
      throw new HttpError(403, "The Slack request no longer belongs to this tenant's configured channel or direct messages.");
    const token = await deps.token();
    await requireSlackReviewer({ store: deps.store, userId: String(request.user_id),
      lookupUser: user => slackCall(deps.apiUrl, token, "users.info", new URLSearchParams({ user })) });
    const current = await read();
    if (current?.slack_team_id !== before.slack_team_id || current.slack_channel_id !== before.slack_channel_id ||
      current.slack_access_token !== before.slack_access_token)
      throw new HttpError(409, "The Slack connection changed while authorizing this retest.");
    return token;
  }

  async function request(value: unknown) {
    const parsed = slackRetestSchema.safeParse(value);
    if (!parsed.success) throw new HttpError(400, "Provide findingId and the exact team_id, channel_id and message_ts from slack_context.");
    const input = parsed.data;
    const id = requestId(input.slackMessage);
    const [origin] = await rows("SELECT * FROM slack_retest_requests WHERE id=?", [id]);
    if (!origin) throw new HttpError(403, "No verified Slack request matches these request identifiers.");
    await connection(origin);
    const finding = await deps.getFinding(input.findingId);
    if (!finding || finding.archivedAt) throw new HttpError(404, "Finding unavailable.");
    if (origin.finding_id && origin.finding_id !== finding.id)
      throw new HttpError(409, "This Slack request already owns another retest.");
    if (origin.state === "authorized" && Date.parse(String(origin.authorized_at)) < Date.now() - requestLifetimeMs)
      throw new HttpError(409, "This Slack request expired. Send Bugspray a new message to request a retest.");
    const reproRunId = `repro_${id.slice(0, 32)}`;
    await execute(`UPDATE slack_retest_requests SET finding_id=?, repro_run_id=?, state='queued'
      WHERE id=? AND state='authorized'`, [finding.id, reproRunId, id]);
    const [current] = await rows("SELECT * FROM slack_retest_requests WHERE id=?", [id]);
    if (!current || current.finding_id !== finding.id) throw new HttpError(409, "This Slack request already owns another retest.");
    // The durable row is the outbox; reconciliation recovers an interrupted queue send.
    await deps.enqueue(id);
    return { reproRunId: current.repro_run_id, status: current.state, completionDelivery: "original_slack_thread" };
  }

  async function process(id: string) {
    const claim = randomUUID();
    const [request] = await rows(`UPDATE slack_retest_requests SET claim_id=?, claimed_at=?
      WHERE id=? AND state IN ('queued','waiting') AND claimed_at < ? RETURNING *`,
    [claim, Date.now(), id, Date.now() - leaseMs]);
    if (!request) return;
    const update = (sql: string, values: CatalogValue[] = []) => execute(
      `UPDATE slack_retest_requests SET ${sql} WHERE id=? AND claim_id=?`, [...values, id, claim]);
    let token: string;
    let finding: Finding;
    try {
      token = await connection(request);
      const current = await deps.getFinding(String(request.finding_id));
      if (!current || current.archivedAt) throw new HttpError(404, "Finding unavailable.");
      finding = current;
    } catch (error) {
      if (error instanceof HttpError && [403, 404].includes(error.status)) {
        await update("state='failed', error=?, claim_id=NULL, claimed_at=0", [error.message]);
        return;
      }
      await update("claim_id=NULL, claimed_at=0");
      throw error;
    }
    let startError: string | null = null;
    try {
      if (request.state === "queued") await deps.startRepro(finding.id, String(request.repro_run_id));
    } catch (error) {
      if (!(error instanceof HttpError) || error.status >= 500) {
        await update("claim_id=NULL, claimed_at=0");
        throw error;
      }
      startError = error.message;
    }
    const run = await deps.getRun(String(request.repro_run_id));
    if (run && run.findingId !== finding.id) throw new Error("The tracked repro belongs to another finding.");
    if (!startError && (!run || !run.finishedAt)) {
      await update("state='waiting', claim_id=NULL, claimed_at=0");
      return;
    }
    if (run?.finishedAt && !run.outcome) throw new Error("The completed repro has no terminal outcome.");
    try { token = await connection(request); }
    catch (error) {
      await update("state=?, error=?, claim_id=NULL, claimed_at=0", [
        error instanceof HttpError && [403, 404].includes(error.status) ? "failed" : String(request.state),
        error instanceof Error ? error.message : "Slack authorization failed."
      ]);
      throw error;
    }
    const [sending] = await rows(`UPDATE slack_retest_requests SET state='sending', claimed_at=?
      WHERE id=? AND claim_id=? RETURNING id`, [Date.now(), id, claim]);
    if (!sending) return;
    const outcome = startError ? "failed_to_run" : run!.outcome;
    const summary = startError || run!.summary || "No additional runner summary.";
    try {
      const result = await slackCall<{ ts?: string }>(deps.apiUrl, token, "chat.postMessage", {
        channel: request.channel_id, thread_ts: request.thread_ts,
        text: `Retest of finding #${finding.publicNumber}: *${escapeSlack(String(outcome))}*.\n${escapeSlack(summary).slice(0, 2500)}\n${run ? `Run: ${run.id}\n` : ""}<${deps.publicUrl}${findingPath(finding.publicNumber)}|Open finding>`,
        unfurl_links: false, unfurl_media: false
      });
      if (!result.ts) throw new Error("Slack did not confirm the retest reply identity.");
      await update("state='done', notification_ts=?, error=NULL, claim_id=NULL, claimed_at=0", [result.ts]);
    } catch (error) {
      if (error instanceof SlackApiError && error.definitelyRejected) {
        await update("state=?, claim_id=NULL, claimed_at=0", [String(request.state)]);
        throw error;
      }
      // Slack may accept a post before losing its acknowledgement. Never duplicate an uncertain send.
      await update("state='unknown', error=?", ["Slack delivery was not confirmed; check the original thread before resending."]);
      throw error;
    }
  }
  async function wake(reproRunId: string) {
    for (const row of await rows("SELECT id FROM slack_retest_requests WHERE repro_run_id=? AND state IN ('queued','waiting') LIMIT 20", [reproRunId]))
      await deps.enqueue(String(row.id));
  }

  async function reconcile() {
    await execute(`UPDATE slack_retest_requests SET state='unknown', error=?
      WHERE state='sending' AND claimed_at < ?`, ["Slack delivery was interrupted; check the original thread before resending.", Date.now() - leaseMs]);
    const errors: unknown[] = [];
    for (const row of await rows(`SELECT id FROM slack_retest_requests WHERE state IN ('queued','waiting')
      AND claimed_at < ? ORDER BY authorized_at LIMIT 20`, [Date.now() - leaseMs])) {
      try { await process(String(row.id)); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "Slack retest reconciliation failed.");
  }
  return { request, process, reconcile, wake };
}
