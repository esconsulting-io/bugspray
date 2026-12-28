import assert from "node:assert/strict";
import { installFakeFetch } from "./registered-suites-fixture.js";
import { registryDigest } from "./suite-registry.js";
import { MERGE_RISK_API, MERGE_RISK_INSTALLATION, MERGE_RISK_REPOSITORY, fakeMergeRiskGitHub, mergeRiskAppConfig } from "./merge-risk-fixture.js";
import { directMergeRiskActions, mergeRiskCheckOutput, mergeRiskOperationSchema, type MergeRiskActions, type MergeRiskOperation } from "./merge-risk-github.js";
import { createMergeRiskPublisher, withMergeRisk, type MergeRiskSuitesState } from "./merge-risk-runtime.js";
import type { LinearIssueReader, LinearPlannedIssue } from "./merge-risk-ticket.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

const candidate = "a".repeat(40);
const repository = "esconsulting-io/agentflow";
const repositoryId = 1236490570;

// A store holding at most one merge_risk_settings row and, optionally, the PR gate's stored route impact for this head.
function settingsStore(row?: { mode: string; threshold?: number; teams?: string[] }, impact?: unknown): SuiteRegistryStore {
  return {
    all: async (sql, values) => {
      if (/FROM pr_runs/.test(sql)) {
        assert.deepEqual(values.slice(1), [repositoryId, repository, 42, candidate], "route impact is read for this repository, PR and head only");
        if (impact instanceof Error) throw impact;
        return impact === undefined ? [] : [{ id: "run-1", updated_at: "2026-11-10T10:05:00Z", bytes: 100, payload: typeof impact === "string" ? impact : JSON.stringify(impact) }];
      }
      assert.match(sql, /FROM merge_risk_settings WHERE repository = \?/); assert.deepEqual(values, [repository]);
      return row ? [{ repository, mode: row.mode, threshold: row.threshold ?? 30, allowed_linear_team_keys: JSON.stringify(row.teams ?? []), area_rules: null,
        version: 1, updated_at: "2026-11-01T00:00:00.000Z", updated_by: "admin@example.com" }] : [];
    },
    batch: async (commands) => { if (!commands.every(c => /merge_risk_heads/.test(c.sql))) throw new Error("the publisher never writes settings"); }
  };
}

type Pr = { title: string; ref: string; sha: string; changed_files: number };
function fakeActions(options: { pr?: Partial<Pr>; files?: number; failFiles?: boolean; coverage?: unknown } = {}) {
  const operations: MergeRiskOperation[] = [];
  const pr = { title: "ES-123: Add export", ref: "tobi/es-123-add-export", sha: candidate, changed_files: options.files ?? 2, ...options.pr };
  const actions: MergeRiskActions = async (operation, signal) => {
    operations.push(operation);
    if (operation.kind === "coverage") {
      const coverage = options.coverage ?? { status: "missing" };
      // AbortSignal.timeout does not keep the process alive on its own; a slow broker would.
      if (coverage === "hang") return new Promise((_, reject) => { const slow = setInterval(() => {}, 1000); signal.addEventListener("abort", () => { clearInterval(slow); reject(signal.reason); }); });
      if (coverage instanceof Error) throw coverage;
      return coverage;
    }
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
    const publisher = createMergeRiskPublisher({ actions: f.actions, store: settingsStore({ mode: "off" }), repositoryId, repository, linearReader: reader(issue()) });
    for (const state of ["pending", "passed", "failed"] as const) await publisher.onSuitesPublished(42, candidate, state);
    assert.equal(f.operations.length, 0, "off: no reads, no check");
  }

  // shadow (the default with no saved row): pending is in progress, once per head and state.
  {
    const f = fakeActions();
    const publisher = createMergeRiskPublisher({ actions: f.actions, store: settingsStore(), repositoryId, repository, linearReader: reader(issue()) });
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

  // Run both sources through the real GitHub operations and publication schema.
  {
    const github = fakeMergeRiskGitHub();
    const { pr, calls, runs, artifacts } = github.state;
    const merge = "b".repeat(40), base = "c".repeat(40), tree = "d".repeat(40), blob = "e".repeat(40);
    const manifest = "checks = []\n", id = crypto.randomUUID();
    const path = "apps/web/src/export.tsx";
    const valid = `SF:${path}\nDA:2,1\nend_of_record\n`;
    let enabled = true, parent = base;
    Object.assign(pr, { merge_commit_sha: merge, changed_files: 1 });
    Object.assign(pr.base, { sha: base });
    github.state.files = [{ filename: path, status: "modified", additions: 1, deletions: 1, patch: "@@ -1,2 +1,2 @@\n a\n-b\n+B" }];
    runs.push({ id: 10, head_sha: candidate, status: "in_progress", conclusion: null });
    const restore = installFakeFetch(MERGE_RISK_API, async (url, method, body) => {
      if (url.pathname.endsWith("/contents/.bugspray/preflight.json")) return Response.json({ encoding: "base64",
        content: btoa(JSON.stringify({ enabled, manifestPath: "checks.toml", command: "make", eligibleChecks: ["test"] })) });
      if (url.pathname.endsWith(`/git/commits/${merge}`)) return Response.json({ sha: merge, tree: { sha: tree }, parents: [{ sha: parent }, { sha: candidate }] });
      if (url.pathname.endsWith(`/git/trees/${tree}`)) return Response.json({ tree: [{ path: "checks.toml", type: "blob", mode: "100644", sha: blob, size: manifest.length }] });
      if (url.pathname.endsWith(`/git/blobs/${blob}`)) return new Response(manifest);
      return github.handler(url, method, body);
    });
    try {
      const actions = directMergeRiskActions(mergeRiskAppConfig(), MERGE_RISK_INSTALLATION, MERGE_RISK_REPOSITORY);
      const score = async (receipt: { id: string; lcov?: string } | null, lookup = true) => {
        calls.length = 0;
        const bindings: unknown[] = [];
        await createMergeRiskPublisher({ actions, store: settingsStore(), repositoryId, repository, linearReader: reader(issue()),
          lookupReceipt: async (repo, key) => { bindings.push({ repo, ...key }); return receipt; }
        }).onSuitesPublished(42, candidate, "passed");
        assert.deepEqual(bindings, lookup ? [{ repo: repository, mergedTreeSha: tree, manifestDigest: await registryDigest(manifest) }] : []);
        return github.state.checks.at(-1)!.output!.summary;
      };
      assert.match(await score({ id, lcov: valid }), new RegExp(`coverage from preflight receipt ${id}: 100%`));
      assert.ok(!calls.some(c => c.includes("/actions/")));
      assert.match(await score(null), /CI was still running/);
      assert.ok(calls.some(c => c.includes("/actions/runs")));
      pr.head.repo.id++;
      assert.match(await score({ id, lcov: valid }, false), /CI was still running/);
      pr.head.repo.id--;
      enabled = false;
      assert.match(await score({ id, lcov: valid }, false), /CI was still running/);
      enabled = true;
      parent = candidate;
      assert.match(await score({ id, lcov: valid }, false), /CI was still running/);
      parent = base;
      Object.assign(runs[0], { status: "completed", conclusion: "success" });
      artifacts.push({ id: 60, runId: 10, name: "bugspray-coverage", file: "lcov.info", text: valid.replace("2,1", "2,0") });
      for (const lcov of [undefined, " ", valid + "bad", valid.replace("SF:", "SF:../"), valid.replace("SF:", "SF:/"), "é".repeat(8388609)]) {
        const start = warnings.length;
        assert.match(await score({ id, lcov }), /coverage: 0% of changed lines/);
        assert.ok(calls.some(c => c.includes("/actions/artifacts/60/zip")));
        assert.match(JSON.stringify(warnings.slice(start)), /falling back to bugspray-coverage/);
      }
    } finally { restore(); }
  }

  // Test confidence: stored route impact and CI coverage both reach the engine, and both fail closed.
  {
    const files = ["apps/web/src/file-0.tsx", "apps/web/src/file-1.tsx"];
    const impact = { coverage: "partial", uncoveredChanges: [{ file: files[1], classification: "source", reason: "no route" }], changedFiles: files, routePaths: [], impactedRoutes: [], warnings: [] };
    const coverage = { status: "found", runId: 9001, patchless: 0, files: [{ path: files[1], changedLines: 4, coveredChangedLines: 3 }] };
    const score = async (store: SuiteRegistryStore, actions = fakeActions(), extra: { coverageBudgetMs?: number } = {}, state: MergeRiskSuitesState = "passed") => {
      await createMergeRiskPublisher({ actions: actions.actions, store, repositoryId, repository, linearReader: reader(issue()), ...extra }).onSuitesPublished(42, candidate, state);
      const check = actions.checks().at(-1);
      assert.ok(check?.state === "completed", "the check completes");
      assert.equal(mergeRiskOperationSchema.safeParse(check).success, true, "the publish fits the strict broker schema");
      return { check, operations: actions.operations };
    };

    // Both: file-0 reached by the route sweep (half credit), file-1 75% covered by changed-line coverage.
    const both = await score(settingsStore(undefined, impact), fakeActions({ coverage }));
    assert.equal(both.check.result.testConfidence, 0.63, "(20 x 0.5 + 20 x 0.75) / 40, rounded");
    assert.equal(both.check.result.score, 7, "impact 20 x (1 - 0.63), rounded");
    assert.deepEqual(both.check.tests, { routeImpact: { status: "used", reached: 1, sourceFiles: 2 },
      coverage: { status: "used", files: 1, changedLines: 4, coveredChangedLines: 3, patchless: 0 } });
    assert.deepEqual(both.operations.filter(o => o.kind === "coverage"), [{ kind: "coverage", pr: 42, candidate }]);
    assert.match(mergeRiskCheckOutput(both.check).summary,
      /\*\*Test confidence from:\*\* route impact: 1 of 2 source files reached; coverage: 75% of changed lines \(3 of 4 instrumented, 1 files\)/);

    // Route impact alone credits the reached file; a file the analysis never saw is not credited.
    const routeOnly = await score(settingsStore(undefined, impact));
    assert.equal(routeOnly.check.result.score, 15, "route reach alone earns half credit"); assert.equal(routeOnly.check.tests?.coverage.status, "missing");
    const partial = await score(settingsStore(undefined, { ...impact, uncoveredChanges: [], changedFiles: [files[0]] }));
    assert.equal(partial.check.result.score, 15, "a changed file missing from the stored analysis counts as uncovered");
    assert.deepEqual(partial.check.tests?.routeImpact, { status: "used", reached: 1, sourceFiles: 2 });

    // Missing, invalid and unreadable route impact earn nothing.
    for (const [label, stored, status] of [
      ["no stored analysis", undefined, "missing"],
      ["unparseable JSON", "{not json", "invalid"],
      ["a wrong shape", { uncoveredChanges: "all of them", changedFiles: files }, "invalid"],
      ["an uncovered change without a file", { uncoveredChanges: [{ classification: "source" }], changedFiles: files }, "invalid"],
      ["a store failure", new Error("D1_ERROR: no such table: pr_runs"), "unavailable"]
    ] as const) {
      const { check } = await score(settingsStore(undefined, stored));
      assert.equal(check.result.score, 20, `${label}: no route credit`);
      assert.equal(check.tests?.routeImpact.status, status, label);
      assert.ok(check.result.reasons.some(r => r.signal === "tests:route_impact_missing"), `${label}: the engine says route impact is missing`);
    }

    // Coverage over its own budget, or malformed, is scored without, and the check says why at 0 points.
    for (const [label, value, cause] of [
      ["a timeout", "hang", "provider_timeout"],
      ["a broker failure", new Error("records_github_http_502"), "records_github_http_502"],
      ["more covered than changed lines", { ...coverage, files: [{ path: files[1], changedLines: 1, coveredChangedLines: 2 }] }, "invalid_provider_response"],
      ["an unknown status", { status: "found-ish" }, "invalid_provider_response"]
    ] as const) {
      const { check } = await score(settingsStore(undefined, impact), fakeActions({ coverage: value }), { coverageBudgetMs: 50 });
      assert.equal(check.result.score, 15, `${label}: route impact still counts`);
      assert.equal(check.tests?.coverage.status, "unavailable", label);
      assert.deepEqual(check.result.reasons.find(r => r.signal === "tests:coverage_unavailable"), { signal: "tests:coverage_unavailable", evidence: `coverage artifact not read: ${cause}`, points: 0 }, label);
      assert.equal(check.result.reasons.reduce((sum, r) => sum + r.points, 0), check.result.score, `${label}: reasons still sum to the score`);
    }
    const pending = await score(settingsStore(), fakeActions({ coverage: { status: "pending" } }));
    assert.match(mergeRiskCheckOutput(pending.check).summary, /route impact: no analysis stored for this head; coverage: CI was still running for this head when scored/);
    // A PR that changes its own CI is scored without coverage; route impact, computed server-side, still counts.
    const untrusted = await score(settingsStore(undefined, impact), fakeActions({ coverage: { status: "untrusted" } }));
    assert.equal(untrusted.check.result.score, 15, "no coverage credit, route reach only");
    assert.equal(untrusted.check.tests?.coverage.status, "untrusted");
    assert.match(mergeRiskCheckOutput(untrusted.check).summary, /coverage: ignored, this PR changes the CI that produces it/);

    // Failed suites earn no test confidence, so nothing is read for it.
    const failed = await score(settingsStore(undefined, impact), fakeActions({ coverage }), {}, "failed");
    assert.equal(failed.check.tests, undefined); assert.equal(failed.operations.filter(o => o.kind === "coverage").length, 0);
  }

  // The ticket gate: missing key, Linear unavailable, and the repository's allowed teams.
  {
    const cases: [string, Partial<Pr>, LinearIssueReader, string[], string][] = [
      ["no key", { title: "Add export", ref: "add-export" }, reader(issue()), [], "missing_key"],
      ["Linear not connected", {}, reader(new Error("Connect Linear before selecting a team or creating an issue.")), [], "linear_not_connected"],
      ["Linear unavailable", {}, reader(new Error("Linear rate limited the issue lookup.")), [], "linear_unavailable"],
      ["team not allowed", {}, reader(issue()), ["OPS"], "team_not_allowed"],
      ["created after the PR", {}, reader(issue({ createdAt: "2026-11-11T10:00:00Z" })), [], "created_after_pr"]
    ];
    for (const [label, pr, linearReader, teams, status] of cases) {
      const f = fakeActions({ pr });
      await createMergeRiskPublisher({ actions: f.actions, store: settingsStore({ mode: "shadow", teams }), repositoryId, repository, linearReader }).onSuitesPublished(42, candidate, "passed");
      const check = f.checks()[0];
      assert.ok(check?.state === "completed", label);
      assert.equal(check.ticket.status, status, label);
      assert.deepEqual(check.eligibility, { eligible: false, failedGate: "planned_ticket" }, `${label}: the planned-ticket gate fails first`);
    }
  }

  // enforce is stored and shown, and still only informational.
  {
    const f = fakeActions();
    await createMergeRiskPublisher({ actions: f.actions, store: settingsStore({ mode: "enforce", threshold: 10 }), repositoryId, repository, linearReader: reader(issue()) }).onSuitesPublished(42, candidate, "passed");
    const check = f.checks()[0];
    assert.ok(check.state === "completed"); assert.equal(check.mode, "enforce");
    assert.deepEqual(check.eligibility, { eligible: false, failedGate: "threshold" });
  }

  // A pull request beyond GitHub's 3000-file listing reads 30 pages and says the list was truncated.
  {
    const f = fakeActions({ files: 3500 });
    await createMergeRiskPublisher({ actions: f.actions, store: settingsStore(), repositoryId, repository, linearReader: reader(issue()) }).onSuitesPublished(42, candidate, "passed");
    assert.equal(f.operations.filter(o => o.kind === "pr-files").length, 30);
    const check = f.checks()[0];
    assert.ok(check.state === "completed"); assert.deepEqual(check.files, { scored: 3000, truncated: true });
  }

  // Failures stay inside merge risk: logged with a code, the check completes as unavailable, nothing throws.
  {
    warnings.length = 0;
    const f = fakeActions({ failFiles: true });
    const publisher = createMergeRiskPublisher({ actions: f.actions, store: settingsStore(), repositoryId, repository, linearReader: reader(issue()) });
    await publisher.onSuitesPublished(42, candidate, "passed");
    assert.deepEqual(f.checks().map(c => c.state === "unavailable" && c.cause), ["records_github_http_502"]);
    assert.ok(warnings.some(([, detail]) => (detail as { kind?: string }).kind === "merge_risk_failed" && (detail as { cause?: string }).cause === "records_github_http_502"));
    await publisher.onSuitesPublished(42, candidate, "passed");
    assert.equal(f.checks().length, 2, "a failed attempt is not remembered as published, so the next call retries");
    // A head that moved on is not marked unavailable.
    const stale = fakeActions({ pr: { sha: "f".repeat(40) } });
    await createMergeRiskPublisher({ actions: stale.actions, store: settingsStore(), repositoryId, repository, linearReader: reader(issue()) }).onSuitesPublished(42, candidate, "passed");
    assert.equal(stale.checks().length, 0);
    // Unreadable settings, a broken broker: still nothing escapes.
    const broken: SuiteRegistryStore = { all: async () => { throw new Error("D1_ERROR: database is locked"); }, batch: async () => {} };
    await createMergeRiskPublisher({ actions: f.actions, store: broken, repositoryId, repository, linearReader: reader(issue()) }).onSuitesPublished(42, candidate, "pending");
    const throwing: MergeRiskActions = async () => { throw new Error("The integration broker returned HTTP 500 for https://integrations.bugspray.io/internal/github/merge-risk?token=secret"); };
    await createMergeRiskPublisher({ actions: throwing, store: settingsStore(), repositoryId, repository, linearReader: reader(issue()) }).onSuitesPublished(42, candidate, "pending");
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
    // Deferred: the follow-up runs only when the caller flushes it (after the suites lease is released).
    seen.length = 0;
    const later: Array<() => Promise<void>> = [];
    const deferred = withMergeRisk(publish, mergeRisk, followUp => { later.push(followUp); });
    await deferred(42, candidate, "d".repeat(64), "passed");
    assert.deepEqual(seen, ["suites:passed"], "nothing runs inside the publish");
    for (const followUp of later) await followUp();
    assert.deepEqual(seen, ["suites:passed", "42:a:passed"], "the flushed follow-up scores the head");
  }
} finally { console.warn = warn; }
console.log("Merge risk runtime self-check passed: off/shadow/enforce, single in-progress then single score per head, ticket gate, stored route impact and CI coverage fed in and failing closed, truncated file lists, contained failures with code-only logs, wrapped publish");
