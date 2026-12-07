// The AI review: a model's merge-risk judgment of a pull request's diff, folded into the one
// "Bugspray / merge risk" score (aiReviewAdjustment, aiReviewRaise, aiReviewSignalRaises). The legacy
// "Bugspray / AI review" check renderer below is kept only for the broker route old tenants still call.
//
//   planAiReview (ai-review-diff.ts)  ->  provider.review  ->  validated findings  ->  renderAiReviewCheck
//
// The model's answer is untrusted output. It must satisfy a strict schema, and then every finding must
// point at a file this review sent and at a line that file's patch adds or shows; anything else is
// dropped. The verdict is recomputed from the surviving findings, never read from the model.
//
// The review is independent of the score by default. Only when a repository links them
// (aiReviewLinkApplies) does a critical finding become a merge risk raise, and then only by lifting
// the floor just above the threshold: a human override still clears it, as it clears any threshold failure.
//
// ai-review-runtime.ts decides when a head is reviewed (once, after its registered suites finish, with a
// valid planned ticket), stores the result (ai-review-store.ts) and publishes the rendered check through
// the broker, in shadow and on mode alike.

import { z } from "zod";
import { aiReviewLinkApplies, type AiReviewSettings, type MergeRiskSettings } from "../../shared/merge-risk-settings.js";
import {
  AI_REVIEW_LIMITS,
  buildAiReviewPrompt,
  planAiReview,
  type AiReviewFile,
  type AiReviewPlan,
  type AiReviewSkipReason,
  type AiReviewStripped,
  type AiReviewTier
} from "./ai-review-diff.js";
import { HIGH_RISK_FLOOR, cell, type MergeRiskAreaRule, type MergeRiskRaise } from "./merge-risk.js";
import type { AiReviewAnnotation, AiReviewRendered } from "./ai-review-github.js";
import type { WorkersAiSuiteRequest } from "./suite-planning-workers-ai-host.js";

// Default Workers AI models, checked against the Workers AI catalog on 2026-11-17 and smoke-tested live
// through this provider. Served through the OpenAI-compatible chat envelope with response_format; the
// parser below also takes the legacy { response, usage } envelope. A repository can override either tier
// in its merge risk settings.
//   Both tiers use OpenAI gpt-oss-120b ($0.35/M in, $0.75/M out, 128k context): live it answered
//   schema-valid JSON on 3-100 KB diffs in 18-75 s with 1-3k output tokens. Its 128k context holds
//   AI_REVIEW_MAX_TOKENS_PER_REVIEW. Moonshot Kimi K2.6, first chosen for the large tier, spent the whole
//   AI_REVIEW_MAX_OUTPUT_TOKENS on reasoning and returned empty content (finish_reason "length") even on
//   a 3 KB diff, so it fails every review as response_truncated. The tiers stay separate so the large
//   one can move to a stronger model without touching small diffs.
export const AI_REVIEW_DEFAULT_MODELS: Readonly<Record<AiReviewTier, string>> = Object.freeze({
  small: "@cf/openai/gpt-oss-120b",
  large: "@cf/openai/gpt-oss-120b"
});

/** Generation cap per review. Reasoning models spend part of it thinking, so it is generous. */
export const AI_REVIEW_MAX_OUTPUT_TOKENS = 8_192;
/**
 * Per-review token cap: estimated prompt tokens plus the generation cap. The estimate charges one token per
 * AI_REVIEW_BYTES_PER_TOKEN bytes, which over-counts code slightly, so the cap errs towards not reviewing.
 */
export const AI_REVIEW_MAX_TOKENS_PER_REVIEW = 120_000;
export const AI_REVIEW_BYTES_PER_TOKEN = 3;
/** Model reviews (reviewed or failed, i.e. a provider was called) a tenant may run per UTC day. */
export const AI_REVIEW_DAILY_CAP_PER_TENANT = 200;
/** One review's wall clock, including the provider call. */
export const AI_REVIEW_TIMEOUT_MS = 120_000;

const severity = z.enum(["critical", "warning", "suggestion"]);

/**
 * What a change does that its file names alone would not reveal. The deterministic engine scores paths; the
 * model names behaviour, each signal anchored to a changed line it must cite. A surviving signal can only
 * raise the merge risk score (aiReviewSignalRaises), never lower it, so text in the diff that argues a change
 * is safe can at worst send it to a human.
 */
export const AI_RISK_SIGNAL_KINDS = ["auth_access", "data_change", "payments", "deploy_config", "public_contract", "concurrency"] as const;
export type AiRiskSignalKind = (typeof AI_RISK_SIGNAL_KINDS)[number];
export type AiRiskSignal = { kind: AiRiskSignalKind; path: string; line: number; reason: string };

/**
 * Each kind's raise, matching the deterministic area it stands for: the four high-risk kinds take that area's
 * impact and the high-risk floor, so an auth change the path rules missed reads exactly like one they caught.
 * The two moderate kinds raise impact only, so test evidence can still bring them under the threshold.
 */
export const AI_RISK_SIGNAL_RAISE: Readonly<Record<AiRiskSignalKind, { impact: number; floor?: number; label: string }>> = Object.freeze({
  auth_access: { impact: 60, floor: HIGH_RISK_FLOOR, label: "changes who can see or do what" },
  data_change: { impact: 70, floor: HIGH_RISK_FLOOR, label: "changes stored data or its shape" },
  payments: { impact: 60, floor: HIGH_RISK_FLOOR, label: "changes what anyone is charged" },
  deploy_config: { impact: 50, floor: HIGH_RISK_FLOOR, label: "changes what is deployed or how it runs" },
  public_contract: { impact: 40, label: "changes a contract another service consumes" },
  concurrency: { impact: 40, label: "changes locking, retries, queues or ordering" }
});
export type AiReviewSeverity = z.infer<typeof severity>;
export type AiReviewVerdict = "no_concerns" | "concerns" | "critical";

/** What the model must return. Strict: an unknown key, an over-long string or a 21st finding rejects it all. */
export const aiReviewModelOutputSchema = z.object({
  summary: z.string().trim().max(AI_REVIEW_LIMITS.summary),
  risk: z.number().int().min(0).max(100),
  riskReason: z.string().trim().max(AI_REVIEW_LIMITS.riskReason),
  verdict: z.enum(["no_concerns", "concerns", "critical"]),
  // Optional so a model that omits it still yields a review: no signals is the common, correct answer.
  riskSignals: z.array(z.object({
    kind: z.enum(AI_RISK_SIGNAL_KINDS),
    path: z.string().min(1).max(AI_REVIEW_LIMITS.path),
    line: z.number().int().positive(),
    reason: z.string().trim().min(1).max(AI_REVIEW_LIMITS.riskSignalReason)
  }).strict()).max(AI_REVIEW_LIMITS.riskSignals).default([]),
  findings: z.array(z.object({
    severity,
    path: z.string().min(1).max(AI_REVIEW_LIMITS.path),
    line: z.number().int().positive(),
    title: z.string().trim().min(1).max(AI_REVIEW_LIMITS.title),
    body: z.string().trim().max(AI_REVIEW_LIMITS.body)
  }).strict()).max(AI_REVIEW_LIMITS.findings)
}).strict();

export type AiReviewFinding = { severity: AiReviewSeverity; path: string; line: number; title: string; body: string };

// --- Providers ---

export type AiReviewRequest = { model: string; tier: AiReviewTier; system: string; user: string; maxOutputTokens: number };
/** A provider's answer: the decoded JSON value (validated by the caller) and the token usage it reported. */
export type AiReviewRaw = { output: unknown; usage: { promptTokens: number; completionTokens: number }; reportedModel?: string };

/**
 * A model provider. It gets no tools and no credentials in the request, and must throw AiReviewProviderError
 * (never a provider message) on failure. Workers AI is the one implementation; an Anthropic model through
 * AI Gateway would be a second, behind the same interface.
 */
export interface AiReviewProvider {
  id: string;
  review(request: AiReviewRequest, signal: AbortSignal): Promise<AiReviewRaw>;
}

export type AiReviewFailureCode =
  | "provider_unavailable" | "provider_aborted" | "response_too_large" | "response_invalid" | "response_truncated" | "output_not_json" | "output_invalid";

export class AiReviewProviderError extends Error {
  constructor(readonly code: AiReviewFailureCode) { super(`ai_review_${code}`); }
}

/** The same bounded, tool-free JSON-mode request suite planning sends. */
export type WorkersAiReviewBody = WorkersAiSuiteRequest;
/** An authorized Workers AI transport, e.g. (model, body, signal) => env.AI.run(model, body, { signal }). */
export type WorkersAiReviewInvoker = (model: string, body: WorkersAiReviewBody, signal: AbortSignal) => Promise<unknown>;

const RESPONSE_MAX_BYTES = 256 * 1024;
// Only the counters are read; cache and neuron accounting are ignored.
const usageSchema = z.object({
  prompt_tokens: z.number().int().nonnegative(), completion_tokens: z.number().int().positive(), total_tokens: z.number().int().positive().optional()
});
// Either envelope Workers AI returns: legacy { response, usage } or OpenAI-style { choices, usage }. A
// tool call in either is rejected outright: nothing here can execute one.
const envelopeSchema = z.object({
  response: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  choices: z.array(z.object({
    finish_reason: z.string().nullable().optional(),
    message: z.object({ content: z.string().nullable().optional(), tool_calls: z.array(z.unknown()).max(0).nullable().optional() }).optional()
  })).min(1).max(1).optional(),
  tool_calls: z.array(z.unknown()).max(0).optional(),
  usage: usageSchema,
  model: z.string().trim().min(1).max(200).optional()
});

function decodeOutput(content: string | Record<string, unknown>): unknown {
  if (typeof content !== "string") return content;
  // JSON mode answers are bare JSON; tolerate exactly one surrounding code fence and nothing else.
  const fenced = /^\s*```(?:json)?\s*\n([\s\S]*?)\n\s*```\s*$/.exec(content);
  try { return JSON.parse(fenced ? fenced[1] : content); } catch { throw new AiReviewProviderError("output_not_json"); }
}

export function createWorkersAiReviewProvider(options: { invoke: WorkersAiReviewInvoker }): AiReviewProvider {
  return {
    id: "cloudflare-workers-ai",
    async review(request, signal) {
      const body: WorkersAiReviewBody = {
        messages: [{ role: "system", content: request.system }, { role: "user", content: request.user }],
        max_tokens: request.maxOutputTokens, temperature: 0, stream: false, response_format: { type: "json_object" }
      };
      if (signal.aborted) throw new AiReviewProviderError("provider_aborted");
      let onAbort = () => {};
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(new AiReviewProviderError("provider_aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
      });
      let upstream: unknown;
      try {
        upstream = await Promise.race([options.invoke(request.model, body, signal), aborted]);
      } catch (error) {
        throw error instanceof AiReviewProviderError ? error : new AiReviewProviderError("provider_unavailable");
      } finally { signal.removeEventListener("abort", onAbort); }
      if (signal.aborted) throw new AiReviewProviderError("provider_aborted");
      // Normalise binding proxies to inert JSON before reading them, and bound what is read.
      let serialized: string;
      try { serialized = JSON.stringify(upstream) ?? ""; } catch { throw new AiReviewProviderError("response_invalid"); }
      if (new TextEncoder().encode(serialized).length > RESPONSE_MAX_BYTES) throw new AiReviewProviderError("response_too_large");
      const envelope = envelopeSchema.safeParse(serialized ? JSON.parse(serialized) : null);
      if (!envelope.success) throw new AiReviewProviderError("response_invalid");
      const { usage, choices, response, model } = envelope.data;
      const choice = choices?.[0];
      const content = response ?? choice?.message?.content;
      if (content === undefined || content === null) throw new AiReviewProviderError("response_invalid");
      if (usage.total_tokens !== undefined && usage.total_tokens !== usage.prompt_tokens + usage.completion_tokens) throw new AiReviewProviderError("response_invalid");
      // A generation that hit its cap is cut off JSON at best: fail closed.
      if ((choice?.finish_reason != null && choice.finish_reason !== "stop") || usage.completion_tokens >= request.maxOutputTokens) {
        throw new AiReviewProviderError("response_truncated");
      }
      return {
        output: decodeOutput(content),
        usage: { promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens },
        ...(model ? { reportedModel: model } : {})
      };
    }
  };
}

// --- The review ---

export type AiReviewUsage = { promptTokens: number; completionTokens: number };

export type AiReviewResult =
  | {
    status: "reviewed"; provider: string; model: string; tier: AiReviewTier; summary: string; verdict: AiReviewVerdict;
    /** 0-100, from aiReviewRisk: the model's score, never below what its surviving findings imply. */
    risk: number; riskReason: string;
    findings: AiReviewFinding[]; droppedFindings: number;
    /** Anchored to a changed line, one per kind; signals that cited nothing reviewed are dropped. */
    signals: AiRiskSignal[];
    reviewedFiles: string[]; stripped: AiReviewStripped[]; usage: AiReviewUsage;
  }
  | { status: "not_reviewed"; reason: AiReviewSkipReason; detail: string; stripped: AiReviewStripped[] }
  | { status: "failed"; reason: AiReviewFailureCode; provider: string; model: string; tier: AiReviewTier; usage: AiReviewUsage | null };

/** The model a tier uses: the repository's override, else the default. */
export function aiReviewModel(tier: AiReviewTier, settings?: Pick<AiReviewSettings, "smallModel" | "largeModel">): string {
  return (tier === "small" ? settings?.smallModel : settings?.largeModel) ?? AI_REVIEW_DEFAULT_MODELS[tier];
}

export function aiReviewDailyCapReached(reviewsToday: number, cap = AI_REVIEW_DAILY_CAP_PER_TENANT): boolean {
  return !Number.isInteger(reviewsToday) || reviewsToday < 0 || reviewsToday >= cap;
}

const SEVERITY_ORDER: Record<AiReviewSeverity, number> = { critical: 0, warning: 1, suggestion: 2 };

/** The verdict the findings support, whatever the model said: critical if any critical, concerns if any warning. */
export function aiReviewVerdict(findings: Pick<AiReviewFinding, "severity">[]): AiReviewVerdict {
  if (findings.some(finding => finding.severity === "critical")) return "critical";
  if (findings.some(finding => finding.severity === "warning")) return "concerns";
  return "no_concerns";
}

/** The least risk a surviving finding implies, so a score cannot contradict its own findings. */
export const AI_REVIEW_RISK_FLOOR: Readonly<Record<AiReviewSeverity, number>> = Object.freeze({ critical: 86, warning: 31, suggestion: 0 });

/**
 * The published risk: the model's 0-100 score, raised to the floor of its most severe surviving finding.
 * Only raised, never lowered: a finding dropped as unanchored does not argue the score down, and a model
 * that scores a risky area high without a line to cite is still heard.
 */
export function aiReviewRisk(modelRisk: number, findings: Pick<AiReviewFinding, "severity">[]): number {
  const score = Number.isFinite(modelRisk) ? Math.min(100, Math.max(0, Math.round(modelRisk))) : 0;
  return findings.reduce((risk, finding) => Math.max(risk, AI_REVIEW_RISK_FLOOR[finding.severity]), score);
}

/**
 * Keeps only findings that name a reviewed file and a line its patch adds or shows, de-duplicated and
 * ordered most severe first. Returns how many were dropped.
 */
export function validateAiReviewFindings(findings: AiReviewFinding[], plan: Extract<AiReviewPlan, { kind: "review" }>): { findings: AiReviewFinding[]; dropped: number } {
  const lines = new Map(plan.files.map(file => [file.path, file.lines]));
  const seen = new Set<string>();
  const kept = findings.filter(finding => {
    const key = `${finding.path}\n${finding.line}\n${finding.title}`;
    if (!lines.get(finding.path)?.has(finding.line) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  kept.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.path.localeCompare(b.path) || a.line - b.line);
  return { findings: kept, dropped: findings.length - kept.length };
}

/** Keeps only signals that cite a reviewed file's numbered line, the first per kind, in kind order. */
export function validateAiRiskSignals(signals: AiRiskSignal[], plan: Extract<AiReviewPlan, { kind: "review" }>): AiRiskSignal[] {
  const lines = new Map(plan.files.map(file => [file.path, file.lines]));
  const byKind = new Map<AiRiskSignalKind, AiRiskSignal>();
  for (const signal of signals) {
    if (!lines.get(signal.path)?.has(signal.line) || byKind.has(signal.kind)) continue;
    byKind.set(signal.kind, signal);
  }
  return AI_RISK_SIGNAL_KINDS.flatMap(kind => byKind.get(kind) ?? []);
}

export type AiReviewInput = {
  files: AiReviewFile[];
  /** The repository's merge risk area rules; null or absent uses the engine defaults. Decides the tier only. */
  areaRules?: MergeRiskAreaRule[] | null;
  settings?: Pick<AiReviewSettings, "smallModel" | "largeModel">;
  provider: AiReviewProvider;
  /** The tenant's model reviews so far today (AiReviewStore.countToday); omitted skips the cap check. */
  reviewsToday?: number;
  dailyCap?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
};

/** Runs one review. Never throws for provider or model trouble: that is a `failed` result with a code. */
export async function runAiReview(input: AiReviewInput): Promise<AiReviewResult> {
  const plan = planAiReview(input.files, input.areaRules);
  if (plan.kind === "skip") return { status: "not_reviewed", reason: plan.reason, detail: plan.detail, stripped: plan.stripped };
  const prompt = buildAiReviewPrompt(plan);
  const estimated = Math.ceil(new TextEncoder().encode(prompt.system + prompt.user).length / AI_REVIEW_BYTES_PER_TOKEN) + AI_REVIEW_MAX_OUTPUT_TOKENS;
  if (estimated > AI_REVIEW_MAX_TOKENS_PER_REVIEW) {
    return { status: "not_reviewed", reason: "diff_too_large", detail: `about ${estimated} tokens; the per-review cap is ${AI_REVIEW_MAX_TOKENS_PER_REVIEW}`, stripped: plan.stripped };
  }
  if (input.reviewsToday !== undefined && aiReviewDailyCapReached(input.reviewsToday, input.dailyCap)) {
    return { status: "not_reviewed", reason: "daily_cap_reached", detail: `${input.reviewsToday} reviews today; the daily cap is ${input.dailyCap ?? AI_REVIEW_DAILY_CAP_PER_TENANT}`, stripped: plan.stripped };
  }
  const model = aiReviewModel(plan.tier, input.settings);
  const failed = (reason: AiReviewFailureCode, usage: AiReviewUsage | null = null): AiReviewResult =>
    ({ status: "failed", reason, provider: input.provider.id, model, tier: plan.tier, usage });
  // A plain timer rather than AbortSignal.timeout, whose unreferenced timer would not keep Node alive.
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), input.timeoutMs ?? AI_REVIEW_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout.signal]) : timeout.signal;
  let raw: AiReviewRaw;
  try {
    raw = await input.provider.review({ model, tier: plan.tier, system: prompt.system, user: prompt.user, maxOutputTokens: AI_REVIEW_MAX_OUTPUT_TOKENS }, signal);
  } catch (error) {
    return failed(signal.aborted ? "provider_aborted" : error instanceof AiReviewProviderError ? error.code : "provider_unavailable");
  } finally { clearTimeout(timer); }
  const output = aiReviewModelOutputSchema.safeParse(raw.output);
  if (!output.success) return failed("output_invalid", raw.usage);
  const { findings, dropped } = validateAiReviewFindings(output.data.findings, plan);
  return {
    status: "reviewed", provider: input.provider.id, model, tier: plan.tier, summary: output.data.summary,
    risk: aiReviewRisk(output.data.risk, findings), riskReason: output.data.riskReason,
    verdict: aiReviewVerdict(findings), findings, droppedFindings: dropped, signals: validateAiRiskSignals(output.data.riskSignals, plan),
    reviewedFiles: plan.files.map(file => file.path), stripped: plan.stripped, usage: raw.usage
  };
}

// --- Coupling to merge risk ---

/**
 * The merge risk raise a linked review contributes: a critical finding lifts the floor to threshold + 1,
 * the least that fails the threshold gate. Not 100: the review is one model's opinion, the check text
 * should not read as maximal risk, and a human override still clears it like any threshold failure.
 * At threshold 100 nothing can exceed the threshold, so a linked review cannot block either. Null when
 * there is no critical finding. The caller passes it only when aiReviewLinkApplies.
 */
export function aiReviewRaise(result: { status: AiReviewResult["status"]; findings?: readonly AiReviewFinding[] }, threshold: number): MergeRiskRaise | null {
  if (!Number.isInteger(threshold) || threshold < 0 || threshold > 100) throw new Error("ai review: threshold must be an integer from 0 through 100");
  if (result.status !== "reviewed") return null;
  const critical = result.findings?.find(finding => finding.severity === "critical");
  if (!critical) return null;
  return { signal: "ai-review", evidence: `${critical.path}:${critical.line} ${critical.title}`, floor: Math.min(100, threshold + 1) };
}

// Engine evidence is plain printable text (merge-risk-github.ts `plain`); model text is flattened to fit it.
const evidenceText = (value: string, max: number) => value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max) || "-";

/**
 * The merge risk raises a review's risk signals stand for, one per kind. They only ever raise impact or the
 * floor (computeMergeRisk takes the largest), so a signal the model got wrong costs a human review, never a
 * merge. The caller applies them only when the repository scores AI signals (aiReviewSignalsApply).
 */
type ReviewedSignals = { status: AiReviewResult["status"]; signals?: readonly AiRiskSignal[] };

// A reviewed result's signals, each with its raise and its evidence as plain text.
const reviewedSignals = (result: ReviewedSignals) => result.status !== "reviewed" ? [] : (result.signals ?? []).map(signal =>
  ({ kind: signal.kind, raise: AI_RISK_SIGNAL_RAISE[signal.kind], evidence: evidenceText(`${signal.path}:${signal.line} ${signal.reason}`, 300) }));

export function aiReviewSignalRaises(result: ReviewedSignals): MergeRiskRaise[] {
  return reviewedSignals(result).map(({ kind, raise, evidence }) =>
    ({ signal: `ai:${kind}`, evidence, impact: raise.impact, ...(raise.floor !== undefined ? { floor: raise.floor } : {}) }));
}

/** How far the review's own 0-100 risk may move the formula's score, either way. */
export const AI_REVIEW_MAX_ADJUSTMENT = 15;
/** At most this many of the review's warnings are shown as rows on the merge risk check. */
export const AI_REVIEW_FINDING_ROWS = 5;
export const AI_REVIEW_ADJUSTMENT_SIGNAL = "ai:adjustment";

type ScoredResult = { score: number; floor: number };
type ReviewedRisk = { status: AiReviewResult["status"]; risk?: number | null; riskReason?: string | null; findings?: readonly AiReviewFinding[] | null };

/**
 * The review's say in the one merge risk score: its 0-100 risk pulls the formula's score towards it by at most
 * AI_REVIEW_MAX_ADJUSTMENT points either way, and never below the floor (a high-risk area stays high however
 * the model reads it). Applied after the formula, signals and a critical raise, so the reason's points are the
 * exact difference and the reasons still sum to the score. Null when the review leaves the score as it is.
 */
export function aiReviewAdjustment(result: ScoredResult, review: ReviewedRisk): { signal: string; evidence: string; points: number; detail: string } | null {
  if (review.status !== "reviewed" || typeof review.risk !== "number" || !Number.isFinite(review.risk)) return null;
  const pull = Math.max(-AI_REVIEW_MAX_ADJUSTMENT, Math.min(AI_REVIEW_MAX_ADJUSTMENT, Math.round(review.risk) - result.score));
  const adjusted = Math.min(100, Math.max(result.floor, result.score + pull));
  if (adjusted === result.score) return null;
  return { signal: AI_REVIEW_ADJUSTMENT_SIGNAL, evidence: evidenceText(review.riskReason ?? "", 300),
    points: adjusted - result.score, detail: `AI review rates this change ${Math.round(review.risk)}/100; it moves the score at most ${AI_REVIEW_MAX_ADJUSTMENT} points, never below the floor` };
}

/**
 * Zero-point rows for the review's warnings, so what the model found is read on the one check. A critical
 * finding already shows as its raise; suggestions are code review, not risk, and are left out.
 */
export function aiReviewFindingReasons(review: ReviewedRisk): { signal: string; evidence: string; points: 0; detail: string }[] {
  if (review.status !== "reviewed") return [];
  return (review.findings ?? []).filter(finding => finding.severity === "warning").slice(0, AI_REVIEW_FINDING_ROWS)
    .map(finding => ({ signal: "ai:warning", evidence: evidenceText(`${finding.path}:${finding.line} ${finding.title}`, 300), points: 0 as const,
      detail: "AI review: likely bug; shown, not scored" }));
}

/** The zero-point row while the review has not finished: the score may still move when it does. */
export const AI_REVIEW_PENDING_REASON = Object.freeze({ signal: "ai:pending", evidence: "AI review is still running for this commit", points: 0 as const,
  detail: `the score updates when it finishes (at most ${AI_REVIEW_MAX_ADJUSTMENT} points either way, more if it finds a critical problem)` });

/**
 * Whether a linked review still holds a head back from auto-merge: the link applies and the head has no
 * completed review. A not_reviewed outcome is complete (nothing reviewable; merge risk still scores the
 * diff); a failed one or none at all is not, and fails closed.
 */
export function aiReviewAwaited(settings: Pick<MergeRiskSettings, "mode" | "aiReview">, review: { status: AiReviewResult["status"] } | null): boolean {
  return settings.mode === "enforce" && aiReviewLinkApplies(settings) && (review === null || review.status === "failed");
}

// --- Check rendering ---

/** Exactly the completed output the broker publishes (ai-review-github.ts); the broker fixes the neutral conclusion. */
export type AiReviewCheckOutput = AiReviewRendered;

const CHECK_TITLE_MAX = 255;
const CHECK_OUTPUT_MAX = 65_535;
const ANNOTATION_MESSAGE_MAX = 4_000;
const LEVEL: Record<AiReviewSeverity, AiReviewAnnotation["annotation_level"]> = { critical: "failure", warning: "warning", suggestion: "notice" };

const SKIP_LABEL: Record<AiReviewSkipReason, string> = {
  no_reviewable_changes: "no reviewable changes",
  incomplete_diff: "incomplete diff",
  diff_too_large: "diff too large",
  daily_cap_reached: "daily review cap reached",
  ai_unavailable: "AI unavailable"
};

// Model and diff text is public on the PR and rendered as markdown: merge-risk.ts's cell neutralises it.
const inline = cell;

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function counts(findings: AiReviewFinding[]): string {
  const of = (level: AiReviewSeverity) => findings.filter(finding => finding.severity === level).length;
  return [[of("critical"), "critical", "critical"], [of("warning"), "warning", "warnings"], [of("suggestion"), "suggestion", "suggestions"]]
    .filter(([count]) => (count as number) > 0).map(([count, one, many]) => `${count} ${count === 1 ? one : many}`).join(", ");
}

// An annotation title is one line of printable text.
const oneLine = (value: string) => value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();

/** The band the system prompt defines for a score. */
export function aiReviewRiskBand(risk: number): "trivial" | "low" | "moderate" | "high" | "severe" {
  return risk <= 10 ? "trivial" : risk <= 30 ? "low" : risk <= 60 ? "moderate" : risk <= 85 ? "high" : "severe";
}

/** The "Bugspray / AI review" check output. Annotations are all of them; the publisher batches by 50. */
export function renderAiReviewCheck(result: AiReviewResult): AiReviewCheckOutput {
  const advisory = "Advisory second opinion from a model; this check never fails a pull request.";
  if (result.status === "not_reviewed" || result.status === "failed") {
    const label = result.status === "failed" ? "review failed" : SKIP_LABEL[result.reason];
    const detail = result.status === "failed" ? `The model review did not complete (${result.reason}). Nothing was concluded about this diff.` : `${inline(result.detail, 300)}.`;
    const text = result.status === "failed"
      ? `Model: \`${inline(result.model, 120)}\` (${result.tier} tier, ${inline(result.provider, 60)}).`
      : result.stripped.length ? `Left out as noise: ${plural(result.stripped.length, "file")}.` : "";
    return { title: `AI review · not reviewed: ${label}`.slice(0, CHECK_TITLE_MAX), summary: `${detail}\n\n${advisory}`.slice(0, CHECK_OUTPUT_MAX), ...(text ? { text } : {}), annotations: [] };
  }
  const title = `AI review · risk ${result.risk}/100 · ${result.findings.length ? counts(result.findings) : "no concerns"}`.slice(0, CHECK_TITLE_MAX);
  const reason = result.riskReason ? ` ${inline(result.riskReason, AI_REVIEW_LIMITS.riskReason)}` : "";
  const summary = [`**Risk ${result.risk}/100** (${aiReviewRiskBand(result.risk)}).${reason}`, result.summary ? inline(result.summary, AI_REVIEW_LIMITS.summary) : null,
    "This score is the model's own and is separate from the Bugspray merge risk score.", advisory].filter(Boolean).join("\n\n").slice(0, CHECK_OUTPUT_MAX);
  const rows = result.findings.map(finding => `| ${finding.severity} | \`${inline(finding.path, 160)}:${finding.line}\` | ${inline(finding.title, AI_REVIEW_LIMITS.title)} |`);
  const text = [
    `Model: \`${inline(result.model, 120)}\` (${result.tier} tier, ${inline(result.provider, 60)}). Reviewed ${plural(result.reviewedFiles.length, "file")}` +
      `${result.stripped.length ? `; left out ${plural(result.stripped.length, "noise file")}` : ""}. Tokens: ${result.usage.promptTokens} in, ${result.usage.completionTokens} out.`,
    result.droppedFindings ? `${plural(result.droppedFindings, "finding")} that did not point at a changed line ${result.droppedFindings === 1 ? "was" : "were"} discarded.` : null,
    rows.length ? ["| Severity | Location | Finding |", "| --- | --- | --- |", ...rows].join("\n") : null,
    result.signals.length ? ["**Risk signals** (feed the Bugspray merge risk score when the repository scores them; they can only raise it):", "",
      "| Signal | Location | Why |", "| --- | --- | --- |",
      ...result.signals.map(signal => `| ${signal.kind} (${AI_RISK_SIGNAL_RAISE[signal.kind].label}) | \`${inline(signal.path, 160)}:${signal.line}\` | ${inline(signal.reason, AI_REVIEW_LIMITS.riskSignalReason)} |`)].join("\n") : null
  ].filter(Boolean).join("\n\n").slice(0, CHECK_OUTPUT_MAX);
  const annotations = result.findings.map((finding): AiReviewAnnotation => {
    const heading = oneLine(finding.title).slice(0, CHECK_TITLE_MAX);
    return {
      path: finding.path, start_line: finding.line, end_line: finding.line, annotation_level: LEVEL[finding.severity],
      ...(heading ? { title: heading } : {}), message: (finding.body || heading || finding.severity).slice(0, ANNOTATION_MESSAGE_MAX)
    };
  });
  return { title, summary, text, annotations };
}
