import assert from "node:assert/strict";
import { DEFAULT_MERGE_RISK_SETTINGS } from "../../shared/merge-risk-settings.js";
import {
  aiReviewSignalRaises, aiReviewAdjustment, aiReviewFindingReasons, validateAiRiskSignals, AI_REVIEW_MAX_ADJUSTMENT,
  AI_REVIEW_DAILY_CAP_PER_TENANT,
  AI_REVIEW_DEFAULT_MODELS,
  AI_REVIEW_MAX_OUTPUT_TOKENS,
  AiReviewProviderError,
  aiReviewAwaited,
  aiReviewDailyCapReached,
  aiReviewModel,
  aiReviewRaise,
  aiReviewVerdict,
  createWorkersAiReviewProvider,
  renderAiReviewCheck,
  runAiReview,
  type AiReviewProvider,
  type AiReviewResult,
  type WorkersAiReviewInvoker, AI_REVIEW_RISK_FLOOR, aiReviewRisk, aiReviewRiskBand } from "./ai-review.js";
import type { AiReviewFile } from "./ai-review-diff.js";
import { aiReviewOutputSchema as publishableSchema } from "./ai-review-github.js";
import { computeMergeRisk } from "./merge-risk.js";

// apps/web/src/export.tsx: new lines 10-13 (11-12 added); apps/server/src/session-auth.ts: new line 1.
const files: AiReviewFile[] = [
  { path: "apps/web/src/export.tsx", status: "modified", additions: 2, deletions: 1, patch: "@@ -10,3 +10,4 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = b / 0;\n const d = 4;" },
  { path: "pnpm-lock.yaml", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n+lock" }
];
const smallFiles = files.slice(0, 1);
const usage = { prompt_tokens: 900, completion_tokens: 120, total_tokens: 1020 };
const output = {
  summary: "Division by zero in export.",
  risk: 12, // Below the critical findings' floor: raised.
  riskReason: "Arithmetic in the export path.",
  verdict: "no_concerns", // Contradicts the findings: never trusted.
  findings: [
    { severity: "warning", path: "apps/web/src/export.tsx", line: 12, title: "Division by zero", body: "b / 0 is Infinity." },
    { severity: "critical", path: "apps/web/src/export.tsx", line: 13, title: "Context line issue", body: "Context lines are citable." },
    { severity: "critical", path: "apps/web/src/export.tsx", line: 11, title: "Removed line", body: "Old line 11 was removed; new line 11 is added, so this stays." },
    { severity: "critical", path: "apps/web/src/export.tsx", line: 40, title: "Outside any hunk", body: "dropped" },
    { severity: "critical", path: "apps/server/src/secret.ts", line: 1, title: "Not a reviewed file", body: "dropped" },
    { severity: "critical", path: "pnpm-lock.yaml", line: 1, title: "Stripped noise file", body: "dropped" },
    { severity: "warning", path: "apps/web/src/export.tsx", line: 12, title: "Division by zero", body: "duplicate, dropped" },
    { severity: "suggestion", path: "apps/web/src/export.tsx", line: 10, title: "Name a", body: "" }
  ]
};

// --- Workers AI provider with a fake invoke ---
const calls: { model: string; body: Parameters<WorkersAiReviewInvoker>[1] }[] = [];
const fake = (response: unknown): AiReviewProvider => createWorkersAiReviewProvider({
  invoke: async (model, body) => { calls.push({ model, body }); return typeof response === "function" ? (response as () => unknown)() : response; }
});

const reviewed = await runAiReview({ files, provider: fake({ response: JSON.stringify(output), usage }) });
assert.equal(calls.length, 1);
const sent = calls[0];
assert.equal(sent.model, AI_REVIEW_DEFAULT_MODELS.small, "a small diff in no sensitive area uses the small model");
assert.deepEqual(Object.keys(sent.body).sort(), ["max_tokens", "messages", "response_format", "stream", "temperature"], "no tools, functions or extras are sent");
assert.equal(sent.body.temperature, 0);
assert.equal(sent.body.stream, false);
assert.equal(sent.body.max_tokens, AI_REVIEW_MAX_OUTPUT_TOKENS);
assert.deepEqual(sent.body.response_format, { type: "json_object" });
assert.deepEqual(sent.body.messages.map(m => m.role), ["system", "user"]);
assert.doesNotMatch(sent.body.messages[1].content, /pnpm-lock/, "stripped noise is never sent");

assert.equal(reviewed.status, "reviewed");
if (reviewed.status !== "reviewed") throw new Error("unreachable");
assert.deepEqual(reviewed.findings.map(f => [f.severity, f.line, f.title]), [
  ["critical", 11, "Removed line"], ["critical", 13, "Context line issue"], ["warning", 12, "Division by zero"], ["suggestion", 10, "Name a"]
], "only findings on a reviewed file's added or context lines survive, most severe first");
assert.equal(reviewed.droppedFindings, 4);
assert.equal(reviewed.verdict, "critical", "the verdict is recomputed from findings, not read from the model");
assert.equal(reviewed.risk, AI_REVIEW_RISK_FLOOR.critical, "a surviving critical finding lifts a low model score to its floor");
assert.equal(reviewed.riskReason, "Arithmetic in the export path.");

// Risk: the model's score, clamped, and only ever raised by surviving findings.
assert.equal(aiReviewRisk(0, []), 0);
assert.equal(aiReviewRisk(42, []), 42);
assert.equal(aiReviewRisk(42, [{ severity: "suggestion" }]), 42, "a suggestion does not raise");
assert.equal(aiReviewRisk(10, [{ severity: "warning" }]), AI_REVIEW_RISK_FLOOR.warning);
assert.equal(aiReviewRisk(95, [{ severity: "warning" }]), 95, "a floor never lowers a higher score");
assert.equal(aiReviewRisk(150, []), 100);
assert.equal(aiReviewRisk(Number.NaN, []), 0);
assert.deepEqual([0, 10, 11, 30, 31, 60, 61, 85, 86, 100].map(aiReviewRiskBand),
  ["trivial", "trivial", "low", "low", "moderate", "moderate", "high", "high", "severe", "severe"]);
assert.deepEqual(reviewed.usage, { promptTokens: 900, completionTokens: 120 });
assert.deepEqual(reviewed.reviewedFiles, ["apps/web/src/export.tsx"]);
assert.deepEqual(reviewed.stripped, [{ path: "pnpm-lock.yaml", reason: "lockfile" }]);

// Verdict recompute.
assert.equal(aiReviewVerdict([]), "no_concerns");
assert.equal(aiReviewVerdict([{ severity: "suggestion" }]), "no_concerns");
assert.equal(aiReviewVerdict([{ severity: "suggestion" }, { severity: "warning" }]), "concerns");
assert.equal(aiReviewVerdict([{ severity: "warning" }, { severity: "critical" }]), "critical");
const claimedCritical = await runAiReview({ files: smallFiles, provider: fake({ response: { summary: "", risk: 5, riskReason: "Tiny.", verdict: "critical", findings: [] }, usage }) });
assert.ok(claimedCritical.status === "reviewed" && claimedCritical.verdict === "no_concerns", "a model verdict without findings is ignored");

// Tiering and model overrides.
const sensitive = [{ path: "apps/server/src/session-auth.ts", status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+export const x = 1;" }];
await runAiReview({ files: sensitive, provider: fake({ response: { summary: "", risk: 5, riskReason: "Tiny.", verdict: "no_concerns", findings: [] }, usage }) });
assert.equal(calls.at(-1)?.model, AI_REVIEW_DEFAULT_MODELS.large, "a sensitive area uses the large model");
const overridden = await runAiReview({ files: sensitive, settings: { largeModel: "@cf/custom/model" }, provider: fake({ response: { summary: "", risk: 5, riskReason: "Tiny.", verdict: "no_concerns", findings: [] }, usage }) });
assert.equal(calls.at(-1)?.model, "@cf/custom/model");
assert.ok(overridden.status === "reviewed" && overridden.tier === "large" && overridden.model === "@cf/custom/model");
assert.equal(aiReviewModel("small", { smallModel: "@cf/a/b" }), "@cf/a/b");
assert.equal(aiReviewModel("small"), AI_REVIEW_DEFAULT_MODELS.small);

// The OpenAI-style envelope Kimi and gpt-oss return, including a fenced answer and extra accounting.
const chat = await runAiReview({ files: smallFiles, provider: fake({
  id: "x", object: "chat.completion", model: "@cf/openai/gpt-oss-120b", usage: { ...usage, prompt_tokens_details: { cached_tokens: 0 } },
  choices: [{ finish_reason: "stop", message: { role: "assistant", content: "```json\n" + JSON.stringify({ summary: "ok", risk: 5, riskReason: "Tiny.", verdict: "no_concerns", findings: [] }) + "\n```", reasoning_content: "thinking" } }]
}) });
assert.ok(chat.status === "reviewed" && chat.summary === "ok");

// Provider response validation: every malformed, truncated, tool-calling or oversized answer fails closed.
const fail = async (response: unknown) => {
  const result = await runAiReview({ files: smallFiles, provider: fake(response) });
  assert.equal(result.status, "failed", String(JSON.stringify(response)).slice(0, 120));
  return result as Extract<AiReviewResult, { status: "failed" }>;
};
const good = { summary: "", risk: 5, riskReason: "Tiny.", verdict: "no_concerns", findings: [] };
assert.equal((await fail({ response: good })).reason, "response_invalid", "usage is required");
assert.equal((await fail({ usage })).reason, "response_invalid", "an answer is required");
assert.equal((await fail({ response: good, usage, tool_calls: [{ name: "shell" }] })).reason, "response_invalid");
assert.equal((await fail({ choices: [{ finish_reason: "stop", message: { content: "{}", tool_calls: [{ name: "shell" }] } }], usage })).reason, "response_invalid");
assert.equal((await fail({ response: good, usage: { ...usage, total_tokens: 5 } })).reason, "response_invalid");
assert.equal((await fail({ choices: [{ finish_reason: "length", message: { content: "{\"summary\":" } }], usage })).reason, "response_truncated");
assert.equal((await fail({ response: good, usage: { ...usage, completion_tokens: AI_REVIEW_MAX_OUTPUT_TOKENS, total_tokens: 900 + AI_REVIEW_MAX_OUTPUT_TOKENS } })).reason, "response_truncated");
assert.equal((await fail({ response: "Sure! Here is my review: looks good", usage })).reason, "output_not_json");
assert.equal((await fail({ response: "x".repeat(300_000), usage })).reason, "response_too_large");
const invalidOutputs = [
  { ...good, verdict: "fine" },
  { ...good, risk: 101 },
  { ...good, risk: -1 },
  { ...good, risk: 12.5 },
  { ...good, risk: "low" },
  { summary: "", riskReason: "", verdict: "no_concerns", findings: [] },
  { ...good, riskReason: "r".repeat(241) },
  { ...good, extra: "key" },
  { ...good, summary: "s".repeat(601) },
  { ...good, findings: Array.from({ length: 21 }, () => ({ severity: "warning", path: "apps/web/src/export.tsx", line: 12, title: "t", body: "b" })) },
  { ...good, findings: [{ severity: "blocker", path: "a", line: 1, title: "t", body: "b" }] },
  { ...good, findings: [{ severity: "warning", path: "a", line: 0, title: "t", body: "b" }] },
  { ...good, findings: [{ severity: "warning", path: "a", line: 1.5, title: "t", body: "b" }] },
  { ...good, findings: [{ severity: "warning", path: "a", line: 1, title: "t", body: "b", command: "rm -rf" }] }
];
for (const bad of invalidOutputs) {
  const result = await fail({ response: bad, usage });
  assert.equal(result.reason, "output_invalid");
  assert.deepEqual(result.usage, { promptTokens: 900, completionTokens: 120 }, "spend is recorded even when the answer is rejected");
}
assert.equal((await fail(() => { throw new Error("private provider secret"); })).reason, "provider_unavailable");
const leaked = await runAiReview({ files: smallFiles, provider: fake(() => { throw new Error("private provider secret"); }) });
assert.doesNotMatch(JSON.stringify(leaked) + JSON.stringify(renderAiReviewCheck(leaked)), /private provider secret/, "provider errors never leak");
// A provider that hangs is aborted by the timeout; a caller's abort is honoured too.
const hung = await runAiReview({ files: smallFiles, timeoutMs: 20, provider: createWorkersAiReviewProvider({ invoke: () => new Promise(() => {}) }) });
assert.ok(hung.status === "failed" && hung.reason === "provider_aborted");
const controller = new AbortController(); controller.abort();
const cancelled = await runAiReview({ files: smallFiles, signal: controller.signal, provider: fake({ response: good, usage }) });
assert.ok(cancelled.status === "failed" && cancelled.reason === "provider_aborted");
assert.equal(new AiReviewProviderError("output_invalid").message, "ai_review_output_invalid");

// Skips never call a provider.
const before = calls.length;
const noiseOnly = await runAiReview({ files: [files[1]], provider: fake({ response: good, usage }) });
assert.ok(noiseOnly.status === "not_reviewed" && noiseOnly.reason === "no_reviewable_changes");
const incomplete = await runAiReview({ files: [{ ...files[0], patch: undefined }], provider: fake({ response: good, usage }) });
assert.ok(incomplete.status === "not_reviewed" && incomplete.reason === "incomplete_diff");
const capped = await runAiReview({ files: smallFiles, reviewsToday: AI_REVIEW_DAILY_CAP_PER_TENANT, provider: fake({ response: good, usage }) });
assert.ok(capped.status === "not_reviewed" && capped.reason === "daily_cap_reached");
assert.equal(calls.length, before, "not_reviewed outcomes cost nothing");
assert.equal(aiReviewDailyCapReached(0), false);
assert.equal(aiReviewDailyCapReached(AI_REVIEW_DAILY_CAP_PER_TENANT - 1), false);
assert.equal(aiReviewDailyCapReached(AI_REVIEW_DAILY_CAP_PER_TENANT), true);
assert.equal(aiReviewDailyCapReached(3, 3), true);
assert.equal(aiReviewDailyCapReached(Number.NaN), true, "an unreadable count fails closed");

// --- Rendering ---
const rendered = renderAiReviewCheck(reviewed);
assert.equal("conclusion" in rendered, false, "the broker fixes the neutral conclusion");
assert.equal(rendered.title, "AI review · risk 86/100 · 2 critical, 1 warning, 1 suggestion");
assert.match(rendered.summary, /^\*\*Risk 86\/100\*\* \(severe\)\. Arithmetic in the export path\./, "the summary leads with the score, its band and reason");
assert.match(rendered.summary, /separate from the Bugspray merge risk score/);
assert.match(rendered.text ?? "", /@cf\/openai\/gpt-oss-120b/);
assert.match(rendered.text ?? "", /small tier/);
assert.match(rendered.text ?? "", /4 findings that did not point at a changed line were discarded/);
assert.deepEqual(rendered.annotations.map(a => [a.annotation_level, a.start_line, a.end_line]), [["failure", 11, 11], ["failure", 13, 13], ["warning", 12, 12], ["notice", 10, 10]]);
assert.equal(rendered.annotations[3].message, "Name a", "an empty body falls back to the title");
assert.equal(renderAiReviewCheck({ ...reviewed, findings: [], verdict: "no_concerns", droppedFindings: 0, risk: 5 }).title, "AI review · risk 5/100 · no concerns");
assert.equal(renderAiReviewCheck(noiseOnly).title, "AI review · not reviewed: no reviewable changes");
assert.equal(renderAiReviewCheck(incomplete).title, "AI review · not reviewed: incomplete diff");
assert.equal(renderAiReviewCheck(capped).title, "AI review · not reviewed: daily review cap reached");
const failedCheck = renderAiReviewCheck(hung);
assert.equal(failedCheck.title, "AI review · not reviewed: review failed");
for (const output of [rendered, failedCheck, renderAiReviewCheck(noiseOnly), renderAiReviewCheck(incomplete), renderAiReviewCheck(capped)]) {
  assert.deepEqual(publishableSchema.parse(output), output, "every rendered check is exactly what the broker route accepts");
}
// A model title with control characters still renders a single-line annotation title.
const multiline = renderAiReviewCheck({ ...reviewed, findings: [{ ...reviewed.findings[0], title: "line one\nline\ttwo", body: "" }] });
assert.equal(multiline.annotations[0].title, "line one line two");
assert.equal(publishableSchema.safeParse(multiline).success, true);
assert.deepEqual(failedCheck.annotations, []);
// Model text is public markdown: neutralised.
const hostile = renderAiReviewCheck({ ...reviewed, summary: "<img src=x onerror=alert(1)> | `code`", findings: [{ ...reviewed.findings[0], title: "a | b <script>" }] });
assert.doesNotMatch(hostile.summary + hostile.text, /<img|<script|`code`/);
// GitHub caps annotations per request at 50; the renderer returns all of them for the publisher to batch.
const many = renderAiReviewCheck({ ...reviewed, findings: Array.from({ length: 60 }, (_, i) => ({ ...reviewed.findings[2], line: i + 1 })) });
assert.equal(many.annotations.length, 60);

// --- Coupling to merge risk ---
assert.deepEqual(aiReviewRaise(reviewed, 30), { signal: "ai-review", evidence: "apps/web/src/export.tsx:11 Removed line", floor: 31 });
assert.equal(aiReviewRaise(reviewed, 100)?.floor, 100);
assert.equal(aiReviewRaise({ ...reviewed, findings: reviewed.findings.filter(f => f.severity !== "critical") }, 30), null, "no critical, no raise");
assert.equal(aiReviewRaise(noiseOnly, 30), null);
assert.equal(aiReviewRaise(hung, 30), null);
assert.throws(() => aiReviewRaise(reviewed, 101));
// A raised score fails the threshold gate it was computed against.
const raise = aiReviewRaise(reviewed, 30)!;
const score = computeMergeRisk({ files: [{ path: "docs/readme.md", status: "modified", additions: 1, deletions: 0 }], suites: { state: "passed" }, raises: [raise] });
assert.equal(score.score, 31);
assert.ok(score.reasons.some(r => r.signal === "floor:raise:ai-review"));

// Linked mode awaits a completed review; shadow and independent never wait.
const linked = { mode: "enforce", aiReview: { mode: "on", link: "block_on_critical" } } as const;
assert.equal(aiReviewAwaited(linked, null), true);
assert.equal(aiReviewAwaited(linked, { status: "failed" }), true);
assert.equal(aiReviewAwaited(linked, { status: "reviewed" }), false);
assert.equal(aiReviewAwaited(linked, { status: "not_reviewed" }), false);
assert.equal(aiReviewAwaited({ ...linked, aiReview: { ...linked.aiReview, mode: "shadow" } }, null), false);
assert.equal(aiReviewAwaited({ ...linked, mode: "shadow" }, null), false);
assert.equal(aiReviewAwaited(DEFAULT_MERGE_RISK_SETTINGS, null), false);

console.log("AI review self-check passed: provider validation, finding validation, verdict recompute, tiering, render, raise and link");

// Risk signals: anchored to a reviewed line, one per kind, and only ever raising the score.
{
  const plan = { kind: "review" as const, tier: "small" as const, stripped: [], files: [{ path: "src/a.ts", status: "modified", lines: new Set([3, 4]) }] } as unknown as Parameters<typeof validateAiRiskSignals>[1];
  const kept = validateAiRiskSignals([
    { kind: "concurrency", path: "src/a.ts", line: 4, reason: "Drops the lock." },
    { kind: "auth_access", path: "src/a.ts", line: 3, reason: "Skips the tenant check." },
    { kind: "auth_access", path: "src/a.ts", line: 4, reason: "Second of the same kind." },
    { kind: "payments", path: "src/b.ts", line: 3, reason: "Not a reviewed file." }
  ], plan);
  assert.deepEqual(kept.map(s => [s.kind, s.line]), [["auth_access", 3], ["concurrency", 4]], "anchored, first per kind, in kind order");
  const raises = aiReviewSignalRaises({ status: "reviewed", signals: kept });
  assert.deepEqual(raises.map(r => [r.signal, r.impact, r.floor]), [["ai:auth_access", 60, 50], ["ai:concurrency", 40, undefined]]);
  assert.deepEqual(aiReviewSignalRaises({ status: "failed" }), []);
  const base = computeMergeRisk({ files: [{ path: "src/a.ts", status: "modified", additions: 5, deletions: 0 }], suites: { state: "passed" }, coverage: [{ path: "src/a.ts", changedLines: 5, coveredChangedLines: 5 }] });
  const raised = computeMergeRisk({ files: [{ path: "src/a.ts", status: "modified", additions: 5, deletions: 0 }], suites: { state: "passed" }, coverage: [{ path: "src/a.ts", changedLines: 5, coveredChangedLines: 5 }], raises });
  assert.ok(base.score < 50 && raised.score === 50, `a well-tested change the model flags as auth is high risk (${base.score} -> ${raised.score})`);
  const [flagged] = aiReviewSignalRaises({ status: "reviewed", signals: [{ kind: "data_change", path: "src/a.ts", line: 3, reason: "Rewrites\nkeys\u0007." }] });
  assert.equal(flagged.evidence, "src/a.ts:3 Rewrites keys .", "model text is flattened to plain evidence");
  console.log("AI review risk signals verified");
}

// One score: the review's own risk pulls the formula's score at most AI_REVIEW_MAX_ADJUSTMENT either way, never below the floor.
{
  const reviewed = (risk: number) => ({ status: "reviewed" as const, risk, riskReason: "Touches\nshared retry logic." });
  assert.equal(aiReviewAdjustment({ score: 40, floor: 0 }, reviewed(40)), null, "agreement changes nothing");
  assert.deepEqual(aiReviewAdjustment({ score: 40, floor: 0 }, reviewed(30)), { signal: "ai:adjustment", evidence: "Touches shared retry logic.", points: -10,
    detail: `AI review rates this change 30/100; it moves the score at most ${AI_REVIEW_MAX_ADJUSTMENT} points, never below the floor` });
  assert.equal(aiReviewAdjustment({ score: 40, floor: 0 }, reviewed(0))!.points, -AI_REVIEW_MAX_ADJUSTMENT, "a low rating lowers at most 15");
  assert.equal(aiReviewAdjustment({ score: 20, floor: 0 }, reviewed(90))!.points, AI_REVIEW_MAX_ADJUSTMENT, "a high rating raises at most 15");
  assert.equal(aiReviewAdjustment({ score: 89, floor: 50 }, reviewed(10))!.points, -15, "a high-risk area can come down");
  assert.equal(aiReviewAdjustment({ score: 55, floor: 50 }, reviewed(10))!.points, -5, "but never below its floor");
  assert.equal(aiReviewAdjustment({ score: 50, floor: 50 }, reviewed(10)), null);
  assert.equal(aiReviewAdjustment({ score: 95, floor: 0 }, reviewed(100))!.points, 5, "never above 100");
  for (const status of ["not_reviewed", "failed"] as const) assert.equal(aiReviewAdjustment({ score: 40, floor: 0 }, { status }), null, status);
  const finding = (severity: "critical" | "warning" | "suggestion", line: number) => ({ severity, path: "src/a.ts", line, title: `t${line}`, body: "b" });
  const rows = aiReviewFindingReasons({ status: "reviewed", findings: [finding("critical", 1), ...Array.from({ length: 7 }, (_, i) => finding("warning", i + 2)), finding("suggestion", 20)] });
  assert.deepEqual(rows.map(r => [r.signal, r.points, r.evidence]), [2, 3, 4, 5, 6].map(l => ["ai:warning", 0, `src/a.ts:${l} t${l}`]), "warnings only, at most five, zero points");
  console.log("AI review adjustment verified");
}
