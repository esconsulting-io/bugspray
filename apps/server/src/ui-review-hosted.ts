import { uiReviewProjectsSchema, type UiReviewInput } from "../../shared/ui-review.js";
import { reviewUi, type ClefInvoker } from "./ui-review.js";

type UiReviewBindings = {
  BUGSPRAY_UI_REVIEW_PROJECTS?: string;
  AI?: {
    run(model: Parameters<ClefInvoker>[0], body: Parameters<ClefInvoker>[1], options: { signal: AbortSignal }): Promise<unknown>;
  };
};

export function createHostedUiReview(env: UiReviewBindings) {
  const config = env.BUGSPRAY_UI_REVIEW_PROJECTS;
  if (!config) return undefined;
  const ai = env.AI;
  return async (input: UiReviewInput) => {
    const projects = uiReviewProjectsSchema.safeParse(parseProjects(config));
    if (!projects.success) throw new Error("The workspace UI review guidance configuration is invalid.");
    return reviewUi(input, projects.data, ai && ((model, body, signal) => ai.run(model, body, { signal })));
  };
}

function parseProjects(config: string): unknown {
  try { return JSON.parse(config); } catch { return undefined; }
}
