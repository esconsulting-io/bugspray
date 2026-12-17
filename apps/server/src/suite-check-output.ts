import { z } from "zod";
import { automaticCheckCategoryLabels, explainAutomaticCheckCode } from "../../shared/automatic-check-explanations.js";
import type { SuiteCiReceipt } from "../../shared/suite-ci-delivery.js";
import type { SuitePlan } from "../../shared/suite-planning.js";

// What "Bugspray / registered suites" shows on GitHub. The check is public on the pull request, and on an
// open-source repository its readers have no Bugspray account, so the check itself must say which test failed
// and why. Free text comes from the repository's own CI result (already public in its Actions logs); it is
// bounded here, redacted again at render time, and never carries Bugspray-internal state.

const code = z.string().regex(/^[a-z0-9_:.-]{1,120}$/);
const text = (max: number) => z.string().min(1).max(max);
// A repository-relative file path an annotation can point at.
export const repositoryFilePath = z.string().min(1).max(500).regex(/^(?![/\\])(?!.*(?:^|\/)\.\.(?:\/|$))[^\u0000-\u001f\\]+$/);
const duration = z.number().int().min(0).max(86400000);

export const FAILURE_MESSAGE_MAX = 600;
export const FAILURE_EXCERPT_MAX = 1500;
export const FAILURE_EXCERPT_LINES = 25;
export const CHECK_FAILURES_MAX = 20;
const PLAN_REASON_MAX = 240;
// The broker accepts 64 KiB request bodies; the request envelope and the rest of the operation share that.
const DETAIL_BUDGET_BYTES = 30 * 1024;

export const checkFailureSchema = z.object({ nodeId: text(300), message: text(FAILURE_MESSAGE_MAX), excerpt: text(FAILURE_EXCERPT_MAX).optional(),
  file: repositoryFilePath.optional(), line: z.number().int().min(1).max(10000000).optional(), durationMs: duration.optional() }).strict();
export const checkSuiteSchema = z.object({ suiteId: code, status: code, tests: z.number().int().min(0).max(1000000).optional(),
  skipped: z.number().int().min(0).max(1000000).optional(), durationMs: duration.optional(),
  failures: z.array(checkFailureSchema).max(CHECK_FAILURES_MAX).optional(), moreFailures: z.number().int().min(0).max(1000000).optional() }).strict();
export const checkPlannerSchema = z.object({ fallback: z.boolean(),
  selected: z.array(z.object({ suiteId: code, reasons: z.array(text(PLAN_REASON_MAX)).max(3) }).strict()).max(20),
  skipped: z.array(code).max(20),
  // Model-led narrowing: what was (model_final) or would have been (shadow) dropped, or why it was not allowed.
  narrowing: z.object({ mode: z.enum(["shadow", "model_final"]), applied: z.boolean(), nonRuntime: z.boolean(),
    dropped: z.array(z.object({ suiteId: code, reason: text(PLAN_REASON_MAX) }).strict()).max(20), notApplied: z.array(code).max(10) }).strict().optional() }).strict();

/** Codes, bounded CI text, the approved repository's run/job links and an optional tenant report page. */
export function suiteCheckDetailSchema(runUrl: RegExp, jobUrl: RegExp) {
  return z.object({ cause: code.optional(), blockers: z.array(code).max(20).optional(),
    suites: z.array(checkSuiteSchema).max(20).optional(), planner: checkPlannerSchema.optional(),
    runUrl: z.string().regex(runUrl).optional(), jobUrl: z.string().regex(jobUrl).optional(),
    reportUrl: z.string().regex(/^https:\/\/[a-z0-9-]{1,63}\.bugspray\.io\/automatic-checks\/[0-9]{1,10}\/[a-f0-9]{40}$/).optional() }).strict();
}
export type CheckFailure = z.infer<typeof checkFailureSchema>;
export type CheckSuite = z.infer<typeof checkSuiteSchema>;
export type CheckPlanner = z.infer<typeof checkPlannerSchema>;
export type SuiteCheckDetail = z.infer<ReturnType<typeof suiteCheckDetailSchema>>;

const escapeRegExp = (v: string) => v.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
export const repositoryRunUrlPattern = (repository: string) =>
  new RegExp(`^https:\\/\\/github\\.com\\/${escapeRegExp(repository)}\\/actions\\/runs\\/[0-9]+(?:\\/attempts\\/[0-9]+)?$`, "i");
export const repositoryJobUrlPattern = (repository: string) =>
  new RegExp(`^https:\\/\\/github\\.com\\/${escapeRegExp(repository)}\\/actions\\/runs\\/[0-9]+\\/job\\/[0-9]+$`, "i");

// ---- Redaction -------------------------------------------------------------------------------------------

const PUBLIC_HOSTS = /^(?:github\.com|localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|[a-z0-9.-]+\.localhost|example\.(?:com|org|net)|[a-z0-9.-]+\.example\.(?:com|org|net))$/i;
const SECRET_TOKENS = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g;
const SECRET_ASSIGNMENTS = /\b([a-z0-9_-]*(?:authorization|token|secret|password|passwd|api[_-]?key|access[_-]?key|cookie|client[_-]?secret)[a-z0-9_-]*)(["']?\s*[:=]\s*["']?)(?!\[redacted)[^\s"',;]{6,}/gi;
const SCHEME_CREDENTIALS = /\b(Bearer|Basic|token)\s+(?!\[redacted)[A-Za-z0-9._~+/=-]{12,}/g;
const URLS = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`)\]]+/gi;
const EMAILS = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)\b/g;

/** CI text as it may appear on a public check: no control characters, secrets, private URLs or email addresses. */
export function publicText(value: string) {
  return value
    .replace(/\r\n?/g, "\n").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .replace(SECRET_TOKENS, "[redacted-secret]")
    .replace(SCHEME_CREDENTIALS, (_m, scheme: string) => `${scheme} [redacted-secret]`)
    .replace(SECRET_ASSIGNMENTS, (_m, key: string, sep: string) => `${key}${sep}[redacted-secret]`)
    .replace(URLS, url => {
      try { const u = new URL(url); return (u.protocol === "http:" || u.protocol === "https:") && PUBLIC_HOSTS.test(u.hostname) && !u.username && !u.password ? url : "[redacted-url]"; }
      catch { return "[redacted-url]"; }
    })
    .replace(EMAILS, (m, domain: string) => /^example\.(?:com|org|net)$/i.test(domain) ? m : "[redacted-email]");
}

/** The tail of a traceback or log: the last lines carry the assertion. */
export function trimExcerpt(value: string, maxChars = FAILURE_EXCERPT_MAX, maxLines = FAILURE_EXCERPT_LINES) {
  let lines = value.replace(/\s+$/, "").split("\n");
  const dropped = lines.length > maxLines;
  if (dropped) lines = lines.slice(-maxLines);
  let out = lines.join("\n");
  if (out.length > maxChars - 2) out = out.slice(out.length - (maxChars - 2));
  return dropped || out.length < value.trim().length ? `…\n${out}` : out;
}
const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max - 1)}…` : value;

// ---- Building the detail (tenant side) -------------------------------------------------------------------

const reasonLabels: Record<SuitePlan["selectedSuites"][number]["reasons"][number]["source"], string> = {
  trusted_mandatory_smoke: "mandatory suite", trusted_explicit_dependency: "declared dependency of a changed path",
  trusted_conservative_fallback: "conservative fallback", registered_change_match: "matches the changed files", planner: "planner"
};
export const NO_RUNTIME_CHANGE = "no_runtime_change";
/** The check detail for a change that runs no registered suite: nothing selected, every suite skipped. */
export function noSuitesPlannerDetail(plan: Pick<SuitePlan, "fallback">, observationSuiteIds: string[]): CheckPlanner {
  return { fallback: plan.fallback, selected: [], skipped: observationSuiteIds.slice(0, 20),
    narrowing: { mode: "model_final", applied: true, nonRuntime: true, dropped: [], notApplied: [] } };
}
/** The one pass with no suite run behind it. Providers must still verify the PR's files against the reviewed policy. */
export function isNoSuitesNeededPass(state: string, request: unknown, detail: { cause?: string; planner?: CheckPlanner } | undefined) {
  const n = detail?.planner?.narrowing;
  return state === "passed" && !request && detail?.cause === NO_RUNTIME_CHANGE && n?.applied === true && n.nonRuntime && detail.planner!.selected.length === 0;
}
/** Which suites the plan chose and why, and which it left out. */
export function plannerDetail(plan: Pick<SuitePlan, "fallback" | "selectedSuites" | "narrowing">, observationSuiteIds: string[]): CheckPlanner {
  const selected = plan.selectedSuites.slice(0, 20).map(s => ({ suiteId: s.suiteId,
    reasons: s.reasons.slice(0, 3).map(r => clip(publicText(`${reasonLabels[r.source]}: ${r.detail}`), PLAN_REASON_MAX)) }));
  const n = plan.narrowing, applied = n?.applied ? n.droppedSuites.map(d => d.suiteId) : [];
  const narrowing: CheckPlanner["narrowing"] = n && { mode: n.mode, applied: n.applied, nonRuntime: false,
    dropped: n.droppedSuites.slice(0, 20).map(d => ({ suiteId: d.suiteId, reason: clip(publicText(d.reason), PLAN_REASON_MAX) })),
    notApplied: n.notApplied.filter(c => code.safeParse(c).success).slice(0, 10) };
  return { fallback: plan.fallback, selected,
    skipped: observationSuiteIds.filter(id => !plan.selectedSuites.some(s => s.suiteId === id) && !applied.includes(id)).slice(0, 20),
    ...(narrowing ? { narrowing } : {}) };
}

/** Per-suite results and failures from a stored receipt, redacted and bounded to the broker's request budget. */
export function receiptSuites(receipt: SuiteCiReceipt, statuses: { suiteId: string; status: string }[]): CheckSuite[] {
  let remaining = CHECK_FAILURES_MAX;
  const suites: CheckSuite[] = statuses.map(({ suiteId, status }) => {
    const r = receipt.suites.find(s => s.suiteId === suiteId);
    if (!r || r.reportedStatus === "not_run") return { suiteId, status };
    const all = r.failures ?? [], kept = all.slice(0, remaining);
    remaining -= kept.length;
    const failures = kept.map((f): CheckFailure => ({ nodeId: clip(publicText(f.nodeId), 300), message: clip(publicText(f.message), FAILURE_MESSAGE_MAX),
      ...(f.excerpt?.trim() ? { excerpt: trimExcerpt(publicText(f.excerpt)) } : {}), ...(f.file ? { file: f.file } : {}), ...(f.line ? { line: f.line } : {}),
      ...(f.durationMs !== undefined ? { durationMs: f.durationMs } : {}) }));
    return { suiteId, status, tests: r.tests, skipped: r.skipped, durationMs: r.durationMs,
      ...(failures.length ? { failures } : {}), ...(all.length > kept.length ? { moreFailures: all.length - kept.length } : {}) };
  });
  // Keep the whole operation under the broker's body limit: drop excerpts, then whole failure entries.
  const size = () => new TextEncoder().encode(JSON.stringify(suites)).length;
  for (const s of [...suites].reverse()) for (const f of [...(s.failures ?? [])].reverse()) { if (size() <= DETAIL_BUDGET_BYTES) return suites; delete f.excerpt; }
  for (const s of [...suites].reverse()) while (s.failures?.length && size() > DETAIL_BUDGET_BYTES) { s.failures.pop(); s.moreFailures = (s.moreFailures ?? 0) + 1; }
  return suites;
}

// ---- Rendering -------------------------------------------------------------------------------------------

export const CHECK_TEXT_MAX = 65535;
export const CHECK_ANNOTATIONS_MAX = 50;
const SAFE_BUDGET = 60000;

const inlineCode = (value: string) => `\`${publicText(value).replace(/`/g, "ˋ").replace(/\n/g, " ")}\``;
const codeBlock = (value: string) => ["```text", publicText(value).replace(/```/g, "ˋˋˋ"), "```"].join("\n");
export function formatDuration(ms: number | undefined) {
  if (ms === undefined) return "–";
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`;
  const m = Math.floor(ms / 60000), s = Math.round((ms % 60000) / 1000);
  return `${m}m ${s}s`;
}
const resultLabel = (suite: CheckSuite, planner?: CheckPlanner) => {
  if (planner?.skipped.includes(suite.suiteId)) return "⏭️ skipped (not selected)";
  switch (suite.status) {
    case "passed": return "✅ passed";
    case "failed": return "❌ failed";
    case "not_run": return "⏭️ not run";
    case "blocked": return "⚠️ blocked";
    default: return `⚠️ ${suite.status.replaceAll("_", " ")}`;
  }
};
function suiteTable(suites: CheckSuite[], planner?: CheckPlanner) {
  return ["| Suite | Result | Tests | Skipped | Duration |", "| --- | --- | --- | --- | --- |",
    ...suites.map(s => `| \`${s.suiteId}\` | ${resultLabel(s, planner)} | ${s.tests ?? "–"} | ${s.skipped ?? "–"} | ${formatDuration(s.durationMs)} |`)];
}
function plannerSection(planner: CheckPlanner) {
  const total = planner.selected.length + planner.skipped.length;
  const lines = ["### What was tested and why", "",
    planner.fallback ? `Bugspray ran its conservative fallback set (${planner.selected.length} of ${total} registered suites) because it could not narrow the selection safely.`
      : `Bugspray selected ${planner.selected.length} of ${total} registered suites for this change.`, ""];
  for (const s of planner.selected) lines.push(`- **Selected** \`${s.suiteId}\`${s.reasons.length ? `: ${s.reasons.map(r => publicText(r).replace(/[<>]/g, "")).join("; ")}` : ""}`);
  const n = planner.narrowing;
  if (n?.applied) for (const d of n.dropped) lines.push(`- **Dropped** \`${d.suiteId}\`: its change paths matched, but the planner found the diff cannot affect it: ${publicText(d.reason).replace(/[<>]/g, "")}`);
  for (const id of planner.skipped) lines.push(`- **Not selected** \`${id}\`: the plan found no change affecting it, so it did not run.`);
  if (n?.mode === "shadow") {
    lines.push("", n.notApplied.length ? `_Shadow mode: the planner could not narrow this selection (${n.notApplied.map(c => `\`${c}\``).join(", ")})._`
      : n.dropped.length ? `_Shadow mode: the planner would have dropped ${n.dropped.map(d => `\`${d.suiteId}\``).join(", ")}. Nothing was dropped._`
      : "_Shadow mode: the planner would not have dropped any suite._");
  } else if (n && !n.applied && n.notApplied.length) lines.push("", `_The planner could not narrow this selection safely: ${n.notApplied.map(c => `\`${c}\``).join(", ")}._`);
  return lines;
}
function failureBlock(suiteId: string, f: CheckFailure) {
  const where = f.file ? ` at ${inlineCode(f.line ? `${f.file}:${f.line}` : f.file)}` : "";
  return [`#### ${inlineCode(f.nodeId)}`, "", `Suite \`${suiteId}\`${where} · ${formatDuration(f.durationMs)}`, "", codeBlock(f.message),
    ...(f.excerpt ? ["", "<details><summary>Traceback / log excerpt</summary>", "", codeBlock(f.excerpt), "", "</details>"] : []), ""];
}
const fit = (lines: string[], note: string) => {
  let out = lines.join("\n");
  if (out.length > SAFE_BUDGET) out = `${out.slice(0, SAFE_BUDGET)}\n\n…${note}`;
  return out;
};

export type SuiteCheckView = { state: "pending" | "passed" | "failed"; candidate: string; reason?: string; detail?: SuiteCheckDetail; copy: { pending: string; passed: string; mergedTree?: string } };

/** Title, summary and text of the check run: GitHub check-run markdown. */
export function renderSuiteCheck(view: SuiteCheckView) {
  const { state, candidate, detail } = view, suites = detail?.suites ?? [], planner = detail?.planner;
  const failures = suites.flatMap(s => (s.failures ?? []).map(f => ({ suiteId: s.suiteId, ...f })));
  const failedSuites = suites.filter(s => s.status === "failed");
  const testFailure = state === "failed" && (failedSuites.length > 0 || failures.length > 0);
  const links = [view.copy.mergedTree ? `- **Merged tree tested:** \`${view.copy.mergedTree}\`` : `- **Commit tested:** \`${candidate}\``,
    ...(detail?.runUrl ? [`- **GitHub Actions run:** ${detail.runUrl}`] : []), ...(detail?.jobUrl ? [`- **Job:** ${detail.jobUrl}`] : [])];
  const report = detail?.reportUrl ? ["", `_Optional, for Bugspray account holders:_ [timeline and history on Bugspray](${detail.reportUrl}). Everything needed to act on this check is above.`] : [];

  if (state === "passed" && detail?.cause === "no_runtime_change") {
    const summary = ["**No registered suites needed.** Every changed file matches the repository's reviewed non-runtime paths, so nothing the suites exercise changed.", "", ...links, ...report];
    return { title: "No registered suites needed for this change", summary: fit(summary, "truncated") };
  }
  if (state !== "failed") {
    const headline = state === "passed" ? view.copy.passed : view.copy.pending;
    const summary = [headline, "", ...links, ...(suites.length ? ["", "### Suites", "", ...suiteTable(suites, planner)] : []), ...(planner ? ["", ...plannerSection(planner)] : []), ...report];
    return { title: state === "passed" ? "All selected registered suites passed" : "Registered suite validation", summary: fit(summary, "truncated") };
  }

  let title: string, head: string[];
  if (testFailure) {
    const failedCount = failures.length + suites.reduce((n, s) => n + (s.moreFailures ?? 0), 0);
    title = failedCount ? `${failedCount} test${failedCount === 1 ? "" : "s"} failed in ${failedSuites.length || 1} suite${failedSuites.length > 1 ? "s" : ""}` : `${failedSuites.length} registered suite${failedSuites.length === 1 ? "" : "s"} failed`;
    head = [`**${automaticCheckCategoryLabels.your_pr}.** ${failedCount ? `${failedCount} test${failedCount === 1 ? "" : "s"} failed` : "A registered suite failed"} against this commit.`, "",
      "**What to do:** read the failures below, reproduce locally, fix and push. The suites re-run on the new commit.",
      ...(failures.length ? ["", "**Failing tests:**", ...failures.map(f => `- ${inlineCode(f.nodeId)} (\`${f.suiteId}\`): ${publicText(f.message.split("\n")[0]).replace(/[<>]/g, "").slice(0, 200)}`)] : [])];
  } else {
    const primary = explainAutomaticCheckCode(detail?.cause ?? view.reason ?? "ci_failed_or_missing_evidence");
    if (primary.category === "your_pr") {
      title = primary.title;
      head = [`**${automaticCheckCategoryLabels.your_pr}.** ${primary.happened}`, "", `**What to do:** ${primary.next}`];
    } else {
      // Something changed mid-run: the tests may have run, but the result no longer applies to this commit.
      const movedOn = primary.category === "moved_on", heading = movedOn ? "No usable test result for this commit" : "Bugspray couldn't run the tests";
      title = movedOn ? primary.title : `${heading}: ${primary.title}`;
      head = [`### ${heading}`, "",
        `This is **not a test failure**. ${automaticCheckCategoryLabels[primary.category]}.`, "", `**What happened:** ${primary.happened}`, "", `**Next step:** ${primary.next}`];
    }
  }
  const causeLines = [`**Cause code:** \`${explainAutomaticCheckCode(detail?.cause ?? view.reason ?? "ci_failed_or_missing_evidence").code}\`${view.reason && detail?.cause && view.reason !== detail.cause ? ` (${view.reason})` : ""}`,
    ...(detail?.blockers?.length ? ["", "**Blockers:**", ...detail.blockers.map(b => `- \`${b}\`: ${explainAutomaticCheckCode(b).title}`)] : [])];
  const summary = [...head, "", ...links, ...(suites.length ? ["", "### Suites", "", ...suiteTable(suites, planner)] : []),
    ...(planner ? ["", ...plannerSection(planner)] : []), "", ...causeLines, ...report];
  const more = suites.filter(s => s.moreFailures).map(s => `- \`${s.suiteId}\`: ${s.moreFailures} more failure${s.moreFailures === 1 ? "" : "s"} not shown; see the job log.`);
  const textLines = failures.length || more.length ? ["## Failures", "", ...failures.flatMap(f => failureBlock(f.suiteId, f)), ...more] : [];
  return { title: clip(title, 255), summary: fit(summary, "summary truncated"), ...(textLines.length ? { text: fit(textLines, "more failures truncated; see the job log") } : {}) };
}

export type CheckAnnotation = { path: string; start_line: number; end_line: number; annotation_level: "failure"; title: string; message: string; raw_details?: string };
/** One failure annotation per failing test whose file and line are known. */
export function suiteCheckAnnotations(detail: SuiteCheckDetail | undefined): CheckAnnotation[] {
  return (detail?.suites ?? []).flatMap(s => (s.failures ?? []).filter(f => f.file && f.line).map(f => ({
    path: f.file!, start_line: f.line!, end_line: f.line!, annotation_level: "failure" as const, title: clip(publicText(f.nodeId), 255),
    message: clip(publicText(f.message), 4000), ...(f.excerpt ? { raw_details: clip(publicText(f.excerpt), 4000) } : {}) }))).slice(0, CHECK_ANNOTATIONS_MAX);
}
