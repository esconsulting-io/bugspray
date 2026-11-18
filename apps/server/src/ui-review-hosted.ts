import { uiReviewProjectsSchema, type SelectUiRulesInput, type UiReviewInput } from "../../shared/ui-review.js";
import { reviewUi, selectUiRules, type ClefInvoker, type UiReviewConfiguration, type UiRuleSource } from "./ui-review.js";
import type { ManifestReader } from "./ui-review-manifests.js";
import type { UiRuleTraces } from "./ui-rule-traces.js";

type UiReviewBindings = {
  BUGSPRAY_UI_REVIEW_PROJECTS?: string;
  AI?: {
    run(model: Parameters<ClefInvoker>[0], body: Parameters<ClefInvoker>[1], options: { signal: AbortSignal }): Promise<unknown>;
  };
};

export type HostedUiReview = {
  review(input: UiReviewInput): Promise<Record<string, unknown>>;
  select(input: SelectUiRulesInput): Promise<Record<string, unknown>>;
};

/**
 * Projects and their rule sets come from the workspace database (`rules`). While the database has no UI review
 * project, the BUGSPRAY_UI_REVIEW_PROJECTS env var is the fallback. Submitted or GitHub-read manifests (through
 * `readManifest`, the tenant's GitHub App installation) replace a set for one request. The tools are available
 * whenever a rule source exists, so a workspace can configure projects in Settings without the env var. `traces`
 * records each selection and review as a rule trace.
 */
export function createHostedUiReview(env: UiReviewBindings, sources: { rules?: UiRuleSource; readManifest?: ManifestReader; traces?: UiRuleTraces } = {}): HostedUiReview | undefined {
  const config = env.BUGSPRAY_UI_REVIEW_PROJECTS;
  if (!config && !sources.rules) return undefined;
  const ai = env.AI;
  const deps = {
    invoke: ai && ((model, body, signal) => ai.run(model, body, { signal })) as ClefInvoker | undefined,
    readManifest: sources.readManifest,
    traces: sources.traces
  };
  const configuration: UiReviewConfiguration = {
    rules: sources.rules,
    environment: () => {
      if (!config) return undefined;
      const parsed = uiReviewProjectsSchema.safeParse(parseProjects(config));
      if (!parsed.success) throw new Error("The workspace UI review guidance configuration is invalid.");
      return parsed.data;
    }
  };
  return {
    review: input => reviewUi(input, configuration, deps),
    select: input => selectUiRules(input, configuration, deps)
  };
}

function parseProjects(config: string): unknown {
  try { return JSON.parse(config); } catch { return undefined; }
}
