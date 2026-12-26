import type { Locator, Page } from "@playwright/test";
import { canonicalProbes, probeObservationId, type CanonicalProbeId } from "../../shared/canonical-probes.js";

/**
 * Bugspray-owned Playwright helpers for canonical probes, plus the evidence capture they record into.
 * The agent supplies only locators (and, where a probe needs one, an arrangement callback); the helper
 * performs the action, waits, measures and stamps each observation with the probe id and helper version
 * so review_ui can tell it from hand-rolled data.
 *
 * Runtime-import-free on purpose (Playwright types only). `pnpm build:plugin-probes` transpiles this file
 * and `apps/shared/canonical-probes.ts` into `plugins/bugspray/skills/review-ui-before-push/probes/bugspray-probes.mjs`, which consuming
 * repositories import with their own Playwright `Page`. The plugin self-check fails if that copy drifts.
 */
export type MeasuredState = "visible" | "focused" | "disabled" | "present";
export type ProbeObservation = {
  id: string;
  action: string;
  target: string;
  state: MeasuredState;
  before: boolean | null;
  after: boolean | null;
  probe?: { id: string; version: number; facts?: Facts };
};
export type CapturedEvidence = {
  screen: string;
  scope: string;
  viewport: { width: number; height: number };
  observations: ProbeObservation[];
  text: { id: string; text: string; instance?: string; location?: string }[];
  states?: { id: string; state: MeasuredState; value: boolean | null; instance?: string; location?: string }[];
  images?: { id: string; contentType: "image/png" | "image/jpeg" | "image/webp"; base64: string }[];
};
type Facts = Record<string, boolean | number | string>;
type Measurement = { id: string; target: string; locator: Locator; state: MeasuredState };
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

/** Collect observations, visible text and element screenshots for one review_ui evidence bundle. */
export function createUiReviewCapture(page: Page, screen: string, scope: string) {
  const observations: ProbeObservation[] = [];
  const text: CapturedEvidence["text"] = [];
  const states: NonNullable<CapturedEvidence["states"]> = [];
  const images: NonNullable<CapturedEvidence["images"]> = [];
  let viewport: CapturedEvidence["viewport"] | undefined;
  const captureViewport = async () => {
    viewport ??= page.viewportSize() ?? await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  };

  return {
    page,

    /** Agent-reported observation. Rules enforced by a canonical probe report these as unverified. */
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

    /** Used by the canonical probe helpers, which stamp what they record. */
    async record(observation: ProbeObservation) {
      await captureViewport();
      const existing = observations.findIndex(item => item.id === observation.id);
      if (existing >= 0) observations.splice(existing, 1);
      observations.push(observation);
    },

    /** Visible text of one element: hidden nodes and the options of a closed dropdown are left out. */
    async readText(id: string, locator: Locator) {
      await captureViewport();
      const visible = await readVisibleText(locator);
      if (visible) text.push({ id, text: visible });
    },

    /**
     * One example of copy, such as a field's label and helper or a status message, with the actions beside it.
     * `parts` maps text IDs to their elements; `actions` maps IDs to the controls a reader sees next to the copy,
     * recorded as their visible name plus whether each is visible and disabled. Judge rules grade each instance on
     * its own and report its `location` ("Delivery settings dialog › Retry limit") and exact wording. A part that is
     * not visible is left out, so review_ui reports it missing instead of judging an incomplete comparison.
     */
    async readCopy(instance: string, location: string, parts: Record<string, Locator>, actions: Record<string, Locator> = {}) {
      await captureViewport();
      for (const [id, locator] of Object.entries(parts)) {
        const visible = await readVisibleText(locator);
        if (visible) text.push({ id, text: visible, instance, location });
      }
      for (const [id, locator] of Object.entries(actions)) {
        const shown = await measureState(locator, "visible");
        const name = shown ? await readVisibleText(locator) ?? await locator.getAttribute("aria-label").catch(() => null) : null;
        if (name) text.push({ id, text: name, instance, location });
        states.push({ id, state: "visible", value: shown, instance, location });
        states.push({ id, state: "disabled", value: shown ? await measureState(locator, "disabled") : null, instance, location });
      }
    },

    /** Element screenshot for judge rules that request images. Keep the data synthetic or shareable. */
    async readImage(id: string, locator: Locator) {
      await captureViewport();
      if (!await locator.isVisible()) return;
      const png = await locator.screenshot({ type: "png", animations: "disabled" });
      if (png.byteLength > MAX_IMAGE_BYTES) throw new Error(`Image ${id} is larger than 2 MiB; capture a smaller element.`);
      images.push({ id, contentType: "image/png", base64: png.toString("base64") });
    },

    /** The bundle to pass as review_ui `evidence`. The server validates it. */
    async evidence(): Promise<CapturedEvidence> {
      await captureViewport();
      return { screen, scope, viewport: viewport!, observations: [...observations], text: [...text],
        ...(states.length ? { states: [...states] } : {}), ...(images.length ? { images: [...images] } : {}) };
    }
  };
}

export type UiReviewCapture = ReturnType<typeof createUiReviewCapture>;

/**
 * The text a reader can see in one element, whitespace collapsed, or undefined when the element is not visible.
 * Unlike innerText it leaves out a closed <select>'s other options, closed listboxes and menus, aria-hidden
 * subtrees and anything not rendered, so evidence never claims copy the reader cannot see.
 */
export async function readVisibleText(locator: Locator): Promise<string | undefined> {
  const count = await locator.count();
  // Fail loudly on an ambiguous locator, as Playwright does, rather than reporting the text as missing.
  if (count > 1) throw new Error(`${describe(locator)} matches ${count} elements; read one element per text ID.`);
  if (!count || !await locator.isVisible()) return undefined;
  // One loop and no inner functions: tsx names nested functions with a helper the page does not have.
  const visible = await locator.evaluate(root => {
    const parts: string[] = [];
    const stack: (Node | string)[] = [root];
    while (stack.length) {
      const node = stack.pop()!;
      if (typeof node === "string") { parts.push(node); continue; }
      if (node.nodeType === Node.TEXT_NODE) { parts.push(node.textContent ?? ""); continue; }
      if (!(node instanceof Element) || ["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT"].includes(node.tagName)) continue;
      const style = getComputedStyle(node);
      const rendered = typeof node.checkVisibility === "function" ? node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
        : style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
      if (node !== root && (!rendered || node.getAttribute("aria-hidden") === "true")) continue;
      if (node instanceof HTMLSelectElement) { parts.push(" ", node.selectedOptions[0]?.label ?? "", " "); continue; }
      if (node instanceof HTMLInputElement && ["button", "submit", "reset"].includes(node.type)) { parts.push(" ", node.value, " "); continue; }
      const gap = style.display === "inline" ? "" : " ";
      stack.push(gap, ...Array.from(node.childNodes).reverse(), gap);
    }
    return parts.join("").replace(/\s+/g, " ").trim();
  }, undefined, { timeout: 2000 });
  return visible || undefined;
}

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

type Targets = {
  "return-preserves-context": { launcher: Locator; detail: Locator; dismiss: Locator; signals: readonly Locator[]; scroller: Locator };
  "select-visible-labels": { controls: Locator };
  "row-roles-aligned": { values: Locator; edge?: "start" | "end" };
  "invalid-field-revealed": { submit: Locator; field: Locator; error: Locator };
  "dismissal-guards-draft": { field: Locator; close: Locator; confirmation: Locator; reset: () => Promise<void> };
  "focus-indicator-visible": { control: Locator; ring?: Locator };
  "pending-action-blocks-repeat": { control: Locator; name: string; request: string | RegExp };
  "actions-reachable-short-host": { host: Locator; controls: Locator };
  "remove-last-filter": { remove: Locator; noMatches: Locator; record: Locator; search: Locator };
  "row-opens-record": { cell: Locator; destination: Locator; keyboardTarget?: Locator; cellControl?: Locator; reset?: () => Promise<void> };
  "keyboard-opens-record": { keyboardTarget: Locator; destination: Locator };
  "destructive-opens-confirmation": { trigger: Locator; confirmation: Locator; targetRecord: Locator };
  "dialog-restores-focus": { launcher: Locator; dialog: Locator; dismiss: Locator | "Escape" };
  "dismiss-returns-focus": { launcher: Locator; dialog: Locator; dismiss: Locator | "Escape" };
  "redundant-dismissal-controls": {
    surface: Locator; close: Locator; actions: readonly Locator[]; effects: readonly Locator[]; reset: () => Promise<void>;
  };
  "failed-load-shows-error": { failRequest: string | RegExp; load: () => Promise<void>; errorState: Locator; emptyState: Locator };
  "tab-content-gap": { tabs: Locator; content: Locator };
  "uniform-card-edges": { cards: Locator };
  "no-horizontal-overflow": { workspace: Locator; width?: number };
  "drawer-header-scroll-fade": { header: Locator; scroller: Locator };
  "disabled-when-unavailable": { control: Locator; makeUnavailable: () => Promise<void> };
};
export type ProbeTargets = Targets;

const INTERACTIVE = "a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=switch],[role=checkbox],[role=menuitem],[tabindex]:not([tabindex='-1'])";

async function readEffectSignals(locators: readonly Locator[]) {
  const signals = await Promise.all(locators.map(async locator => {
    if (await locator.count() > 1) throw new Error("An effect locator must identify a single signal.");
    if (!await locator.isVisible()) return null;
    const value = await locator.evaluate(element => {
      if (element instanceof HTMLInputElement) {
        return element.type === "checkbox" || element.type === "radio" ? element.checked : element.value;
      }
      if (element instanceof HTMLSelectElement) return Array.from(element.selectedOptions, option => option.value);
      if (element instanceof HTMLTextAreaElement) return element.value;
      return element.getAttribute("aria-checked") ?? element.getAttribute("aria-pressed");
    }, undefined, { timeout: 2000 });
    return value ?? await readVisibleText(locator) ?? null;
  }));
  if (signals.every(signal => signal === null)) throw new Error("No effect signal was readable.");
  return JSON.stringify(signals);
}

export function createUiReviewProbes(capture: UiReviewCapture, settleMs = 1500) {
  const { page } = capture;
  const settle = () => new Promise(resolve => setTimeout(resolve, settleMs));

  /** Measure one or more canonical observations around a single action. */
  async function step(probe: CanonicalProbeId, action: string, perform: () => Promise<void>,
    measures: { observation: string; locator: Locator; facts?: Facts | (() => Facts); measure?: () => Promise<boolean | null> }[]) {
    const definition = canonicalProbes[probe];
    const states = measures.map(({ observation }) => {
      const expected = definition.expect.find(item => item.observation === observation);
      if (!expected) throw new Error(`Probe ${probe} has no ${observation} observation.`);
      return expected.state as MeasuredState;
    });
    const read = () => Promise.all(measures.map(({ locator, measure }, index) => measure ? measure() : measureState(locator, states[index])));
    const before = await read();
    const completed = await perform().then(() => true, () => false);
    if (completed) await settle();
    const after = completed ? await read() : [];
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
    return cell.evaluate((element, selector) => {
      const box = element.getBoundingClientRect();
      const candidates = [[0.5, 0.5], [0.9, 0.5], [0.1, 0.5], [0.5, 0.85], [0.95, 0.15], [0.05, 0.85]];
      for (const [fx, fy] of candidates) {
        const x = box.left + box.width * fx, y = box.top + box.height * fy;
        const hit = document.elementFromPoint(x, y);
        if (hit && element.contains(hit) && !hit.closest(selector)) return { x: x - box.left, y: y - box.top, interactive: false };
      }
      return { x: box.width / 2, y: box.height / 2, interactive: true };
    }, INTERACTIVE);
  }

  async function tabTo(target: Locator) {
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    for (let presses = 1; presses <= 40; presses++) {
      await page.keyboard.press("Tab");
      if (await measureState(target, "focused")) return presses;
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

  async function compareDismissals({ surface, close, actions, effects, reset }: Targets["redundant-dismissal-controls"]) {
    const owned = surface.locator(INTERACTIVE);
    const nested = surface.locator("dialog,[role=dialog],[role=alertdialog]").locator(INTERACTIVE);
    const dialogs = page.getByRole("dialog").or(page.getByRole("alertdialog"));
    const snapshot = async (signals: string | null) => ({
      url: page.url(), signals,
      dialogs: JSON.stringify(await Promise.all((await dialogs.all()).map(dialog => dialog.ariaSnapshot({ timeout: 2000 }))))
    });
    async function exercise(control: Locator, isClose: boolean) {
      try {
        await reset();
        if (await surface.count() !== 1 || !await surface.isVisible()
          || await control.count() !== 1 || await owned.and(control).count() !== 1 || await nested.and(control).count() > 0
          || !await control.isVisible() || !await control.isEnabled()
          || (!isClose && await control.and(close).count() > 0)) return null;
        const before = await snapshot(await readEffectSignals(effects));
        await control.click({ timeout: 5000 });
        await settle();
        if (await surface.isVisible()) return { before, after: null };
        return { before, after: await snapshot(await readEffectSignals(effects).catch(() => null)) };
      } catch {
        return null;
      }
    }

    const reference = await exercise(close, true);
    const pureDismissal = reference?.after && reference.before.signals === reference.after.signals;
    let matched: Locator | undefined;
    let incomplete = !pureDismissal;
    let comparedActions = 0;
    if (reference?.after && pureDismissal) {
      for (const control of actions) {
        const outcome = await exercise(control, false);
        if (!outcome || JSON.stringify(outcome.before) !== JSON.stringify(reference.before)) {
          incomplete = true;
          continue;
        }
        const after = outcome.after;
        if (after && after.url === reference.after.url && after.dialogs === reference.after.dialogs) {
          if (after.signals === null) {
            incomplete = true;
            continue;
          }
          if (after.signals === reference.after.signals) matched = control;
        }
        comparedActions++;
        if (matched) {
          break;
        }
      }
    }
    await capture.record({
      id: probeObservationId("redundant-dismissal-controls", "duplicate-dismissal"),
      action: "Compare the effects of this surface's action controls and its Close control",
      target: describe(matched ?? surface),
      state: "present",
      before: pureDismissal ? false : null,
      after: matched ? true : incomplete ? null : false,
      probe: { id: "redundant-dismissal-controls", version: canonicalProbes["redundant-dismissal-controls"].version, facts: { comparedActions } }
    });
  }

  const helpers: { [P in CanonicalProbeId]: (targets: Targets[P]) => Promise<void> } = {
    async "return-preserves-context"({ launcher, detail, dismiss, signals, scroller }) {
      const offset = () => scroller.evaluate(node => node.scrollTop, undefined, { timeout: 1000 }).catch(() => null);
      const read = async () => {
        if (!signals.length || !(await Promise.all(signals.map(signal => signal.isVisible()))).every(Boolean)) return null;
        const values = await readEffectSignals(signals).catch(() => null);
        return values && JSON.parse(values).every((v: unknown) => v != null && v !== "") ? values : null;
      };
      const initial = await read(), top = await offset();
      await step("return-preserves-context", "Open the selected record", () => launcher.click(),
        [{ observation: "detail-opened", locator: detail }]);
      let returning = false;
      await step("return-preserves-context", "Return to the retained workspace", async () => {
        if (!await detail.isVisible()) throw new Error("Detail did not open.");
        await dismiss.click();
        returning = true;
      }, [
        { observation: "detail-dismissed", locator: detail },
        { observation: "context-restored", locator: scroller, measure: async () => {
          if (!initial || !top) return null;
          if (!returning) return true;
          const current = await offset();
          return current !== null && Math.abs(current - top) <= 1 && await read() === initial;
        } }
      ]);
    },
    async "select-visible-labels"({ controls }) {
      let invalid: boolean | null = false;
      await step("select-visible-labels", "Check associated visible labels within one group", async () => {
        invalid = await controls.evaluateAll(elements => {
          if (!elements.length || elements.some(el => !el.matches("select,[role=combobox]") || !el.checkVisibility())) return null;
          const labels = elements.map(control => {
            const root = control.getRootNode() as Document | ShadowRoot;
            const refs = control.getAttribute("aria-labelledby")?.trim();
            const nodes = refs ? refs.split(/\s+/).map(id => root.getElementById(id))
              : control instanceof HTMLSelectElement || control instanceof HTMLInputElement || control instanceof HTMLButtonElement
                ? Array.from(control.labels ?? []) : [];
            return nodes.filter(node => node?.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
              .map(node => {
                const copy = node!.cloneNode(true) as HTMLElement;
                copy.querySelectorAll("select,option,input,button,[role=combobox],[hidden]").forEach(el => el.remove());
                return copy.textContent;
              }).join(" ").trim().replace(/\s+/g, " ").toLowerCase();
          });
          return labels.includes("") || new Set(labels).size !== labels.length;
        });
      }, [{ observation: "missing-or-duplicate-label", locator: controls, measure: async () => invalid }]);
    },
    async "row-roles-aligned"({ values, edge = "start" }) {
      let spread: number | null = null;
      let measured = false;
      let rows = 0;
      await step("row-roles-aligned", "Compare logical content edges after fonts settle", async () => {
        const positions = await values.evaluateAll(async (elements, edge) => {
          await document.fonts.ready;
          return elements.map(element => {
            const style = getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            if (!rect.width || !rect.height || style.visibility !== "visible") return null;
            return (style.direction === "rtl") === (edge === "start") ? rect.right : rect.left;
          });
        }, edge);
        measured = true;
        rows = positions.length;
        const visible = positions.filter((x): x is number => x !== null);
        if (rows >= 2 && rows === visible.length) spread = Math.max(...visible) - Math.min(...visible);
      }, [{ observation: "misaligned-edges", locator: values, measure: async () => !measured ? false : spread === null ? null : spread > 1,
        facts: () => ({ rows, edge, spread: spread ?? -1 }) }]);
    },
    "invalid-field-revealed": ({ submit, field, error }) =>
      step("invalid-field-revealed", "Submit the collapsed invalid field", () => submit.click(), [
        { observation: "invalid-field", locator: field }, { observation: "field-focus", locator: field },
        { observation: "field-error", locator: error }
      ]),
    async "dismissal-guards-draft"({ field, close, confirmation, reset }) {
      for (const path of ["escape", "close"]) {
        await reset();
        await step("dismissal-guards-draft", "Dismiss a dirty draft via " + path, async () => {
          if (!await field.isVisible() || !await measureState(field, "focused")) throw new Error("Focus the dirty field first.");
          if (path === "escape") await page.keyboard.press("Escape");
          else await close.click();
        }, [{ observation: "discard-confirmation-on-" + path, locator: confirmation }]);
      }
    },
    async "focus-indicator-visible"({ control, ring = control }) {
      const paint = () => ring.evaluate(element => {
        const style = getComputedStyle(element);
        const opaque = (color: string) => !/^(transparent|rgba\([^)]*, 0\))$/.test(color);
        const outline = parseFloat(style.outlineWidth) > 0 && !["none", "hidden"].includes(style.outlineStyle)
          && opaque(style.outlineColor) ? style.outline : "";
        const shadow = style.boxShadow !== "none" && !style.boxShadow.startsWith("rgba(0, 0, 0, 0)") ? style.boxShadow : "";
        return { outline, shadow };
      }, undefined, { timeout: 1000 }).catch(() => null);
      const initial = await paint();
      // Compare the entire viewport so an outer ring or a focus-within
      // ancestor isn't cropped. Never attach or persist the screenshots.
      const frame = () => page.screenshot({ caret: "hide", timeout: 2000 }).catch(() => null);
      const resting = await frame();
      let attempted = false;
      await step("focus-indicator-visible", "Tab to the control and compare focus paint", async () => {
        if (!initial || await measureState(control, "focused") || !await tabTo(control)) throw new Error("No keyboard transition");
        attempted = true;
      }, [{ observation: "focus-indicator", locator: ring, measure: async () => {
        if (!attempted) return false;
        const current = await paint();
        if (!current || !initial || !await ring.isVisible() || !await measureState(control, "focused")) return null;
        const focused = await frame();
        if (!resting || !focused) return null;
        if (resting.equals(focused)) return false;
        if (current.outline && current.outline !== initial.outline || current.shadow && current.shadow !== initial.shadow) return true;
        // A pseudo-element, border or other treatment needs separate visual evidence.
        return null;
      } }]);
    },
    async "pending-action-blocks-repeat"({ control, name, request }) {
      let requests = 0;
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const intercept = async (route: import("@playwright/test").Route) => {
        requests++;
        await held;
        await route.abort().catch(() => undefined);
      };
      const named = control.and(page.getByRole("button", { name, exact: true }));
      await page.route(request, intercept);
      try {
        await step("pending-action-blocks-repeat", "Hold the first commit and retry by pointer and keyboard", async () => {
          await control.click({ noWaitAfter: true });
          await settle();
          if (!requests) throw new Error("Commit request was not intercepted.");
          const box = await control.boundingBox();
          if (!box) throw new Error("Pending button disappeared.");
          await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
          if (!await control.evaluate(element => element.matches(":disabled"))) await control.press("Enter");
        }, [
          { observation: "duplicate-request", locator: control, measure: async () => requests > 1, facts: () => ({ requests }) },
          { observation: "action-name", locator: named, measure: async () => name.trim() ? named.isVisible() : null },
          { observation: "pending-disabled", locator: control }
        ]);
      } finally {
        release();
        await page.unroute(request, intercept);
      }
    },
    async "actions-reachable-short-host"({ host, controls }) {
      let blocked: boolean | null = false;
      await step("actions-reachable-short-host", "Tab to and hit-test the body and surface actions", async () => {
        const bounds = await host.boundingBox();
        const stops = await controls.all();
        if (!bounds || bounds.height > 193 || stops.length < 2) throw new Error("Short host and controls required.");
        for (const stop of stops) {
          if (!await stop.isVisible() || !await tabTo(stop)) { blocked = null; return; }
          const point = await stop.boundingBox();
          if (!point) throw new Error("Missing control.");
          const x = point.x + point.width / 2, y = point.y + point.height / 2;
          if (x < bounds.x || x > bounds.x + bounds.width || y < bounds.y || y > bounds.y + bounds.height ||
            !await stop.evaluate(element => {
              const rect = element.getBoundingClientRect();
              let node: Node | null = (element.getRootNode() as Document | ShadowRoot).elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
              while (node && node !== element) node = node instanceof ShadowRoot ? node.host : (node as Element).assignedSlot ?? node.parentNode;
              return node === element;
            })) { blocked = true; return; }
        }
      }, [{ observation: "unreachable-control", locator: controls, measure: async () => blocked }]);
    },
    async "remove-last-filter"({ remove, noMatches, record, search }) {
      const query = () => search.inputValue({ timeout: 1000 }).catch(() => null);
      const initial = await query();
      await step("remove-last-filter", "Remove the last condition without clearing search", () => remove.click(), [
        { observation: "matches-restored", locator: record },
        { observation: "no-matches", locator: noMatches },
        { observation: "query-preserved", locator: search, measure: async () => initial ? (await query()) === initial : null },
        { observation: "remove-filter", locator: remove }
      ]);
    },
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
    "redundant-dismissal-controls": compareDismissals,
    async "failed-load-shows-error"({ failRequest, load, errorState, emptyState }) {
      let aborted = 0;
      const abort = (route: { abort: () => Promise<void> }) => { aborted++; return route.abort(); };
      try {
        await step("failed-load-shows-error", "Load the region with its data request failing", async () => {
          await page.route(failRequest, abort);
          await load();
        }, [
          { observation: "error-state-with-retry", locator: errorState,
            facts: () => ({ requestsAborted: aborted }) },
          { observation: "empty-state", locator: emptyState }
        ]);
      } finally {
        await page.unroute(failRequest, abort);
      }
    },
    async "tab-content-gap"({ tabs, content }) {
      let crowded: boolean | null = false;
      await step("tab-content-gap", "Measure the divider to the first panel content against Acorn md", async () => {
        const bar = await tabs.boundingBox();
        const first = await content.boundingBox();
        if (!bar || !first || !await tabs.isVisible() || !await content.isVisible()) {
          crowded = null;
          return;
        }
        const minimum = await tabs.evaluate(el => {
          const ruler = document.createElement("span");
          ruler.style.cssText = "position:absolute;visibility:hidden;width:var(--acorn-space-md,0px)";
          el.appendChild(ruler);
          const width = ruler.getBoundingClientRect().width;
          ruler.remove();
          return width;
        });
        crowded = minimum > 0 ? first.y - bar.y - bar.height < minimum - 0.5 : null;
      }, [{ observation: "crowded", locator: content, measure: async () => crowded }]);
    },
    async "uniform-card-edges"({ cards }) {
      let accent: boolean | null = false;
      await step("uniform-card-edges", "Compare the visible leading edge with the rest of each frame", async () => {
        accent = await cards.evaluateAll(elements => {
          const measured = elements.filter(el => el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
            && el.getBoundingClientRect().width && el.getBoundingClientRect().height);
          if (!measured.length) return null;
          return measured.some(el => {
            const style = getComputedStyle(el);
            const painted = (side: string) => {
              const border = "border-" + side;
              const color = style.getPropertyValue(border + "-color");
              const width = style.getPropertyValue(border + "-width");
              if (!parseFloat(width) || color === "transparent" || /^rgba\(.*?, 0\)$/.test(color)) return "";
              return width + " " + color;
            };
            // Check physical left as well as logical start in RTL. A symmetric frame is fine.
            return ["left", ...(style.direction === "rtl" ? ["right"] : [])].some(side => {
              const edge = painted(side);
              return edge && edge !== painted(side === "left" ? "right" : "left")
                && edge !== painted("top") && edge !== painted("bottom");
            });
          });
        });
      }, [{ observation: "accent-edge", locator: cards, measure: async () => accent }]);
    },
    async "no-horizontal-overflow"({ workspace, width = 360 }) {
      const original = page.viewportSize();
      const overflows = () => workspace.evaluate(element => element.scrollWidth > element.clientWidth + 1, undefined, { timeout: 1000 }).catch(() => null);
      try {
        await step("no-horizontal-overflow", `Render the surface ${width}px wide`, async () => {
          await page.setViewportSize({ width, height: original?.height ?? 800 });
        }, [{ observation: "workspace-horizontal-scroll", locator: workspace, measure: overflows, facts: { width } }]);
      } finally {
        if (original) await page.setViewportSize(original);
      }
    },
    async "drawer-header-scroll-fade"({ header, scroller }) {
      const probeId = "drawer-header-scroll-fade";
      const definition = canonicalProbes[probeId];
      const unmeasured = async (reason: string) => {
        for (const { observation, state } of definition.expect) {
          await capture.record({
            id: probeObservationId(probeId, observation), action: "Measure the drawer header fade", target: describe(header),
            state, before: null, after: null, probe: { id: probeId, version: definition.version, facts: { reason } },
          });
        }
      };
      if (await page.evaluate(() => matchMedia("(forced-colors: active)").matches)) return unmeasured("Forced colors are active.");
      if (!await header.isVisible() || !await scroller.isVisible()) return unmeasured("The header or scroll viewport is hidden.");
      const initial = await scroller.evaluate(element => ({
        top: element.scrollTop,
        max: element.scrollHeight - element.clientHeight,
      }), undefined, { timeout: 1000 });
      if (initial.max <= 0) return unmeasured("The drawer body has no vertical overflow.");

      const fade = header.locator("[data-acorn-header-fade]");
      const scrollTo = (top: number) => scroller.evaluate((element, offset) => {
        element.scrollTo({ top: offset, behavior: "instant" });
      }, top, { timeout: 1000 });
      let atTop = true;
      const measure = async () => {
        const viewport = await scroller.evaluate(element => {
          const box = element.getBoundingClientRect();
          const left = box.left + element.clientLeft;
          return { scrollTop: element.scrollTop, left, right: left + element.clientWidth, top: box.top + element.clientTop };
        }, undefined, { timeout: 1000 }).catch(() => null);
        if (!viewport || (atTop ? viewport.scrollTop !== 0 : viewport.scrollTop <= 0) || !await header.isVisible()) return null;
        const edge = await header.evaluate(element => element.getBoundingClientRect().bottom, undefined, { timeout: 1000 });
        return fade.evaluateAll((segments, { edge, viewport }) => segments.some(segment => {
          const box = segment.getBoundingClientRect();
          if (Math.abs(box.top - edge) > 1 || box.top > viewport.top + 1 || box.bottom <= viewport.top
            || Math.min(box.right, viewport.right) <= Math.max(box.left, viewport.left)
            || !segment.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
          let visibleTop = Math.max(box.top, viewport.top);
          let visibleBottom = box.bottom;
          for (let ancestor: Element | null = segment; ancestor;) {
            const root = ancestor.getRootNode();
            ancestor = ancestor.assignedSlot ?? ancestor.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
            if (!ancestor || getComputedStyle(ancestor).overflowY === "visible") continue;
            const clipTop = ancestor.getBoundingClientRect().top + ancestor.clientTop;
            visibleTop = Math.max(visibleTop, clipTop);
            visibleBottom = Math.min(visibleBottom, clipTop + ancestor.clientHeight);
            if (visibleBottom <= visibleTop) return false;
          }
          const prefix = "linear-gradient(";
          const image = getComputedStyle(segment).backgroundImage;
          if (!image.startsWith(prefix)) return false;
          const stops = image.slice(prefix.length, -1).matchAll(/(?:^|,)\s*([a-z][\w-]*\([^()]*\)|#[0-9a-f]+|[a-z]+)(?=\s|,|$)/gi);
          const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
          if (!context) return false;
          let firstAlpha: number | undefined;
          let lastAlpha: number | undefined;
          for (const [, color] of stops) {
            if (!CSS.supports("color", color)) continue;
            context.clearRect(0, 0, 1, 1);
            context.fillStyle = color;
            context.fillRect(0, 0, 1, 1);
            lastAlpha = context.getImageData(0, 0, 1, 1).data[3];
            firstAlpha ??= lastAlpha;
          }
          return firstAlpha !== undefined && firstAlpha > 0 && lastAlpha === 0;
        }), { edge, viewport });
      };

      try {
        if (initial.top !== 0) {
          await scrollTo(0);
          await settle();
        }
        await step(probeId, "Scroll the drawer body below its header", async () => {
          await scrollTo(Math.ceil(initial.max / 2));
          atTop = false;
        }, [{ observation: "fade-after-scroll", locator: header, measure }]);
        await step(probeId, "Return the drawer body to the top", async () => {
          await scrollTo(0);
          atTop = true;
        }, [{ observation: "fade-after-return-to-top", locator: header, measure }]);
      } finally {
        if (await scroller.isVisible()) await scrollTo(initial.top);
      }
    },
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
