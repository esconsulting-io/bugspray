import { z } from "zod";
import { registryRepository } from "../../shared/suite-registry.js";
import { decryptJson, first, statement, type BugsprayBindings } from "./cloudflare-storage.js";
import { githubAppConfig } from "./github-app.js";
import { brokerRequest, readIntegrationBrokerConfig } from "./integration-broker.js";
import { readPrGateGitHub } from "./pr-gate-github.js";
import { driftRun, readDriftRun } from "./preflight-drift-github.js";
import { DEFAULT_SLACK_API_URL, escapeSlack, slackCall } from "./slack.js";
import { publicText } from "./suite-check-output.js";
import { workerPreflightReceipts } from "./suite-inventory-provider.js";
import { createD1SuiteRegistryStore } from "./suite-registry-d1.js";

export const resumeSchema = z.strictObject({ repository: registryRepository, check: z.string().min(1).max(200) });
export function resumeStatement(env: BugsprayBindings, owner: string, { repository, check }: z.infer<typeof resumeSchema>) {
  return statement(env.DB, `UPDATE preflight_drift SET cleared_at=CURRENT_TIMESTAMP, cleared_by=?
    WHERE workspace_id=? AND repository=? AND check_name=? AND cleared_at IS NULL`,
    [owner, env.BUGSPRAY_TENANT_ID, repository, check]);
}

const event = z.object({
  action: z.literal("completed"), installation: z.object({ id: z.int().positive() }),
  repository: z.object({ id: z.int().positive(), full_name: registryRepository, default_branch: z.string() }),
  workflow_run: driftRun.extend({ event: z.literal("push"), conclusion: z.literal("failure"), head_branch: z.string() })
});

export async function driftCount(env: BugsprayBindings, repository: string) {
  const row = await first(env.DB, "SELECT COUNT(DISTINCT sha) AS total FROM preflight_drift WHERE workspace_id=? AND repository=?",
    [env.BUGSPRAY_TENANT_ID, repository.toLowerCase()]);
  return Number(row?.total ?? 0);
}

const safe = (value: string) => publicText(value).replace(/[`@<>\n\r]/g, " ").slice(0, 500);

export async function detectDrift(env: BugsprayBindings, payload: unknown) {
  const parsed = event.safeParse(payload);
  if (!parsed.success) return;
  const { installation: { id: installationId }, repository, workflow_run: run } = parsed.data;
  if (run.head_branch !== repository.default_branch) return;
  const settings = await first(env.DB, "SELECT github_installation_id, slack_access_token, slack_channel_id FROM settings WHERE id=1");
  if (settings?.github_installation_id !== installationId) return;
  const repo = { id: repository.id, fullName: repository.full_name };
  const workspace = env.BUGSPRAY_TENANT_ID;
  const scope = [workspace, repo.fullName];
  const store = createD1SuiteRegistryStore(env.DB);
  // Don't require Actions permissions on installations that have never reused a receipt.
  const [used] = await store.all(`SELECT 1 FROM preflight_usage WHERE workspace_id=? AND repository=?
    UNION ALL SELECT 1 FROM suite_ci_deliveries WHERE workspace_id=? AND repository=?
    AND delivery_status='satisfied_by_receipt' LIMIT 1`, [...scope, ...scope]);
  if (!used) return;
  const broker = await readIntegrationBrokerConfig(env);
  const config = broker ? null : githubAppConfig(env);
  const result = broker ? await brokerRequest<Awaited<ReturnType<typeof readDriftRun>>>(broker, "/internal/github/preflight-drift", workspace,
    { installationId, repository: repo.fullName, repositoryId: repo.id, run: driftRun.parse(run) })
    : config ? await readDriftRun(config, installationId, repo, run) : null;
  if (!result) throw new Error("Missing GitHub integration for drift detection");
  if (!result.pr || !result.head || !result.failures) return;
  const revision = [...scope, result.pr, result.head];
  const usage = await store.all(`SELECT check_name, receipt_id FROM preflight_usage
    WHERE workspace_id=? AND repository=? AND pr=? AND head=?
    UNION ALL SELECT s.value, json_extract(d.preflight_json,'$.id') FROM suite_ci_deliveries d,
      json_each(d.request_json,'$.selectedSuiteIds') s
    WHERE d.workspace_id=? AND d.repository=? AND d.pull_request_number=?
      AND json_extract(d.request_json,'$.identity.candidate.headCommit')=? AND d.delivery_status='satisfied_by_receipt'`,
    [...revision, ...revision]);
  let failed = false;
  for (const job of result.failures) {
    const hit = usage.find(u => u.check_name === job.name);
    if (!hit) continue;
    const receipt = await workerPreflightReceipts(env).historical(repo.fullName, String(hit.receipt_id));
    if (!receipt.checks.some(c => c.name === job.name && c.exitCode === 0)) continue;
    const local = { toolVersions: receipt.toolVersions, serviceVersions: receipt.serviceVersions };
    const url = `https://github.com/${repo.fullName}/actions/runs/${run.id}/attempts/${run.run_attempt}`;
    const evidence = { login: receipt.githubLogin, userId: receipt.githubUserId, local, job, url };
    const key = [...scope, job.name, run.head_sha];
    const where = "workspace_id=? AND repository=? AND check_name=? AND sha=?";
    await store.batch([{ sql: `INSERT OR IGNORE INTO preflight_drift
      (workspace_id,repository,check_name,sha,pr,receipt_id,evidence) VALUES (?,?,?,?,?,?,?)`,
      values: [...key, result.pr, receipt.id, JSON.stringify(evidence)] }]);
    const [row] = await store.all(`SELECT *, (SELECT COUNT(*) FROM preflight_drift WHERE workspace_id=? AND repository=?
      AND check_name=? AND cleared_at IS NULL) AS strikes FROM preflight_drift WHERE ${where}`, [...scope, job.name, ...key]);
    if (row.commented === 1 && row.notified === 1) continue;
    const saved = JSON.parse(String(row.evidence)) as typeof evidence;
    const text = [
      `Bugspray receipt drift · ${repo.fullName}#${result.pr} · Affected commits in this repository: ${await driftCount(env, repo.fullName)}`,
      Number(row.strikes) >= 2 ? "Receipts disabled for this check until a workspace owner re-enables them." : "",
      `Job \`${safe(job.name)}\` failed at \`${safe(saved.job.step)}\` · ${saved.url}`,
      `Receipt ${row.receipt_id} by \`${safe(saved.login)}\` · local \`${safe(JSON.stringify(saved.local))}\``,
      `CI \`${safe(saved.job.labels.join(", "))}\` · \`${saved.job.versions ? safe(JSON.stringify(saved.job.versions)) : "versions not reported"}\``
    ].filter(Boolean).join("\n");
    async function deliver(column: "commented" | "notified", send: () => Promise<unknown>) {
      if (row[column] === 1) return;
      // 0 is pending, 1 sent, and a timestamp leases delivery across concurrent webhooks.
      const lease = Date.now() + 120000;
      const claim = await store.all(`UPDATE preflight_drift SET ${column}=? WHERE ${where}
        AND ${column}<>1 AND ${column}<? RETURNING sha`, [lease, ...key, Date.now()]);
      if (!claim.length) return;
      let sent = 0;
      try {
        await send();
        sent = 1;
      } finally {
        await store.batch([{ sql: `UPDATE preflight_drift SET ${column}=? WHERE ${where} AND ${column}=?`, values: [sent, ...key, lease] }]);
      }
    }
    const deliveries = await Promise.allSettled([
      deliver("commented", async () => {
        const github = await readPrGateGitHub(env, installationId);
        if (!github) throw new Error("Missing GitHub connection");
        await github.createComment(repo, Number(row.pr), text);
      }),
      deliver("notified", async () => {
        if (!settings.slack_access_token || !settings.slack_channel_id) return;
        const token = await decryptJson<string>(env.BUGSPRAY_DATA_KEY, String(settings.slack_access_token));
        await slackCall(env.SLACK_API_URL?.trim() || DEFAULT_SLACK_API_URL, token, "chat.postMessage",
          { channel: settings.slack_channel_id, text: escapeSlack(text), unfurl_links: false, mrkdwn: false });
      })
    ]);
    for (const [index, delivery] of deliveries.entries()) {
      if (delivery.status === "rejected") {
        failed = true;
        console.warn("Preflight drift delivery failed", { channel: index === 0 ? "github" : "slack", runId: run.id });
      }
    }
  }
  if (failed) throw new Error("Preflight drift notification failed");
}
