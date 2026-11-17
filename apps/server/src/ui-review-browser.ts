import type { Locator, Page } from "@playwright/test";
import { uiReviewEvidenceSchema, type UiReviewEvidence, type UiReviewObservation } from "../../shared/ui-review.js";

export type MeasuredState = UiReviewObservation["state"];
type Measurement = {
  id: string;
  target: string;
  locator: Locator;
  state: MeasuredState;
};
type ImageEvidence = NonNullable<UiReviewEvidence["images"]>[number];
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

/** Add actual Playwright observations to an evidence bundle in the developer workspace. */
export function createUiReviewCapture(page: Page, screen: string, scope: string) {
  const observations: UiReviewEvidence["observations"] = [];
  const text: UiReviewEvidence["text"] = [];
  const images: ImageEvidence[] = [];
  let viewport: UiReviewEvidence["viewport"] | undefined;
  const captureViewport = async () => {
    viewport ??= page.viewportSize() ?? await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  };

  return {
    page,

    async observe(action: string, perform: () => Promise<void>, measurements: Measurement[], settleMs = 1500) {
      await captureViewport();
      const baselines = await Promise.all(measurements.map(({ locator, state }) => measureState(locator, state)));
      const completed = await perform().then(() => true, () => false);
      // Capture the settled state, including delayed navigation or focus handoff.
      if (completed) await new Promise(resolve => setTimeout(resolve, settleMs));
      const outcomes = completed ? await Promise.all(measurements.map(({ locator, state }) => measureState(locator, state))) : [];
      for (const [index, { id, target, state }] of measurements.entries()) {
        observations.push({ id, action, target, state, before: baselines[index], after: outcomes[index] ?? null });
      }
    },

    /** Used by the canonical probe helpers (`ui-review-probes.ts`), which stamp what they record. */
    async record(observation: UiReviewObservation) {
      await captureViewport();
      const existing = observations.findIndex(item => item.id === observation.id);
      if (existing >= 0) observations.splice(existing, 1);
      observations.push(observation);
    },

    async readText(id: string, locator: Locator) {
      await captureViewport();
      if (!await locator.isVisible()) return;
      const visible = (await locator.innerText()).trim();
      if (visible) text.push({ id, text: visible });
    },

    /** Element screenshot for judge rules that request images. Keep the data synthetic or shareable. */
    async readImage(id: string, locator: Locator) {
      await captureViewport();
      if (!await locator.isVisible()) return;
      const png = await locator.screenshot({ type: "png", animations: "disabled" });
      if (png.byteLength > MAX_IMAGE_BYTES) throw new Error(`Image ${id} is larger than 2 MiB; capture a smaller element.`);
      images.push({ id, contentType: "image/png", base64: png.toString("base64") });
    },

    async evidence() {
      await captureViewport();
      return uiReviewEvidenceSchema.parse({ screen, scope, viewport, observations, text, ...(images.length ? { images } : {}) });
    }
  };
}

export type UiReviewCapture = ReturnType<typeof createUiReviewCapture>;

export async function measureState(locator: Locator, state: MeasuredState): Promise<boolean | null> {
  try {
    if (state === "visible") return await locator.isVisible();
    if (state === "present") return await locator.count() > 0;
    if (await locator.count() !== 1) return null;
    if (state === "disabled") {
      return await locator.evaluate(element => (element as HTMLButtonElement).disabled === true
        || element.matches(":disabled") || element.getAttribute("aria-disabled") === "true", undefined, { timeout: 1000 });
    }
    return await locator.evaluate(element => element.matches(":focus"), undefined, { timeout: 1000 });
  } catch {
    return null;
  }
}
