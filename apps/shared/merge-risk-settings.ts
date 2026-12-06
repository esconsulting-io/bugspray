import { z } from "zod";
import { registryRepository } from "./suite-registry.js";

// Per-repository settings for the "Bugspray / merge risk" check. They are a Bugspray setting saved by a
// workspace administrator (and audited), never infra-repository config. An unsaved repository uses
// DEFAULT_MERGE_RISK_SETTINGS.

export const MERGE_RISK_MODES = ["off", "shadow", "enforce"] as const;
/** off: no check. shadow: post the check, informational only. enforce: also auto-merge an eligible head (apps/server/src/merge-risk-auto-merge.ts). */
export type MergeRiskMode = (typeof MERGE_RISK_MODES)[number];

/** Structurally identical to the score engine's server-side rule type. */
export type MergeRiskAreaRule = {
  id: string;
  /** RegExp source matched against repository-relative paths. */
  pattern: string;
  /** 0–100 */
  impact: number;
  /** 0–100 minimum score when the rule matches. */
  floor?: number;
  reason: string;
};

export const AI_REVIEW_MODES = ["off", "shadow", "on"] as const;
/**
 * off: no AI review. shadow: review every pull request head after its suites settle, record it, publish the
 * "Bugspray / AI review" check (always neutral) and show its risk signals on the merge risk check without
 * counting them, whatever the link. on: the same, and the link applies.
 */
export type AiReviewMode = (typeof AI_REVIEW_MODES)[number];
export const AI_REVIEW_LINKS = ["independent", "block_on_critical", "score_signals"] as const;
/**
 * independent: the review never touches the merge risk score. block_on_critical: a critical finding raises it
 * above the threshold (enforce mode). score_signals: that, and the review's risk signals raise the score's
 * impact and floor in every merge risk mode, so the published score is the one enforce would use.
 */
export type AiReviewLink = (typeof AI_REVIEW_LINKS)[number];

export type AiReviewSettings = {
  mode: AiReviewMode;
  link: AiReviewLink;
  /** Workers AI model id overriding the engine's small-tier default. */
  smallModel?: string;
  /** Workers AI model id overriding the engine's large-tier default. */
  largeModel?: string;
};

export const DEFAULT_AI_REVIEW_SETTINGS: Readonly<AiReviewSettings> = Object.freeze({ mode: "shadow", link: "independent" });

export type MergeRiskSettings = {
  mode: MergeRiskMode;
  /** 0–100. A score at or below the threshold may auto-merge; a score above the threshold needs a human. */
  threshold: number;
  /** Linear team keys a linked ticket may belong to; empty means any team. */
  allowedLinearTeamKeys: string[];
  /** null uses the score engine's default area rules. */
  areaRules: MergeRiskAreaRule[] | null;
  /** The second-opinion model review. Rows saved before it existed read back as DEFAULT_AI_REVIEW_SETTINGS. */
  aiReview: AiReviewSettings;
};

/** The threshold is provisional until the backtest tunes it. */
export const DEFAULT_MERGE_RISK_THRESHOLD = 30;

export const DEFAULT_MERGE_RISK_SETTINGS: Readonly<MergeRiskSettings> = Object.freeze({
  mode: "shadow",
  threshold: DEFAULT_MERGE_RISK_THRESHOLD,
  allowedLinearTeamKeys: [],
  areaRules: null,
  aiReview: DEFAULT_AI_REVIEW_SETTINGS
});

export const MERGE_RISK_LIMITS = Object.freeze({
  areaRules: 50,
  ruleIdLength: 64,
  patternLength: 300,
  reasonLength: 200,
  linearTeamKeys: 20,
  repositories: 50
});

export function defaultMergeRiskSettings(): MergeRiskSettings {
  return { ...DEFAULT_MERGE_RISK_SETTINGS, allowedLinearTeamKeys: [], areaRules: null, aiReview: { ...DEFAULT_AI_REVIEW_SETTINGS } };
}

/**
 * Whether the AI review may hold back an auto-merge: only a published review (mode on), linked to the
 * score, in a repository whose merge risk actually merges (enforce). Shadow, on either side, never links.
 */
export function aiReviewLinkApplies(settings: Pick<MergeRiskSettings, "mode" | "aiReview">) {
  return settings.mode === "enforce" && settings.aiReview.mode === "on" && settings.aiReview.link !== "independent";
}

/** Whether the review's risk signals count in the score (else they are shown at zero points). */
export function aiReviewSignalsApply(settings: Pick<MergeRiskSettings, "mode" | "aiReview">) {
  return settings.mode !== "off" && settings.aiReview.mode === "on" && settings.aiReview.link === "score_signals";
}

/** The registry's GitHub full-name rule: case-insensitive, so stored and compared lowercased. */
export const mergeRiskRepositorySchema = registryRepository;

const score = z.number().int("Use a whole number.").min(0).max(100);

function compiles(pattern: string) {
  try { new RegExp(pattern); return true; } catch { return false; }
}

export const mergeRiskAreaRuleSchema = z.object({
  id: z.string().regex(new RegExp(`^[a-z0-9][a-z0-9._-]{0,${MERGE_RISK_LIMITS.ruleIdLength - 1}}$`),
    "Use lowercase letters, digits, dots, dashes or underscores."),
  pattern: z.string().min(1).max(MERGE_RISK_LIMITS.patternLength).refine(compiles, "Pattern must be a valid regular expression."),
  impact: score,
  floor: score.optional(),
  reason: z.string().trim().min(1).max(MERGE_RISK_LIMITS.reasonLength)
}).strict();

// A Workers AI catalog id such as @cf/moonshotai/kimi-k2.6. Only the shape is checked; an id the
// catalog no longer serves fails that one review, recorded as failed, and never blocks a merge.
const workersAiModel = z.string().trim().max(120)
  .regex(/^@(cf|hf)\/[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)+$/i, "Use a Workers AI model id such as @cf/openai/gpt-oss-120b.");

export const aiReviewSettingsSchema = z.object({
  mode: z.enum(AI_REVIEW_MODES),
  link: z.enum(AI_REVIEW_LINKS),
  smallModel: workersAiModel.optional(),
  largeModel: workersAiModel.optional()
}).strict();

// The planned-ticket parser (merge-risk-ticket.ts) only detects 2-7 letter team keys, so a stored key
// outside that shape could never match a pull request.
const linearTeamKey = z.string().trim().toUpperCase()
  .regex(/^[A-Z]{2,7}$/, "Use a Linear team key of 2-7 letters such as ES.");

export const mergeRiskSettingsSchema = z.object({
  mode: z.enum(MERGE_RISK_MODES),
  threshold: score,
  allowedLinearTeamKeys: z.array(linearTeamKey).max(MERGE_RISK_LIMITS.linearTeamKeys)
    .refine(keys => new Set(keys).size === keys.length, "Duplicate Linear team keys."),
  areaRules: z.array(mergeRiskAreaRuleSchema).max(MERGE_RISK_LIMITS.areaRules)
    .refine(rules => new Set(rules.map(rule => rule.id)).size === rules.length, "Duplicate area rule ids.")
    .nullable(),
  // Optional on input so a row or client from before the AI review keeps working with its defaults.
  aiReview: aiReviewSettingsSchema.default(() => ({ ...DEFAULT_AI_REVIEW_SETTINGS }))
}).strict();

/** PUT body: the full settings plus the version the editor loaded (0 when never saved). */
export const mergeRiskSettingsUpdateSchema = mergeRiskSettingsSchema.extend({
  expectedVersion: z.number().int().nonnegative()
}).strict();
export type MergeRiskSettingsUpdate = z.input<typeof mergeRiskSettingsUpdateSchema>;

export type MergeRiskRepositorySettings = {
  repository: string;
  settings: MergeRiskSettings;
  source: "saved" | "default";
  /** 0 until first saved. */
  version: number;
  updatedAt: string | null;
  updatedBy: string | null;
  /** The tenant currently gates this repository (Settings repository or manifest repository). */
  gated: boolean;
};

export type MergeRiskSettingsList = {
  canManage: boolean;
  defaults: MergeRiskSettings;
  repositories: MergeRiskRepositorySettings[];
};

/** Descriptive validation message for API errors: `path: message; ...`. */
export function mergeRiskIssues(error: z.ZodError) {
  return error.issues.map(issue => `${issue.path.join(".") || "settings"}: ${issue.message}`).join("; ");
}
