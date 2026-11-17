import type { Locator, Page } from "@playwright/test";
import { uiReviewEvidenceSchema, type UiReviewEvidence } from "../../shared/ui-review.js";

type Measurement = {
  id: string;
  target: string;
  locator: Locator;
  state: "visible" | "focused";
};

/** Add actual Playwright observations to an evidence bundle in the developer workspace. */
export function createUiReviewCapture(page: Page, screen: string, scope: string) {
  const observations: UiReviewEvidence["observations"] = [];
  const text: UiReviewEvidence["text"] = [];
  let viewport: UiReviewEvidence["viewport"] | undefined;
  const captureViewport = async () => {
    viewport ??= page.viewportSize() ?? await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  };

  return {
    async observe(action: string, perform: () => Promise<void>, measurements: Measurement[], settleMs = 1500) {
      await captureViewport();
      const baselines = await Promise.all(measurements.map(readState));
      const completed = await perform().then(() => true, () => false);
      // Capture the settled state, including delayed navigation or focus handoff.
      if (completed) await new Promise(resolve => setTimeout(resolve, settleMs));
      const outcomes = completed ? await Promise.all(measurements.map(readState)) : [];
      for (const [index, { id, target, state }] of measurements.entries()) {
        observations.push({ id, action, target, state, before: baselines[index], after: outcomes[index] ?? null });
      }
    },

    async readText(id: string, locator: Locator) {
      await captureViewport();
      if (!await locator.isVisible()) return;
      const visible = (await locator.innerText()).trim();
      if (visible) text.push({ id, text: visible });
    },

    async evidence() {
      await captureViewport();
      return uiReviewEvidenceSchema.parse({ screen, scope, viewport, observations, text });
    }
  };
}

async function readState({ locator, state }: Measurement): Promise<boolean | null> {
  try {
    if (state === "visible") return await locator.isVisible();
    if (await locator.count() !== 1) return null;
    return await locator.evaluate(element => element.matches(":focus"), undefined, { timeout: 1000 });
  } catch {
    return null;
  }
}
