import { uiReviewProjectsSchema, type SelectUiRulesInput, type UiReviewInput } from "../../shared/ui-review.js";
import { reviewUi, selectUiRules, type ClefInvoker } from "./ui-review.js";
import type { ManifestReader } from "./ui-review-manifests.js";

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
 * Project configuration stays in the tenant manifest (env var); rule text now comes from the repositories
 * that own it, read at a pinned commit through `readManifest` (the tenant's GitHub App installation).
 */
export function createHostedUiReview(env: UiReviewBindings, readManifest?: ManifestReader): HostedUiReview | undefined {
  const config = env.BUGSPRAY_UI_REVIEW_PROJECTS;
  if (!config) return undefined;
  const ai = env.AI;
  const deps = {
    invoke: ai && ((model, body, signal) => ai.run(model, body, { signal })) as ClefInvoker | undefined,
    readManifest
  };
  const projects = () => {
    const parsed = uiReviewProjectsSchema.safeParse(parseProjects(config));
    if (!parsed.success) throw new Error("The workspace UI review guidance configuration is invalid.");
    return parsed.data;
  };
  return {
    review: input => reviewUi(input, projects(), deps),
    select: input => selectUiRules(input, projects(), deps)
  };
}

function parseProjects(config: string): unknown {
  try { return JSON.parse(config); } catch { return undefined; }
}
