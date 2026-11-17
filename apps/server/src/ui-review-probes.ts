import type { Locator } from "@playwright/test";
import { canonicalProbes, probeObservationId, type CanonicalProbeId } from "../../shared/design-rules.js";
import { measureState, type MeasuredState, type UiReviewCapture } from "./ui-review-browser.js";

/**
 * Bugspray-owned Playwright helpers for canonical probes. The agent supplies only locators (and, where a
 * probe needs one, an arrangement callback); the helper performs the action, waits, measures and stamps
 * each observation with the probe id and helper version so review_ui can tell it from hand-rolled data.
 */
type Facts = Record<string, boolean | number | string>;
type Targets = {
  "row-opens-record": { cell: Locator; destination: Locator; keyboardTarget?: Locator; cellControl?: Locator; reset?: () => Promise<void> };
  "keyboard-opens-record": { keyboardTarget: Locator; destination: Locator };
  "destructive-opens-confirmation": { trigger: Locator; confirmation: Locator; targetRecord: Locator };
  "dialog-restores-focus": { launcher: Locator; dialog: Locator; dismiss: Locator | "Escape" };
  "dismiss-returns-focus": { launcher: Locator; dialog: Locator; dismiss: Locator | "Escape" };
  "disabled-when-unavailable": { control: Locator; makeUnavailable: () => Promise<void> };
};

const INTERACTIVE = "a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=switch],[role=checkbox],[role=menuitem],[tabindex]:not([tabindex='-1'])";

export function createUiReviewProbes(capture: UiReviewCapture, settleMs = 1500) {
  const { page } = capture;
  const settle = () => new Promise(resolve => setTimeout(resolve, settleMs));

  /** Measure one or more canonical observations around a single action. */
  async function step(probe: CanonicalProbeId, action: string, perform: () => Promise<void>,
    measures: { observation: string; locator: Locator; facts?: Facts | (() => Facts) }[]) {
    const definition = canonicalProbes[probe];
    const states = measures.map(({ observation }) => {
      const expected = definition.expect.find(item => item.observation === observation);
      if (!expected) throw new Error(`Probe ${probe} has no ${observation} observation.`);
      return expected.state as MeasuredState;
    });
    const before = await Promise.all(measures.map(({ locator }, index) => measureState(locator, states[index])));
    const completed = await perform().then(() => true, () => false);
    if (completed) await settle();
    const after = completed ? await Promise.all(measures.map(({ locator }, index) => measureState(locator, states[index]))) : [];
    for (const [index, { observation, locator, facts: rawFacts }] of measures.entries()) {
      // Facts can depend on what happened during the action, so resolve them afterwards.
      const facts = typeof rawFacts === "function" ? rawFacts() : rawFacts;
      await capture.record({
        id: probeObservationId(probe, observation), action, target: describe(locator), state: states[index],
        before: before[index], after: after[index] ?? null,
        probe: { id: probe, version: definition.version, ...(facts ? { facts } : {}) }
      });
    }
  }

  async function clickNoninteractive(cell: Locator) {
    // Find a point in the cell whose hit target is not inside a link or control.
    const point = await cell.evaluate((element, selector) => {
      const box = element.getBoundingClientRect();
      const candidates = [[0.5, 0.5], [0.9, 0.5], [0.1, 0.5], [0.5, 0.85], [0.95, 0.15], [0.05, 0.85]];
      for (const [fx, fy] of candidates) {
        const x = box.left + box.width * fx, y = box.top + box.height * fy;
        const hit = document.elementFromPoint(x, y);
        if (hit && element.contains(hit) && !hit.closest(selector)) return { x: x - box.left, y: y - box.top, interactive: false };
      }
      return { x: box.width / 2, y: box.height / 2, interactive: true };
    }, INTERACTIVE);
    return point;
  }

  async function tabTo(target: Locator) {
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    for (let presses = 1; presses <= 40; presses++) {
      await page.keyboard.press("Tab");
      if (await target.evaluate(element => element === document.activeElement).catch(() => false)) return presses;
    }
    return 0;
  }

  async function keyboardOpens(probe: "row-opens-record" | "keyboard-opens-record", keyboardTarget: Locator, destination: Locator) {
    let presses = 0;
    await step(probe, "Tab to the record's opening control and press Enter", async () => {
      presses = await tabTo(keyboardTarget);
      if (!presses) throw new Error("The keyboard target was not reached with Tab.");
      await page.keyboard.press("Enter");
    }, [{ observation: "record-detail-via-keyboard", locator: destination, facts: () => ({ reachedByTab: presses > 0, tabPresses: presses }) }]);
  }

  async function dismissal(probe: "dialog-restores-focus" | "dismiss-returns-focus", { launcher, dialog, dismiss }: Targets["dialog-restores-focus"]) {
    await launcher.focus();
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "visible", timeout: 5000 }).catch(() => undefined);
    const measures = [
      ...(probe === "dialog-restores-focus" ? [{ observation: "dialog", locator: dialog }] : []),
      { observation: "launcher", locator: launcher, facts: { dismissedWith: dismiss === "Escape" ? "Escape" : "control" } }
    ];
    await step(probe, dismiss === "Escape" ? "Press Escape in the open surface" : "Activate the surface's close control",
      () => dismiss === "Escape" ? page.keyboard.press("Escape") : dismiss.click(), measures);
  }

  const helpers: { [P in CanonicalProbeId]: (targets: Targets[P]) => Promise<void> } = {
    async "row-opens-record"({ cell, destination, keyboardTarget, cellControl, reset }) {
      const point = await clickNoninteractive(cell);
      await step("row-opens-record", "Click a noninteractive cell in the row", () => cell.click({ position: { x: point.x, y: point.y } }),
        [{ observation: "record-detail", locator: destination, facts: { clickedInteractive: point.interactive } }]);
      if (keyboardTarget) {
        await reset?.();
        await keyboardOpens("row-opens-record", keyboardTarget, destination);
      }
      if (cellControl) {
        await reset?.();
        await step("row-opens-record", "Activate an independent control inside a cell", () => cellControl.click(),
          [{ observation: "record-detail-from-cell-control", locator: destination }]);
      }
    },
    "keyboard-opens-record": ({ keyboardTarget, destination }) => keyboardOpens("keyboard-opens-record", keyboardTarget, destination),
    "destructive-opens-confirmation": ({ trigger, confirmation, targetRecord }) =>
      step("destructive-opens-confirmation", "Activate the destructive action", () => trigger.click(), [
        { observation: "confirm-dialog", locator: confirmation },
        { observation: "target-record", locator: targetRecord }
      ]),
    "dialog-restores-focus": targets => dismissal("dialog-restores-focus", targets),
    "dismiss-returns-focus": targets => dismissal("dismiss-returns-focus", targets),
    "disabled-when-unavailable": ({ control, makeUnavailable }) =>
      step("disabled-when-unavailable", "Put the app in the unavailable state", makeUnavailable,
        [{ observation: "control-disabled", locator: control }])
  };

  return {
    run<P extends CanonicalProbeId>(probe: P, targets: Targets[P]) {
      return helpers[probe](targets);
    }
  };
}

function describe(locator: Locator) {
  return locator.toString().slice(0, 200) || "locator";
}
