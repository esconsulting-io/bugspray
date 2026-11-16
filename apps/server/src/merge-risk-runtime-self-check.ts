import assert from "node:assert/strict";
import type { MergeRiskActions, MergeRiskOperation } from "./merge-risk-github.js";
import { createMergeRiskPublisher, withMergeRisk, type MergeRiskSuitesState } from "./merge-risk-runtime.js";
import type { LinearIssueReader, LinearPlannedIssue } from "./merge-risk-ticket.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

const candidate = "a".repeat(40);
const repository = "esconsulting-io/agentflow";

// A store holding at most one merge_risk_settings row, the only table the publisher reads.
function settingsStore(row?: { mode: string; threshold?: number; teams?: string[] }): SuiteRegistryStore {
  return {
    all: async (sql, values) => {
      assert.match(sql, /FROM merge_risk_settings WHERE repository = \?/); assert.deepEqual(values, [repository]);
      return row ? [{ repository, mode: row.mode, threshold: row.threshold ?? 30, allowed_linear_team_keys: JSON.stringify(row.teams ?? []), area_rules: null,
        version: 1, updated_at: "2026-11-01T00:00:00.000Z", updated_by: "admin@example.com" }] : [];
    },
    batch: async () => { throw new Error("the publisher never writes settings"); }
  };
}

type Pr = { title: string; ref: string; sha: string; changed_files: number };
function fakeActions(options: { pr?: Partial<Pr>; files?: number; failFiles?: boolean } = {}) {
  const operations: MergeRiskOperation[] = [];
  const pr = { title: "ES-123: Add export", ref: "tobi/es-123-add-export", sha: candidate, changed_files: options.files ?? 2, ...options.pr };
  const actions: MergeRiskActions = async (operation) => {
    operations.push(operation);
    if (operation.kind === "pr") return { number: 42, state: "open", title: pr.title, created_at: "2026-11-10T10:00:00Z", changed_files: pr.changed_files, head: { ref: pr.ref, sha: pr.sha } };
    if (operation.kind === "pr-files") {
      if (options.failFiles) throw new Error("records_github_http_502");
      const start = (operation.page - 1) * 100, end = Math.min(pr.changed_files, operation.page * 100);
      return Array.from({ length: Math.max(0, end - start) }, (_, i) => ({ filename: `apps/web/src/file-${start + i}.tsx`, status: "modified", additions: 1, deletions: 0 }));
    }
    return { accepted: true };
  };
  const checks = () => operations.filter((o): o is Extract<MergeRiskOperation, { kind: "merge-risk-check" }> => o.kind === "merge-risk-check");
  return { actions, operations, checks };
}

const issue = (overrides: Partial<LinearPlannedIssue> = {}): LinearPlannedIssue => ({ identifier: "ES-123", url: "https://linear.app/esconsulting/issue/ES-123/add-export",
  title: "Private roadmap item", createdAt: "2026-11-01T10:00:00Z", team: { key: "ES" }, state: { type: "started", name: "In Progress" }, ...overrides });
const reader = (value: LinearPlannedIssue | null | Error): LinearIssueReader => ({ issueByKey: async () => { if (value instanceof Error) throw value; return value; } });

const warnings: unknown[][] = [], warn = console.warn;
console.warn = (...args: unknown[]) => { warnings.push(args); };
try {
  // off publishes nothing at all.
  {
    const f = fakeActions();
    const publisher = createMergeRiskPublisher({ actions: f.actions, store: settingsStore({ mode: "off" }), repository, linearReader: reader(issue()) });
    for (const state of ["pending", "passed", "failed"] as const) await publisher.onSuitesPublished(42, candidate, state);
    assert.equal(f.operations.length, 0, "off: no reads, no check");
  }

  // shadow (the default with no saved row): pending is in progress, once per head and state.
  {
    const f = fakeActions();
    const publisher = createMergeRiskPublisher({ actions: f.actions, store: settingsStore(), repository, linearReader: reader(issue()) });
    await Promise.all([publisher.onSuitesPublished(42, candidate, "pending"), publisher.onSuitesPublished(42, candidate, "pending")]);
    await publisher.onSuitesPublished(42, candidate, "pending");
    assert.deepEqual(f.operations, [{ kind: "merge-risk-check", pr: 42, candidate, state: "pending" }], "pending publishes in progress once, with no score");

    // Passed with a valid planned ticket: one completed score.
    await publisher.onSuitesPublished(42, candidate, "passed");
    await publisher.onSuitesPublished(42, candidate, "passed");
    const done = f.checks().filter(c => c.state === "completed");
    assert.equal(done.length, 1, "a completed score is not recomputed for the same head and suites state");
    const check = done[0];
    assert.ok(check.state === "completed");
    assert.equal(check.mode, "shadow"); assert.equal(check.threshold, 30); assert.equal(check.suites, "passed");
    assert.equal(check.ticket.status, "valid"); assert.equal(check.ticket.key, "ES-123");
    assert.ok(!("issueTitle" in check.ticket), "the Linear issue title is never published");
    assert.equal(check.result.score, 20, "two source files, no route impact: impact 20 and no test confidence");
    assert.deepEqual(check.eligibility, { eligible: true, failedGate: null });
    assert.deepEqual(check.files, { scored: 2, truncated: false });
    assert.deepEqual(f.operations.filter(o => o.kind === "pr-files").map(o => o.kind === "pr-files" && o.page), [1], "one page for two files");

    // A failed suite run settles the check again, with the suites gate failing.
    await publisher.onSuitesPublished(42, candidate, "failed");
    const failed = f.checks().at(-1)!;
    assert.ok(failed.state === "completed"); assert.equal(failed.suites, "failed");
    assert.deepEqual(failed.eligibility, { eligible: false, failedGate: "suites" });
    // A new head starts over.
    await publisher.onSuitesPublished(42, "b".repeat(40), "pending");
    assert.deepEqual(f.checks().at(-1), { kind: "merge-risk-check", pr: 42, candidate: "b".repeat(40), state: "pending" });
  }

  // The ticket gate: missing key, Linear unavailable, and the repository's allowed teams.
  {
    const cases: [string, Partial<Pr>, LinearIssueReader, string[], string][] = [
      ["no key", { title: "Add export", ref: "add-export" }, reader(issue()), [], "missing_key"],
      ["Linear not connected", {}, reader(new Error("Connect Linear before selecting a team or creating an issue.")), [], "linear_unavailable"],
      ["team not allowed", {}, reader(issue()), ["OPS"], "team_not_allowed"],
      ["created after the PR", {}, reader(issue({ createdAt: "2026-11-11T10:00:00Z" })), [], "created_after_pr"]
    ];
    for (const [label, pr, linearReader, teams, status] of cases) {
      const f = fakeActions({ pr });
      await createMergeRiskPublisher({ actions: f.actions, store: settingsStore({ mode: "shadow", teams }), repository, linearReader }).onSuitesPublished(42, candidate, "passed");
      const check = f.checks()[0];
      assert.ok(check?.state === "completed", label);
      assert.equal(check.ticket.status, status, label);
      assert.deepEqual(check.eligibility, { eligible: false, failedGate: "planned_ticket" }, `${label}: the planned-ticket gate fails first`);
    }
  }

  // enforce is stored and shown, and still only informational.
  {
    const f = fakeActions();
    await createMergeRiskPublisher({ actions: f.actions, store: settingsStore({ mode: "enforce", threshold: 10 }), repository, linearReader: reader(issue()) }).onSuitesPublished(42, candidate, "passed");
    const check = f.checks()[0];
    assert.ok(check.state === "completed"); assert.equal(check.mode, "enforce");
    assert.deepEqual(check.eligibility, { eligible: false, failedGate: "threshold" });
  }

  // A pull request beyond GitHub's 3000-file listing reads 30 pages and says the list was truncated.
  {
    const f = fakeActions({ files: 3500 });
    await createMergeRiskPublisher({ actions: f.actions, store: settingsStore(), repository, linearReader: reader(issue()) }).onSuitesPublished(42, candidate, "passed");
    assert.equal(f.operations.filter(o => o.kind === "pr-files").length, 30);
    const check = f.checks()[0];
    assert.ok(check.state === "completed"); assert.deepEqual(check.files, { scored: 3000, truncated: true });
  }

  // Failures stay inside merge risk: logged with a code, the check completes as unavailable, nothing throws.
  {
    warnings.length = 0;
    const f = fakeActions({ failFiles: true });
    const publisher = createMergeRiskPublisher({ actions: f.actions, store: settingsStore(), repository, linearReader: reader(issue()) });
    await publisher.onSuitesPublished(42, candidate, "passed");
    assert.deepEqual(f.checks().map(c => c.state === "unavailable" && c.cause), ["records_github_http_502"]);
    assert.ok(warnings.some(([, detail]) => (detail as { kind?: string }).kind === "merge_risk_failed" && (detail as { cause?: string }).cause === "records_github_http_502"));
    await publisher.onSuitesPublished(42, candidate, "passed");
    assert.equal(f.checks().length, 2, "a failed attempt is not remembered as published, so the next call retries");
    // A head that moved on is not marked unavailable.
    const stale = fakeActions({ pr: { sha: "f".repeat(40) } });
    await createMergeRiskPublisher({ actions: stale.actions, store: settingsStore(), repository, linearReader: reader(issue()) }).onSuitesPublished(42, candidate, "passed");
    assert.equal(stale.checks().length, 0);
    // Unreadable settings, a broken broker: still nothing escapes.
    const broken: SuiteRegistryStore = { all: async () => { throw new Error("D1_ERROR: database is locked"); }, batch: async () => {} };
    await createMergeRiskPublisher({ actions: f.actions, store: broken, repository, linearReader: reader(issue()) }).onSuitesPublished(42, candidate, "pending");
    const throwing: MergeRiskActions = async () => { throw new Error("The integration broker returned HTTP 500 for https://integrations.bugspray.io/internal/github/merge-risk?token=secret"); };
    await createMergeRiskPublisher({ actions: throwing, store: settingsStore(), repository, linearReader: reader(issue()) }).onSuitesPublished(42, candidate, "pending");
    const logged = JSON.stringify(warnings);
    assert.ok(!/https?:\/\/|token=|secret|D1_ERROR/.test(logged), "logs carry codes only: no URLs, tokens or provider messages");
    assert.ok(warnings.every(([, detail]) => /^[a-z0-9_:.-]+$/.test(String((detail as { cause?: string }).cause))));
  }

  // The wrapped suites publish: unchanged result, merge risk only after a successful publication.
  {
    const seen: string[] = [];
    const mergeRisk = { onSuitesPublished: async (pr: number, sha: string, state: MergeRiskSuitesState) => { seen.push(`${pr}:${sha.slice(0, 1)}:${state}`); } };
    const publish = async (_pr: number, _candidate: string, _digest: string, state: MergeRiskSuitesState) => { seen.push(`suites:${state}`); };
    const wrapped = withMergeRisk(publish, mergeRisk);
    await wrapped(42, candidate, "d".repeat(64), "pending");
    await wrapped(42, candidate, "d".repeat(64), "passed");
    assert.deepEqual(seen, ["suites:pending", "42:a:pending", "suites:passed", "42:a:passed"], "merge risk follows each suites publication");
    seen.length = 0;
    const failing = withMergeRisk(async () => { throw new Error("automatic_check_request_superseded"); }, mergeRisk);
    await assert.rejects(failing(42, candidate, "d".repeat(64), "failed"), /automatic_check_request_superseded/, "a failed suites publication still throws to the flow");
    assert.deepEqual(seen, [], "and is not followed by merge risk");
    const exploding = withMergeRisk(publish, { onSuitesPublished: async () => { throw new Error("boom"); } });
    await exploding(42, candidate, "d".repeat(64), "passed");
    assert.equal(withMergeRisk(publish, undefined), publish, "no merge risk leaves publish untouched");
  }
} finally { console.warn = warn; }
console.log("Merge risk runtime self-check passed: off/shadow/enforce, single in-progress then single score per head, ticket gate, truncated file lists, contained failures with code-only logs, wrapped publish");
