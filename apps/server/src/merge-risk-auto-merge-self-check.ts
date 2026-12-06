import assert from "node:assert/strict";
import { mergeRiskCheckOutput, mergeRiskOperationSchema, type MergeRiskActions, type MergeRiskCheckOperation, type MergeRiskOperation } from "./merge-risk-github.js";
import { AUTO_MERGE_PERMISSION_MISSING } from "./merge-risk-marker.js";
import type { MergeRiskMergeActions, MergeRiskMergeOperation } from "./merge-risk-merge.js";
import { createMergeRiskPublisher } from "./merge-risk-runtime.js";
import type { LinearIssueReader } from "./merge-risk-ticket.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

// The tenant side of auto-merge, through createMergeRiskPublisher with fake GitHub operations: which modes
// merge, the override, ordering (publish eligible first, then merge, then the outcome) and contained failures.

const candidate = "a".repeat(40);
const repository = "esconsulting-io/agentflow";
const repositoryId = 1236490570;

function settingsStore(mode: string, threshold = 30): SuiteRegistryStore {
  return {
    // No stored route impact analysis: the score keeps only what the changed files give it.
    all: async (sql) => /FROM pr_runs/.test(sql) ? [] : [{ repository, mode, threshold, allowed_linear_team_keys: "[]", area_rules: null, version: 1, updated_at: "2026-11-01T00:00:00.000Z", updated_by: "admin@example.com" }],
    batch: async (commands) => { if (!commands.every(c => /merge_risk_heads/.test(c.sql))) throw new Error("the publisher never writes settings"); }
  };
}
const linearReader: LinearIssueReader = { issueByKey: async () => ({ identifier: "ES-123", url: "https://linear.app/esconsulting/issue/ES-123/add-export",
  title: "Private", createdAt: "2026-11-01T10:00:00Z", team: { key: "ES" }, state: { type: "started", name: "In Progress" } }) };

type Log = (MergeRiskOperation | MergeRiskMergeOperation)[];
function fakes(options: { migration?: boolean; override?: string | null; merge?: unknown | Error; ticket?: boolean } = {}) {
  const log: Log = [];
  const actions: MergeRiskActions = async (operation) => {
    // Every publish must pass the broker's strict schema and consistency check.
    mergeRiskOperationSchema.parse(operation);
    log.push(operation);
    if (operation.kind === "pr") return { number: 42, state: "open", title: options.ticket === false ? "Add export" : "ES-123: Add export", created_at: "2026-11-10T10:00:00Z", changed_files: 1, head: { ref: options.ticket === false ? "add-export" : "es-123", sha: candidate } };
    if (operation.kind === "pr-files") return [{ filename: options.migration ? "migrations/0042_add.sql" : "apps/web/src/export.tsx", status: "modified", additions: 4, deletions: 1 }];
    return { accepted: true };
  };
  const autoMerge: MergeRiskMergeActions = async (operation) => {
    log.push(operation);
    if (operation.kind === "override") return { login: options.override ?? null };
    if (operation.kind === "auto-merge") { if (options.merge instanceof Error) throw options.merge; return options.merge ?? { status: "enabled", mechanism: "auto_merge" }; }
    return { status: "not_enabled" };
  };
  const checks = () => log.filter((o): o is Extract<MergeRiskCheckOperation, { state: "completed" }> => o.kind === "merge-risk-check" && o.state === "completed");
  const merges = () => log.filter(o => o.kind === "auto-merge");
  // Reads (the pull request, its files, CI coverage) and the ticket guidance comment are not part of the merge decision being checked.
  const kinds = () => log.filter(o => !["pr", "pr-files", "coverage", "ticket-guidance"].includes(o.kind)).map(o => o.kind === "merge-risk-check" ? `check:${o.state}${o.state === "completed" && o.autoMerge ? `:${o.autoMerge.status}` : ""}` : o.kind);
  return { actions, autoMerge, log, checks, merges, kinds };
}
const run = async (mode: string, f: ReturnType<typeof fakes>, state: "pending" | "passed" | "failed" = "passed") =>
  createMergeRiskPublisher({ actions: f.actions, autoMerge: f.autoMerge, store: settingsStore(mode), repositoryId, repository, linearReader }).onSuitesPublished(42, candidate, state);

const warnings: unknown[][] = [], warn = console.warn;
console.warn = (...args: unknown[]) => { warnings.push(args); };
try {
  // shadow never merges, even when eligible: it publishes the same decision and stops.
  {
    const f = fakes();
    await run("shadow", f);
    assert.deepEqual(f.merges(), [], "shadow never calls merge");
    assert.deepEqual(f.kinds(), ["check:completed"]);
    assert.match(mergeRiskCheckOutput(f.checks()[0]).title, /eligible \(shadow\)$/);
    const pending = fakes(); await run("shadow", pending, "pending");
    assert.deepEqual(pending.kinds(), ["check:pending"], "shadow never touches auto-merge on a new head either");
  }
  // off: nothing at all.
  { const f = fakes(); await run("off", f); assert.deepEqual(f.log, []); }

  // enforce + eligible: publish eligible, then auto-merge, then the outcome.
  {
    const f = fakes();
    await run("enforce", f);
    assert.deepEqual(f.kinds(), ["check:completed", "auto-merge", "check:completed:enabled"], "the eligible check is published before the merge is requested");
    assert.deepEqual(f.merges(), [{ kind: "auto-merge", pr: 42, candidate }]);
    assert.match(mergeRiskCheckOutput(f.checks()[1]).title, /^Merge risk 20\/100 · auto-merge enabled$/);
    const merged = fakes({ merge: { status: "merged", mechanism: "merge" } });
    await run("enforce", merged);
    assert.match(mergeRiskCheckOutput(merged.checks()[1]).title, /· merged$/);
  }

  // A new head in enforce mode turns off auto-merge Bugspray enabled earlier.
  { const f = fakes(); await run("enforce", f, "pending"); assert.deepEqual(f.kinds(), ["check:pending", "auto-merge-disable"]); }

  // Ineligible heads never call merge, whatever gate fails, and turn off Bugspray's earlier auto-merge.
  for (const [label, options, state, gate] of [
    ["score above threshold", { migration: true }, "passed", "threshold"],
    ["suites failed", {}, "failed", "suites"],
    ["no planned ticket", { ticket: false }, "passed", "planned_ticket"],
    ["no ticket, even with an override", { ticket: false, override: "maintainer" }, "passed", "planned_ticket"],
    ["failed suites, even with an override", { migration: true, override: "maintainer" }, "failed", "suites"]
  ] as const) {
    const f = fakes(options);
    await run("enforce", f, state);
    assert.deepEqual(f.merges(), [], `${label}: merge is never called`);
    assert.deepEqual(f.checks()[0].eligibility, { eligible: false, failedGate: gate }, label);
    assert.equal(f.checks()[0].override, undefined, `${label}: an override bypasses only the threshold gate`);
    assert.deepEqual(f.kinds().at(-1), "auto-merge-disable", label);
  }
  // The override is read only when the threshold is what failed.
  { const f = fakes({ ticket: false, override: "maintainer" }); await run("enforce", f); assert.ok(!f.log.some(o => o.kind === "override")); }

  // A write-permission approval on the current head (the override op's answer) passes the threshold gate.
  {
    const f = fakes({ migration: true, override: "maintainer" });
    await run("enforce", f);
    assert.deepEqual(f.kinds(), ["override", "check:completed", "auto-merge", "check:completed:enabled"]);
    const [first] = f.checks();
    assert.equal(first.result.score, 70, "the override does not change the score, so calibration never sees it");
    assert.deepEqual(first.eligibility, { eligible: true, failedGate: null }); assert.deepEqual(first.override, { login: "maintainer" });
    assert.match(mergeRiskCheckOutput(f.checks()[1]).title, /^Merge risk 70\/100 · auto-merge enabled · override by @maintainer$/);
    // shadow shows the override too, and still merges nothing.
    const shadow = fakes({ migration: true, override: "maintainer" });
    await run("shadow", shadow);
    assert.deepEqual(shadow.merges(), []);
    assert.match(mergeRiskCheckOutput(shadow.checks()[0]).title, /eligible \(shadow\) · override by @maintainer$/);
    // No override (stale, bot or read-only approvals all read as null): the threshold gate holds.
    const none = fakes({ migration: true, override: null });
    await run("enforce", none);
    assert.deepEqual(none.merges(), []);
    assert.deepEqual(none.checks()[0].eligibility, { eligible: false, failedGate: "threshold" });
    // An unreadable override is no override.
    const broken = fakes({ migration: true });
    broken.autoMerge = async (operation) => { broken.log.push(operation); if (operation.kind === "override") throw new Error("merge_risk_github_http_502"); return { status: "not_enabled" }; };
    await run("enforce", broken);
    assert.deepEqual(broken.merges(), []);
  }

  // Missing contents: write: a stable code in the check, and nothing escapes to the suites flow.
  {
    warnings.length = 0;
    const f = fakes({ merge: new Error(AUTO_MERGE_PERMISSION_MISSING) });
    await run("enforce", f);
    const outcome = f.checks()[1];
    assert.deepEqual(outcome.autoMerge, { status: "failed", code: AUTO_MERGE_PERMISSION_MISSING });
    const output = mergeRiskCheckOutput(outcome);
    assert.match(output.title, /· eligible, but auto-merge failed: auto_merge_permission_missing$/);
    assert.match(output.summary, /Eligible, but Bugspray lacks permission to merge: an org owner must grant the GitHub App Contents: write/);
    assert.ok(warnings.some(([, d]) => (d as { kind?: string }).kind === "merge_risk_auto_merge_failed" && (d as { cause?: string }).cause === AUTO_MERGE_PERMISSION_MISSING));
    // A broker refusal (the head moved, the check was not eligible) is reported the same way.
    const refused = fakes({ merge: new Error("auto_merge_head_moved") });
    await run("enforce", refused);
    assert.match(mergeRiskCheckOutput(refused.checks()[1]).title, /auto-merge failed: auto_merge_head_moved$/);
  }

  // Without a merge route (no broker merge op, no App key) enforce publishes the check and merges nothing.
  {
    const f = fakes();
    await createMergeRiskPublisher({ actions: f.actions, store: settingsStore("enforce"), repositoryId, repository, linearReader }).onSuitesPublished(42, candidate, "passed");
    assert.deepEqual(f.kinds(), ["check:completed"]);
  }
} finally { console.warn = warn; }
console.log("Merge risk auto-merge self-check passed: shadow and off never merge, enforce publishes eligible then merges then reports, ineligible never merges, override bypasses only the threshold, permission failure reported as auto_merge_permission_missing");
