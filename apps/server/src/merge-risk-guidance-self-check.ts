import assert from "node:assert/strict";
import type { GitHubRepositoryClient } from "./github-suite-actions.js";
import { mergeRiskOperationSchema, type MergeRiskActions, type MergeRiskOperation } from "./merge-risk-github.js";
import { TICKET_GUIDANCE_MARKER, publishTicketGuidance, renderTicketGuidance, ticketGuidanceSchema, type TicketGuidanceOperation } from "./merge-risk-guidance.js";
import { createMergeRiskPublisher } from "./merge-risk-runtime.js";
import type { LinearIssueReader } from "./merge-risk-ticket.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

const candidate = "c".repeat(40);
const APP_ID = "123456";
const op = (overrides: Partial<TicketGuidanceOperation> = {}): TicketGuidanceOperation => ({
  kind: "ticket-guidance", pr: 7, candidate, mode: "enforce", score: 18, threshold: 30, suites: "passed",
  ticket: { status: "missing_key" }, allowedTeamKeys: ["SYN"], ...overrides
});

// Rendering: one marker, what is missing, and how the score stands, for every status.
{
  const missing = renderTicketGuidance(op());
  assert.ok(missing.startsWith(TICKET_GUIDANCE_MARKER));
  assert.match(missing, /no planned Linear issue/);
  assert.match(missing, /Merge risk 18\/100 \(low\)\*\*, within this repository's auto-merge threshold of 30: a planned issue is all it is missing/);
  assert.match(missing, /`SYN-123: Add export`/, "the example uses an accepted team key");
  assert.doesNotMatch(missing, /shadow mode/);
  assert.match(renderTicketGuidance(op({ mode: "shadow" })), /shadow mode for this repository/);
  assert.match(renderTicketGuidance(op({ score: 64 })), /above this repository's auto-merge threshold of 30, so it needs a human review/);
  assert.match(renderTicketGuidance(op({ suites: "failed" })), /registered suites failed/);
  assert.match(renderTicketGuidance(op({ allowedTeamKeys: [] })), /`ENG-123: Add export`/);
  const cases: Array<[TicketGuidanceOperation["ticket"], RegExp]> = [
    [{ status: "not_found", key: "SYN-9" }, /`SYN-9` is not a Linear issue Bugspray can find/],
    [{ status: "team_not_allowed", key: "OPS-9" }, /does not accept for auto-merge \(`SYN`\)/],
    [{ status: "created_after_pr", key: "SYN-9" }, /created after this pull request was opened/],
    [{ status: "inactive_state", key: "SYN-9", stateName: "Done" }, /`SYN-9` is `Done`; it must be in Todo or In Progress/],
    [{ status: "linear_not_connected", key: "SYN-9" }, /### Bugspray auto-merge: Linear not connected[\s\S]*could not check `SYN-9` because Linear is not connected/],
    [{ status: "linear_unavailable", key: "SYN-9" }, /### Bugspray auto-merge: Linear unavailable[\s\S]*could not verify `SYN-9` because Linear was unavailable/]
  ];
  for (const [ticket, expected] of cases) assert.match(renderTicketGuidance(op({ ticket })), expected, ticket.status);
  assert.doesNotMatch(renderTicketGuidance(op({ ticket: { status: "linear_not_connected", key: "SYN-9" } })), /no planned Linear issue|a planned issue is all it is missing/);
  assert.doesNotMatch(renderTicketGuidance(op({ ticket: { status: "linear_unavailable", key: "SYN-9" } })), /no planned Linear issue|a planned issue is all it is missing/);
  const linked = renderTicketGuidance(op({ ticket: { status: "valid", key: "SYN-9", url: "https://linear.app/syncly/issue/SYN-9/x" } }));
  assert.match(linked, /linked to \[SYN-9\]\(https:\/\/linear\.app\/syncly\/issue\/SYN-9\/x\)/);
}

// The schema is strict and carries no markdown: free text, unknown fields and markdown in the state name are refused.
{
  assert.ok(mergeRiskOperationSchema.safeParse(op()).success, "the guidance is a merge-risk operation");
  assert.ok(!ticketGuidanceSchema.safeParse({ ...op(), body: "hi" }).success);
  assert.ok(!ticketGuidanceSchema.safeParse(op({ ticket: { status: "inactive_state", stateName: "[x](https://evil)" } })).success);
  assert.ok(!ticketGuidanceSchema.safeParse(op({ ticket: { status: "valid", url: "https://evil.example/x" } })).success);
  assert.ok(!ticketGuidanceSchema.safeParse(op({ allowedTeamKeys: ["syn"] })).success);
}

// Publishing: create once, leave an identical comment alone, edit a changed one, and never touch another author's.
type Comment = { id: number; body: string; performed_via_github_app?: { id: number } | null };
function fakeClient(state: { pr?: { number: number; state: string; head: { sha: string } }; comments: Comment[] }) {
  const writes: Array<{ method: string; path: string; body: string }> = [];
  const client = {
    json: async (path: string) => {
      if (path === "/pulls/7") return state.pr ?? { number: 7, state: "open", head: { sha: candidate } };
      const page = Number(/[?&]page=(\d+)/.exec(path)?.[1]);
      return state.comments.slice((page - 1) * 100, page * 100);
    },
    read: async (path: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)).body as string;
      writes.push({ method: String(init?.method), path, body });
      if (init?.method === "POST") state.comments.push({ id: 900 + writes.length, body, performed_via_github_app: { id: Number(APP_ID) } });
      else { const c = state.comments.find(c => path.endsWith(`/${c.id}`)); if (c) c.body = body; }
      return new Response(null, { status: 200 });
    }
  } as unknown as GitHubRepositoryClient;
  return { client, writes };
}
{
  const someoneElse = { id: 1, body: `${TICKET_GUIDANCE_MARKER}\nforged`, performed_via_github_app: null };
  const state = { comments: [someoneElse, ...Array.from({ length: 120 }, (_, i) => ({ id: 10 + i, body: "chatter" }))] };
  const f = fakeClient(state);
  assert.deepEqual(await publishTicketGuidance(f.client, APP_ID, op()), { comment: "created" });
  assert.equal(f.writes[0].method, "POST"); assert.equal(f.writes[0].path, "/issues/7/comments");
  assert.equal(someoneElse.body, `${TICKET_GUIDANCE_MARKER}\nforged`, "another author's marker is never edited");
  assert.deepEqual(await publishTicketGuidance(f.client, APP_ID, op()), { comment: "unchanged" }, "found on the second page");
  assert.deepEqual(await publishTicketGuidance(f.client, APP_ID, op({ ticket: { status: "not_found", key: "SYN-4" } })), { comment: "updated" });
  assert.equal(f.writes.at(-1)!.method, "PATCH");
  assert.deepEqual(await publishTicketGuidance(f.client, APP_ID, op({ ticket: { status: "valid", key: "SYN-4" } })), { comment: "updated" }, "a linked PR's comment says so");
  assert.match(f.writes.at(-1)!.body, /linked to `SYN-4`/);
  assert.equal(f.writes.length, 3);
}
{
  const f = fakeClient({ comments: [] });
  assert.deepEqual(await publishTicketGuidance(f.client, APP_ID, op({ ticket: { status: "valid", key: "SYN-4" } })), { comment: "none" }, "a planned PR gets no comment");
  const closed = fakeClient({ pr: { number: 7, state: "closed", head: { sha: candidate } }, comments: [] });
  await assert.rejects(publishTicketGuidance(closed.client, APP_ID, op()), /merge_risk_pr_not_current/);
  const moved = fakeClient({ pr: { number: 7, state: "open", head: { sha: "d".repeat(40) } }, comments: [] });
  await assert.rejects(publishTicketGuidance(moved.client, APP_ID, op()), /merge_risk_pr_not_current/);
  assert.equal(f.writes.length + closed.writes.length + moved.writes.length, 0);
}

// Runtime: a scored open head sends the guidance with the score it published; a failing guidance never fails the check.
{
  const store: SuiteRegistryStore = {
    all: async (sql) => /FROM merge_risk_settings/.test(sql)
      ? [{ repository: "synclyus/snc-spa", mode: "shadow", threshold: 30, allowed_linear_team_keys: JSON.stringify(["syn", "ops"]), area_rules: null, version: 1, updated_at: "2026-11-01T00:00:00.000Z", updated_by: "a" }]
      : [],
    batch: async () => {}
  };
  const operations: MergeRiskOperation[] = [];
  let failGuidance = false, branch = "add-export", candidateHead = candidate;
  const actions: MergeRiskActions = async (operation) => {
    operations.push(mergeRiskOperationSchema.parse(operation));
    if (operation.kind === "pr") return { number: 7, state: "open", title: "Add export", created_at: "2026-11-10T10:00:00Z", changed_files: 1, head: { ref: branch, sha: candidateHead } };
    if (operation.kind === "pr-files") return [{ filename: "src/a.ts", status: "modified", additions: 3, deletions: 0 }];
    if (operation.kind === "coverage") return { status: "missing" };
    if (operation.kind === "ticket-guidance" && failGuidance) throw new Error("records_github_http_502");
    return { accepted: true };
  };
  const linearReader: LinearIssueReader = { issueByKey: async () => null };
  const warnings: unknown[][] = [], warn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args); };
  try {
    const publisher = createMergeRiskPublisher({ actions, store, repositoryId: 1, repository: "synclyus/snc-spa", linearReader });
    await publisher.onSuitesPublished(7, candidate, "passed");
    const check = operations.find(o => o.kind === "merge-risk-check" && o.state === "completed");
    const guidance = operations.find((o): o is TicketGuidanceOperation => o.kind === "ticket-guidance");
    assert.ok(check && check.kind === "merge-risk-check" && check.state === "completed" && guidance);
    assert.deepEqual(guidance, { kind: "ticket-guidance", pr: 7, candidate, mode: "shadow", score: check.result.score, threshold: 30, suites: "passed",
      allowedTeamKeys: ["SYN", "OPS"], ticket: { status: "missing_key" } }, "the published score and the accepted teams, upper-cased");
    assert.ok(operations.indexOf(check) < operations.indexOf(guidance), "the comment follows the check");

    branch = "dependabot/npm_and_yarn/ws-7.5.14"; operations.length = 0;
    await publisher.onSuitesPublished(7, "e".repeat(40), "pending");
    candidateHead = "e".repeat(40);
    await publisher.onSuitesPublished(7, candidateHead, "passed");
    assert.ok(operations.some(o => o.kind === "merge-risk-check" && o.state === "completed"), "a dependency bump is still scored");
    assert.ok(!operations.some(o => o.kind === "ticket-guidance"), "but gets no guidance comment");
    branch = "add-export"; candidateHead = candidate;

    failGuidance = true; operations.length = 0;
    await publisher.onSuitesPublished(7, candidate, "failed");
    assert.ok(operations.some(o => o.kind === "merge-risk-check" && o.state === "completed" && o.suites === "failed"), "the check still publishes");
    assert.ok(warnings.some(([, d]) => (d as { kind?: string }).kind === "merge_risk_ticket_guidance_failed"));
  } finally {
    console.warn = warn;
  }
}

console.log("Merge risk ticket guidance self-check passed: one sticky comment per PR (created, unchanged, edited, linked), strict schema, open current head only, other authors ignored, runtime sends the published score and never fails the check");
