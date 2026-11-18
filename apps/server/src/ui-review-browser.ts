import type { Page } from "@playwright/test";
import { uiReviewEvidenceSchema, type UiReviewEvidence } from "../../shared/ui-review.js";
import { createUiReviewCapture as createCapture } from "./ui-review-probes.js";

export { measureState, type MeasuredState, type UiReviewCapture } from "./ui-review-probes.js";

/**
 * Server-side capture: the plugin capture (`ui-review-probes.ts`) with the evidence bundle validated
 * against the review_ui schema. Consumers use the plugin module and let the server validate.
 */
export function createUiReviewCapture(page: Page, screen: string, scope: string) {
  const capture = createCapture(page, screen, scope);
  return { ...capture, async evidence(): Promise<UiReviewEvidence> { return uiReviewEvidenceSchema.parse(await capture.evidence()); } };
}
