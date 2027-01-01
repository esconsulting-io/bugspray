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

    /** Capture the object independently from the button. Both must belong to the same open surface. */
    async readPrimaryAction(surface: Locator, heading: Locator, button: Locator) {
      if (await surface.count() !== 1 || !await surface.isVisible()) throw new Error("Choose one visible creation surface.");
      const title = await readVisibleText(surface.getByRole("heading").and(heading));
      const action = surface.getByRole("button").and(button);
      const label = await readVisibleText(action);
      if (!title || !label) throw new Error("Choose a visible heading and primary button inside this surface.");
      if (await action.and(surface.getByRole("button", { name: label, exact: true })).count() !== 1) {
        throw new Error("The visible action and accessible name differ. Send both for wording review.");
      }
      return { heading: title, label, accessibleName: label };
    },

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

    /** Supply one table or grid. Keep every visible column label in the same example as the surrounding copy. */
    async readTableCopy(instance: string, location: string, table: Locator,
      parts: Record<string, Locator> = {}, actions: Record<string, Locator> = {}) {
      if ("column-header" in parts || "column-header" in actions) {
        throw new Error("readTableCopy collects column-header automatically. Omit it from parts and actions.");
      }
      if (await table.count() !== 1 || !await table.isVisible()) {
        throw new Error("readTableCopy needs one visible table or grid.");
      }
      const headers = await table.getByRole("columnheader").all();
      const labels = (await Promise.all(headers.map(readVisibleText))).filter(Boolean);
      const value = labels.join(" | ");
      if (!value) throw new Error("No visible column headers found. Check the table locator and loaded state.");
      if (value.length > 1000) throw new Error("Column headers exceed 1000 characters. Review smaller groups separately.");
      await this.readCopy(instance, location, parts, actions);
      text.push({ id: "column-header", text: value, instance, location });
    },

    /** Judge images apply to the whole bundle. Capture each chart in a separate bundle. */
    async readChart(instance: string, location: string, panel: Locator) {
      if (images.some(item => item.id === "chart-and-heading") || text.some(item => item.id === "chart-context")) {
        throw new Error("Use a separate capture for each chart. Images are shared across examples.");
      }
      const context = await readVisibleText(panel);
      if (!context) throw new Error("Select a visible panel containing both the chart and its heading.");
      if (context.length > 1000) throw new Error("Chart context exceeds 1000 characters. Select a smaller chart panel.");
      await this.readImage("chart-and-heading", panel);
      if (!images.some(item => item.id === "chart-and-heading")) throw new Error("The chart disappeared before capture.");
      text.push({ id: "chart-context", text: context, instance, location });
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

type VisibleReading = Extract<TargetReading, { status: "visible" }>;
type PropertyKeyPath = "status" | Exclude<keyof VisibleReading, "style" | "scroll" | "box">
  | `style.${keyof VisibleReading["style"]}` | `scroll.${keyof VisibleReading["scroll"]}` | `box.${keyof VisibleReading["box"]}`;
type ReadingRef = { frame: string; target: string } & (
  { property: PropertyKeyPath } |
  { relativeTo: string; geometry: keyof NonNullable<ReturnType<typeof reviewGeometry>> }
);
export type ReviewAssertion = {
  id: string;
  read: ReadingRef;
  compare: "equals" | "differs" | "at-least" | "at-most";
  expected: string | number | boolean | ReadingRef;
  /** Optional multiplier for numeric expectations such as a minimum gap ratio. */
  factor?: number;
};

/** Evaluate individual observations locally. Unknown data never counts as an observed difference. */
export function compareReviewSeries(series: Awaited<ReturnType<typeof collectReviewSeries>>, assertions: readonly ReviewAssertion[]) {
  const read = (ref: ReadingRef) => {
    const targets = series.readings.find(item => item.id === ref.frame)?.targets;
    if (!targets || !Object.hasOwn(targets, ref.target)) return undefined;
    const value = targets[ref.target];
    if ("relativeTo" in ref) {
      if (!Object.hasOwn(targets, ref.relativeTo)) return undefined;
      return reviewGeometry(targets[ref.relativeTo], value)?.[ref.geometry];
    }
    if (ref.property === "status") return value.status === "missing" ? undefined : value.status;
    if (value.status !== "visible") return undefined;
    const [key, property] = ref.property.split(".");
    if (!Object.hasOwn(value, key)) return undefined;
    if (key === "style" || key === "scroll" || key === "box") {
      const group = value[key];
      return Object.hasOwn(group, property) ? group[property as keyof typeof group] as string | number : undefined;
    }
    return value[key as Exclude<keyof VisibleReading, "box" | "style" | "scroll">];
  };
  if (!assertions.length || assertions.some(item => !item.id.trim()) || new Set(assertions.map(item => item.id)).size !== assertions.length) {
    throw new Error("Provide a unique ID for each comparison.");
  }
  return assertions.map(item => {
    const actual = read(item.read);
    let expected = typeof item.expected === "object" ? read(item.expected) : item.expected;
    if (item.factor !== undefined) {
      if (!Number.isFinite(item.factor) || item.factor <= 0) throw new Error("Use a positive comparison factor.");
      expected = typeof expected === "number" ? expected * item.factor : undefined;
    }
    let matches: boolean | null = null;
    if (actual != null && expected != null && typeof actual === typeof expected) {
      if (item.compare === "equals") matches = actual === expected;
      if (item.compare === "differs") matches = actual !== expected;
      if (typeof actual === "number" && typeof expected === "number") {
        if (item.compare === "at-least") matches = actual >= expected;
        if (item.compare === "at-most") matches = actual <= expected;
      }
    }
    return { id: item.id, actual, expected, matches };
  });
}

export type ReviewTarget = {
  locator: Locator;
  /** Check the computed role/name without copying an accessibility subtree. */
  accessible?: { role: Parameters<Page["getByRole"]>[0]; name: string };
  /** Collect only explicitly requested visible copy. */
  copy?: boolean;
  /** Optional known owner, such as the expected footer or active panel. */
  owner?: Locator;
};
export type ReviewFrame = {
  id: string;
  label: string;
  viewport?: { width: number; height: number };
  arrange?: () => Promise<void>;
  ready: Locator;
  targets: Record<string, ReviewTarget>;
  /** Capture the visible viewport only when the fixture is approved to share. */
  screenshot?: boolean;
};

async function inspectReviewTarget(page: Page, target: ReviewTarget) {
  const { locator, accessible, owner } = target;
  if (locator.page() !== page || owner && owner.page() !== page) throw new Error("Review targets must use the capture page.");
  const count = await locator.count();
  if (count > 1) throw new Error("Ambiguous review target. Scope each locator to a single subject.");
  if (!count || !await locator.isVisible()) return { status: count ? "hidden" as const : "missing" as const };
  const box = await locator.boundingBox();
  if (!box) throw new Error("Review target disappeared during measurement.");
  const details = await locator.evaluate(node => {
    const css = getComputedStyle(node);
    const rect = node.getBoundingClientRect();
    const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
    const root = node.getRootNode() as ShadowRoot | Document;
    const hit = root.elementFromPoint(x, y);
    return {
      tag: node.localName, slot: node.getAttribute("slot"),
      focused: node.matches(":focus"), disabled: node.matches(":disabled,[aria-disabled=true]"),
      expanded: node.getAttribute("aria-expanded"), current: node.getAttribute("aria-current"),
      selected: node.getAttribute("aria-selected"), sort: node.getAttribute("aria-sort"),
      scroll: { left: node.scrollLeft, top: node.scrollTop, width: node.scrollWidth, height: node.scrollHeight,
        clientWidth: node.clientWidth, clientHeight: node.clientHeight },
      centerHit: !!hit && node.contains(hit),
      style: { display: css.display, position: css.position, direction: css.direction, flexDirection: css.flexDirection,
        gap: css.gap, padding: css.padding, fontSize: css.fontSize, lineHeight: css.lineHeight, fontWeight: css.fontWeight,
        color: css.color, background: css.backgroundColor, whiteSpace: css.whiteSpace, overflowX: css.overflowX,
        overflowY: css.overflowY, textOverflow: css.textOverflow, borderWidth: css.borderWidth,
        stroke: css.stroke, strokeDasharray: css.strokeDasharray, opacity: css.opacity }
    };
  });
  if (accessible && !accessible.name.trim()) throw new Error("Supply the expected nonblank accessible name.");
  const nameMatches = accessible ? await locator.and(page.getByRole(accessible.role, { name: accessible.name, exact: true })).count() === 1 : undefined;
  const owned = owner ? await owner.count() === 1 && await owner.locator("*").and(locator).count() === 1 : undefined;
  const copy = target.copy ? await readVisibleText(locator) : undefined;
  if (copy && copy.length > 1000) throw new Error("Select a smaller visible label for review.");
  return { status: "visible" as const, box, ...details, nameMatches, owned, copy };
}

type TargetReading = Awaited<ReturnType<typeof inspectReviewTarget>>;
type ReviewScreenshot = { id: string; label: string; viewport: { width: number; height: number }; contentType: "image/png"; base64: string };

/** Local evidence for one rule or checklist point. Measurements do not stamp an automatic verdict. */
export async function collectReviewSeries(page: Page, reference: string, revision: string, frames: readonly ReviewFrame[]) {
  if (!reference.trim() || !revision.trim() || !frames.length) throw new Error("A reference, revision and at least one frame are required.");
  if (new Set(frames.map(f => f.id)).size !== frames.length || frames.some(f =>
    !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(f.id) || !f.label.trim() || f.label.length > 120 || !Object.keys(f.targets).length)) {
    throw new Error("Use unique evidence IDs, short labels and scoped targets for every frame.");
  }
  if (frames.filter(frame => frame.screenshot).length > 4) throw new Error("Capture at most four screenshots per blueprint check.");
  const original = page.viewportSize();
  if (!original && frames.some(f => f.viewport)) throw new Error("Resizing needs a Playwright viewport.");
  const readings: { id: string; label: string; viewport: { width: number; height: number }; targets: Record<string, TargetReading> }[] = [];
  const screenshots: ReviewScreenshot[] = [];
  try {
    for (const frame of frames) {
      if (frame.ready.page() !== page) throw new Error("Readiness must be checked on the capture page.");
      const size = frame.viewport ?? original;
      if (size && (page.viewportSize()?.width !== size.width || page.viewportSize()?.height !== size.height)) await page.setViewportSize(size);
      await frame.arrange?.();
      await frame.ready.waitFor({ state: "visible", timeout: 5000 });
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      const viewport = page.viewportSize() ?? await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      if (size && (viewport.width !== size.width || viewport.height !== size.height)) throw new Error("Arrangement changed the requested viewport.");
      const targets: Record<string, TargetReading> = Object.create(null);
      for (const [key, target] of Object.entries(frame.targets)) targets[key] = await inspectReviewTarget(page, target);
      if (frame.screenshot) {
        const png = await page.screenshot({ type: "png", animations: "disabled" });
        if (png.byteLength > MAX_IMAGE_BYTES) throw new Error("Screenshot exceeds 2 MiB. Use a smaller viewport.");
        screenshots.push({ id: frame.id, label: frame.label, viewport, contentType: "image/png", base64: png.toString("base64") });
      }
      if (!await frame.ready.isVisible()) throw new Error("The requested state changed during capture.");
      readings.push({ id: frame.id, label: frame.label, viewport, targets });
    }
  } finally {
    if (original && (page.viewportSize()?.width !== original.width || page.viewportSize()?.height !== original.height)) {
      await page.setViewportSize(original);
    }
  }
  return { reference, revision, readings, screenshots };
}

/** Signed gaps in CSS pixels. Negative values indicate overlap on that axis. */
export function reviewGeometry(a: TargetReading, b: TargetReading) {
  if (a.status !== "visible" || b.status !== "visible") return null;
  const left = a.box, right = b.box;
  const dx = right.x - left.x, dy = right.y - left.y;
  return {
    horizontalGap: dx - left.width, verticalGap: dy - left.height,
    topDelta: dy, bottomDelta: dy + right.height - left.height,
    leftDelta: dx, rightDelta: dx + right.width - left.width,
    heightDelta: right.height - left.height, widthDelta: right.width - left.width,
    overlap: Math.min(left.x + left.width, right.x + right.width) > Math.max(left.x, right.x)
      && Math.min(left.y + left.height, right.y + right.height) > Math.max(left.y, right.y)
  };
}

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

type TranscriptMessage = {
  title: string; date?: string; description?: string;
  attachments?: readonly { name: string; mimeType?: string; expanded?: boolean }[];
  reactions?: readonly { name: string; emoji?: string; count?: number }[];
  replyCount?: number;
  replies?: readonly TranscriptMessage[];
};
type Destination = { url: string; heading: Locator };
type Section = { link: Locator; heading: Locator };
type Guard = { dialog: Locator; keep: Locator };
type RequestPattern = string | RegExp;
type PreviewOperation = {
  request: RequestPattern; progress: Locator; error: Locator; retry: Locator; name: string;
  empty: Locator; response: unknown;
};
type Targets = {
  "list-controls-together": { collection: Locator; list: Locator } &
    Record<"search" | "filters" | "add", { supported: boolean; control: Locator }>;
  "secondary-settings": { toggle: Locator; settings: Locator; primary: readonly Locator[]; position: Locator };
  "submission-recovery": {
    submit: Locator; write: RequestPattern; region: Locator; notice: Locator; check: Locator; read: RequestPattern;
    response: unknown; result: Locator; signals: readonly Locator[];
  };
  "pointer-opens-record": { cell: Locator; destination: Locator };
  "cancel-deletion": { trigger: Locator; record: Locator; dialog: Locator; cancel: Locator };
  "dismissal-focus-paths": {
    reset: (path: "fallback" | "outside") => Promise<void>; surface: Locator; heading: Locator; outside: Locator;
  };
  "validation-order": { submit: Locator; field: Locator; error: Locator };
  "regional-overflow": { workspace: Locator; allowed: readonly Locator[]; wrap: readonly Locator[]; width: number };
  "independent-cell-effect": { control: Locator; effect: Locator; destinations: Locator };
  "draft-exit-decisions": {
    reset: () => Promise<void>; field: Locator; draft: string; exits: readonly (Locator | "Escape")[];
    guard: Guard & { discard: Locator }; reopen: Locator;
  };
  "scoped-read-retry": {
    load: () => Promise<void>; request: RequestPattern; region: Locator; errors: Locator; retry: Locator; empty: Locator;
    response: unknown; retained: readonly Locator[]; navigation: readonly Locator[]; unrelated: readonly RequestPattern[];
  };
  "restored-result-set": { search: Locator; remove: Locator; records: Locator; attribute: string; expected: readonly string[] };
  "confirmation-decline": {
    trigger: Locator; dialog: Locator; decline: Locator; signals: readonly Locator[];
    reversible: { remove: Locator; row: Locator; confirmation: Locator };
  };
  "dialog-controls": {
    reset: () => Promise<void>; dialog: Locator; header: Locator; close: Locator; name: string; icon: Locator;
  } & ({ footer: Locator; commit: Locator } | { footer: null; commit: null });
  "panel-commit-result": {
    dialog: Locator; commit: Locator; panel: Locator; row: Locator; panelState: Locator; rowState: Locator;
    search: Locator; scroller: Locator;
  };
  "confirmation-content": {
    trigger: Locator; dialog: Locator; heading: Locator; consequence: Locator; footer: Locator; confirm: string; safe: string;
  };
  "facts-match-object": { switchObject: Locator; previous: Locator; loading: Locator; error: Locator; request: RequestPattern };
  "preview-recovery": {
    reset: () => Promise<void>; open: Locator; pane: Locator; run: Locator; load: PreviewOperation; execute: PreviewOperation;
  };
  "preview-isolation": {
    reset: () => Promise<void>; open: Locator; pane: Locator; close: Locator; run: Locator; resource: readonly Locator[];
    switchObject: Locator; second: Locator; late: Locator; request: RequestPattern; response: unknown;
    controls: Locator; shared: null | { command: Locator; name: string; request: RequestPattern; confirmation: null | { dialog: Locator; cancel: Locator } };
  };
  "section-link-and-history": { first: Section & Destination; second: Section & Destination; object: Locator; parent: Section & Destination };
  "retain-drafts-when-switching": { field: Locator; draft: string; object: Locator; away: Section; back: Section; guard?: Guard };
  "guard-departure-with-unsaved-work": {
    reset: () => Promise<void>; field: Locator; draft: string; parent: Destination & { link: Locator }; history: Destination;
    guard: Guard & { discard: Locator }; save: { button: Locator; request: RequestPattern; response: unknown } | null;
    reopen: Locator;
  };
  "restore-directory-context": { launcher: Locator; object: Locator; back: Locator; signals: readonly Locator[]; scroller: Locator };
  "preview-returns-context": { launcher: Locator; pane: Locator; entry: Locator; close: Locator; selection: Locator; draft: Locator };
  "preview-stale-output": { input: Locator; changed: string; run: Locator; previous: Locator; next: Locator; region: Locator; notice: Locator };
  "preserve-work": { toggle: Locator; settings: Locator; advancing?: boolean; signals: { object: Locator; position: Locator; preferences: Locator; running: Locator } };
  "companion-context": { open: Locator; primary: Locator; companion: Locator; back: Locator; object: Locator; signals: readonly Locator[] };
  "return-preserves-context": { launcher: Locator; detail: Locator; dismiss: Locator; signals: readonly Locator[]; scroller: Locator };
  "select-visible-labels": { controls: Locator };
  "row-roles-aligned": { values: Locator; edge?: "start" | "end" };
  "invalid-field-revealed": { submit: Locator; field: Locator; error: Locator };
  "dismissal-guards-draft": { field: Locator; close: Locator; confirmation: Locator; reset: () => Promise<void> };
  "focus-indicator-visible": { control: Locator; ring?: Locator };
  "pending-action-blocks-repeat": { control: Locator; name: string; request: string | RegExp };
  "actions-reachable-short-host": { host: Locator; controls: Locator; height?: number };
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
  "card-title-layout": { title: Locator; content: Locator };
  "structured-loading": { artifact: Locator; shape: "meetings" | "list" | "document" };
  "visualization-loading": { artifact: Locator; shape: "chart" | "map" | "sparkline" | "kpi" };
  "tabular-loading": { artifact: Locator; shape: "table" };
  "audio-loading": { artifact: Locator; shape: "audio" | "audio-player" };
  "balanced-block-spacing": { container: Locator; block: Locator; next: Locator };
  "query-table": { artifact: Locator; columns: number };
  "report-navigation": { report: Locator; headings: readonly string[]; citations: number; sources: number };
  "artifact-recovery": { artifact: Locator; retryable: boolean; recovered?: Locator; retained?: Locator };
  "artifact-action": { artifact: Locator; control: Locator; run: () => Promise<void> };
  "artifact-refresh": { artifact: Locator; content: Locator; refresh: () => Promise<void> };
  "visual-generation": { artifact: Locator };
  "artifact-divider": { chat: Locator; artifact: Locator };
  "artifact-transcript": { artifact: Locator; messages: readonly TranscriptMessage[] };
  "email-thread": { thread: Locator };
  "saved-file": { artifact: Locator; state: "ready" | "empty" | "loading" | "error" | "unavailable" };
  "artifact-controls": { artifact: Locator; expand: Locator } & ({ placement: "inline"; download: Locator } | { placement: "sidebar" | "expanded" });
  "artifact-expansion": { opener: Locator; surface: Locator; split?: Locator; navigation?: { trigger: Locator; destination: Locator } };
  "timeline-events": { timeline: Locator; events: readonly { title: string; status: string | null; icon: string }[] };
  "artifact-empty-state": { label?: string; result: Locator; framed: boolean };
  "inline-sparkline": { trend: Locator };
  "citation-reader": { reader: Locator };
  "inline-citation": { citations: Locator; fileTypes?: (string | null)[] };
  "no-sparkles": { surface: Locator };
  "uniform-card-edges": { cards: Locator };
  "no-horizontal-overflow": { workspace: Locator; width?: number };
  "named-facts": { facts: Locator; name: string };
  "keyboard-section-navigation": { link: Locator; heading: Locator; content: Locator };
  "settings-action-gap": { field: Locator; action: Locator };
  "drawer-header-scroll-fade": { header: Locator; scroller: Locator };
  "disabled-when-unavailable": { control: Locator; makeUnavailable: () => Promise<void> };
};
type PairedId = Exclude<CanonicalProbeId, keyof Targets>;
export type ProbeTargets = Targets & {
  [K in PairedId]: {
    primary: Targets[typeof canonicalProbes[K]["primary"]];
    reset: () => Promise<void>;
    supplement: Targets[typeof canonicalProbes[K]["supplement"]];
  }
};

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

  // Disabled ghost buttons can acquire a visible frame despite sharing the same variant.
  const framedIcon = (buttons: Locator) => buttons.evaluateAll(nodes => {
    if (matchMedia("(forced-colors: active)").matches) return false;
    return nodes.some(node => {
      if (!node.checkVisibility()) return false;
      const css = getComputedStyle(node);
      const clear = (color: string) => color === "transparent" || color === "rgba(0, 0, 0, 0)";
      return ["top", "right", "bottom", "left"].some(side =>
        parseFloat(css.getPropertyValue("border-" + side + "-width")) > 0 &&
        !clear(css.getPropertyValue("border-" + side + "-color"))) ||
        (node.matches(":disabled,[aria-disabled=true]") && !clear(css.backgroundColor));
    });
  });

  async function clickNoninteractive(cell: Locator, allowRow = false) {
    // Find a point in the cell whose hit target is not inside a link or control.
    return cell.evaluate((element, { selector, allowRow }) => {
      const box = element.getBoundingClientRect();
      const candidates = [[0.5, 0.5], [0.9, 0.5], [0.1, 0.5], [0.5, 0.85], [0.95, 0.15], [0.05, 0.85]];
      for (const [fx, fy] of candidates) {
        const x = box.left + box.width * fx, y = box.top + box.height * fy;
        const hit = document.elementFromPoint(x, y);
        if (!hit || !element.contains(hit)) continue;
        const control = hit.closest(selector);
        if (!control || (allowRow && control.matches("tr,[role=row]") && control !== element)) {
          return { x: x - box.left, y: y - box.top, interactive: false };
        }
      }
      return { x: box.width / 2, y: box.height / 2, interactive: true };
    }, { selector: INTERACTIVE, allowRow });
  }

  function inspectSkeleton(id: "structured-loading" | "visualization-loading" | "tabular-loading" | "audio-loading", { artifact, shape }: Targets[typeof id]) {
    let mismatch: boolean | null = false;
    return step(id, "Inspect the initial artifact placeholder", async () => {
      mismatch = await artifact.evaluate((root, expected) => {
        const visible = (el: Element) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === "visible";
        if (!visible(root)) return null;
        const all = (selector: string) => Array.from(root.querySelectorAll(selector)).filter(visible);
        const statuses = all('[role="status"]');
        const loader = statuses[0];
        if (statuses.length !== 1 || !loader || loader.getAttribute("data-acorn-artifact-loading") !== expected ||
          !loader.getAttribute("aria-label")?.trim() || loader.textContent?.trim() ||
          all("acorn-loading-indicator,acorn-empty-state,[data-acorn-media-loading],[role=progressbar]").length) return true;
        const cards = loader.querySelectorAll("acorn-card").length;
        if (expected === "meetings" ? cards < 2 : cards !== (expected === "list" ? 1 : 0)) return true;
        const bars = all("acorn-skeleton");
        const box = root.getBoundingClientRect();
        const plot = bars.at(-1)?.getBoundingClientRect();
        if (!plot) return true;
        if (expected === "chart" || expected === "map" || expected === "sparkline") {
          if (plot.width < loader.clientWidth * 0.9 || plot.height < (expected === "sparkline" ? 32 : 160)) return true;
        }
        if (expected === "audio" || expected === "audio-player") {
          if (bars.length !== (expected === "audio" ? 2 : 1) || plot.width < loader.clientWidth * 0.9 ||
              plot.height < 40 || plot.height > 72 || all('audio[controls], [role=slider], [aria-label="Download MP3"]').length) return true;
        }
        if (expected === "table") {
          const grid = bars[0]!;
          const columns = Number(grid.getAttribute("columns"));
          const rows = Number(grid.getAttribute("rows"));
          if (bars.length !== 1 || !(columns >= 2 && rows >= 3) || plot.width < loader.clientWidth * 0.9 ||
              plot.width / columns < 56 || plot.height < rows * 12 ||
              all("table, [role=grid], [role=table]").length) return true;
        }
        if (expected === "kpi" && (bars.length < 2 || plot.height <= bars[0]!.clientHeight || loader.clientHeight > 160)) return true;
        return bars.some(bar => {
          const rect = bar.getBoundingClientRect();
          return !loader.contains(bar) || bar.getAttribute("aria-hidden") !== "true" ||
            !rect.width || !rect.height || rect.left < Math.max(0,box.left)-1 ||
            rect.right > Math.min(document.documentElement.clientWidth,box.right)+1;
        });
      }, shape, { timeout: 1000 }).catch(() => null);
    }, [{ observation: "incorrect-skeleton", locator: artifact, measure: async () => mismatch }]);
  }

  /** Run with the original viewport size, which is restored afterwards. */
  async function withViewport(run: (original: { width: number; height: number } | null) => Promise<void>) {
    const original = page.viewportSize();
    try {
      await run(original);
    } finally {
      if (original) await page.setViewportSize(original);
    }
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

  // A compound journey starts with no completed assertions. An interrupted step
  // leaves the remaining observations unknown, including on a repeated run.
  async function journey<P extends CanonicalProbeId>(id: P, target: Locator,
    run: (record: (key: typeof canonicalProbes[P]["expect"][number]["observation"], result: boolean | null) => void) => Promise<void>) {
    const definition = canonicalProbes[id];
    const results = new Map<string, boolean | null>();
    let interrupted = false;
    try {
      await run((key, result) => results.set(key, result));
    } catch {
      // Locator errors can contain private page content. Do not include it in evidence.
      interrupted = true;
    }
    for (const { observation, state } of definition.expect) {
      const after = results.get(observation) ?? null;
      await capture.record({
        id: probeObservationId(id, observation), target: describe(target), state,
        action: `Verify ${id} / ${observation}`, before: after === null ? null : false, after,
        probe: { id, version: definition.version, facts: { interrupted } }
      });
    }
  }

  const inside = (parent: Locator, child: Locator) => parent.locator("*").and(child).isVisible();
  const at = async (destination: Destination) => page.url() === destination.url && await destination.heading.isVisible();
  async function snapshot(signals: readonly Locator[]) {
    if (!signals.length || !(await Promise.all(signals.map(signal => signal.isVisible()))).every(Boolean)) return null;
    const values = await Promise.all(signals.map(signal => signal.evaluate(el => {
      if (el instanceof HTMLInputElement && ["checkbox", "radio"].includes(el.type)) return el.checked;
      if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) return el.value;
      return el.getAttribute("aria-valuenow") ?? el.getAttribute("aria-pressed") ?? el.getAttribute("aria-checked")
        ?? el.getAttribute("aria-sort") ?? (el as HTMLElement).innerText?.trim();
    })));
    return values.every(value => value !== "" && value != null) ? JSON.stringify(values) : null;
  }

  async function edit(field: Locator, draft: string) {
    if (!draft || !await field.isVisible() || await field.inputValue() === draft) return false;
    await field.fill(draft);
    await settle();
    return await field.inputValue() === draft;
  }
  // Hold the first response until the UI has been observed. Never send
  // intercepted requests to the backing service or include payloads in evidence.
  async function delayed(pattern: RequestPattern, reply: { json: unknown } | "fail",
    run: (trial: { requests: string[]; release: () => void }) => Promise<void>, retry?: { json: unknown }) {
    const requests: string[] = [];
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const handler = async (route: import("@playwright/test").Route) => {
      const request = route.request();
      requests.push(JSON.stringify([request.method(), request.url(), request.postData()]));
      const response = requests.length > 1 && retry ? retry : reply;
      await held;
      // Closing a pane may have already cancelled its request.
      try {
        if (response === "fail") await route.fulfill({ status: 503, json: {} });
        else await route.fulfill(response);
      } catch (error) {
        if (!request.failure()) throw error;
      }
    };
    await page.route(pattern, handler);
    try {
      await run({ requests, release });
    } finally {
      release();
      await page.unroute(pattern, handler);
    }
  }
  const helpers: { [P in keyof Targets]: (targets: Targets[P]) => Promise<void> } = {
    "list-controls-together": ({ collection, list, search, filters, add }) => journey("list-controls-together", list, async record => {
      if (!await collection.isVisible() || !await inside(collection, list)) return;
      const bounds = await list.boundingBox();
      if (!bounds) return;
      const controls: (typeof bounds)[] = [];
      let unknown = false;
      for (const item of [search, filters, add]) {
        if (typeof item?.supported !== "boolean" || !item.control) { unknown = true; continue; }
        const scoped = collection.locator("*").and(item.control).filter({ visible: true });
        const count = await scoped.count();
        if (item.supported && !count) { record("supported-controls", false); return; }
        if (!item.supported || count !== 1) { unknown ||= count !== 0; continue; }
        const box = await scoped.boundingBox();
        if (!box) return;
        if (controls.some(other => other.x === box.x && other.y === box.y)) { unknown = true; continue; }
        controls.push(box);
      }
      if (unknown || !controls.length) return;
      record("supported-controls", true);
      record("above-list", controls.every(box => box.y + box.height <= bounds.y + 1 &&
        box.x < bounds.x + bounds.width && box.x + box.width > bounds.x));
      // Allow a wrapped toolbar. A gap larger than a control row separates groups.
      controls.sort((a, b) => a.y - b.y);
      let bottom = controls[0].y;
      const row = Math.max(...controls.map(box => box.height));
      for (const box of controls) {
        if (box.y - bottom > row) { record("grouped", false); return; }
        bottom = Math.max(bottom, box.y + box.height);
      }
      record("grouped", bounds.y - bottom <= row + 1);
    }),
    "secondary-settings": ({ toggle, settings, primary, position }) => journey("secondary-settings", toggle, async record => {
      if (!primary.length || !await toggle.isVisible()) return;
      const available = async () => (await Promise.all([toggle, position, ...primary].map(item => item.isVisible()))).every(Boolean);
      record("initial", !await settings.isVisible() && await available());
      if (await settings.isVisible()) return;
      for (const expanded of [true, false]) {
        await toggle.click();
        await settle();
        record(expanded ? "expanded" : "collapsed", await settings.isVisible() === expanded && await available());
      }
    }),
    "pointer-opens-record": ({ cell, destination }) => journey("pointer-opens-record", cell, async record => {
      if (!await cell.isVisible() || await destination.isVisible()) return;
      await cell.scrollIntoViewIfNeeded();
      const hit = await clickNoninteractive(cell, true);
      if (hit.interactive) return;
      await cell.click({ position: { x: hit.x, y: hit.y } });
      await settle();
      record("opened", await destination.isVisible());
    }),
    "cancel-deletion": ({ trigger, record: item, dialog, cancel }) => journey("cancel-deletion", trigger, async record => {
      const initial = await snapshot([item]);
      if (!initial || await dialog.isVisible()) return;
      await trigger.click();
      await settle();
      record("pending", await inside(dialog, cancel) && await snapshot([item]) === initial);
      if (!await inside(dialog, cancel)) return;
      await cancel.click();
      await settle();
      record("retained", !await dialog.isVisible() && await snapshot([item]) === initial);
    }),
    "submission-recovery": ({ submit, write, region, notice, check, read, response, result, signals }) =>
      journey("submission-recovery", submit, async record => {
        const initial = await snapshot(signals);
        if (!initial || await notice.isVisible() || await result.isVisible() || await check.isVisible()) return;
        await delayed(write, "fail", async writes => {
          writes.release();
          await submit.click();
          await settle();
          if (!writes.requests.length || !/^(POST|PUT|PATCH)$/.test(JSON.parse(writes.requests[0])[0])) return;
          record("explained", await inside(region, notice) && await inside(region, check) && await snapshot(signals) === initial);
          if (!await inside(region, check) || await result.isVisible()) return;
          await delayed(read, { json: response }, async reads => {
            reads.release();
            await check.click();
            await settle();
            record("verified", reads.requests.length === 1 && JSON.parse(reads.requests[0])[0] === "GET"
              && await inside(region, result) && await snapshot(signals) === initial);
            record("no-repeat", writes.requests.length === 1);
          });
        });
      }),
    "scoped-read-retry": ({ load, request, region, errors, retry, empty, response, retained, navigation, unrelated }) =>
      journey("scoped-read-retry", region, async record => {
        const stable = async () => {
          for (const target of retained) if (!await target.isVisible()) return false;
          for (const target of navigation) {
            if (!await target.isVisible() || !await target.isEnabled()) return false;
            await target.click({ trial: true, timeout: 800 });
          }
          return true;
        };
        await delayed(request, "fail", async ({ requests, release }) => {
          release();
          await load();
          await settle();
          if (!requests.length) return;
          record("failed", await errors.count() === 1 && await inside(region, errors) && !await empty.isVisible());
          record("scoped", await inside(region, retry) && await stable());
          if (requests.length !== 1 || !await retry.isVisible()) return;
          let other = 0;
          const intercept = async (route: import("@playwright/test").Route) => { other++; await route.abort(); };
          try {
            for (const pattern of unrelated) await page.route(pattern, intercept);
            await retry.click();
            await settle();
            const attempts = requests.slice();
            record("retried", other === 0 && attempts.length === 2 && attempts[0] === attempts[1]);
            record("empty", await inside(region, empty) && !await errors.first().isVisible() && !await retry.isVisible() && await stable());
          } finally {
            for (const pattern of unrelated) await page.unroute(pattern, intercept);
          }
        }, { json: response });
      }),
    "restored-result-set": ({ search, remove, records, attribute, expected }) =>
      journey("restored-result-set", remove, async record => {
        const query = await search.inputValue();
        if (!query || !expected.length || expected.includes("") || new Set(expected).size !== expected.length
          || await records.count() || !await remove.isVisible()) return;
        await remove.click();
        await settle();
        record("query", !await remove.isVisible() && await search.inputValue() === query);
        const actual = await records.evaluateAll((nodes, key) =>
          nodes.filter(n => n.checkVisibility({ visibilityProperty: true })).map(n => n.getAttribute(key)), attribute);
        record("results", actual.some(id => !id) ? null :
          actual.length === expected.length && expected.every(id => actual.includes(id)));
      }),
    "confirmation-decline": ({ trigger, dialog, decline, signals, reversible }) =>
      journey("confirmation-decline", trigger, async record => {
        const original = await snapshot(signals);
        if (!original || await dialog.isVisible()) return;
        await trigger.click();
        await settle();
        if (!await inside(dialog, decline)) {
          record("declined", false);
          return;
        }
        await decline.click();
        await settle();
        record("declined", !await dialog.isVisible() && await snapshot(signals) === original);
        if (!await reversible.row.isVisible() || await reversible.confirmation.isVisible()) return;
        await reversible.remove.click();
        await settle();
        record("reversible", !await reversible.confirmation.isVisible() && !await reversible.row.isVisible());
      }),
    "dialog-controls": ({ reset, dialog, header, close, name, icon, footer, commit }) =>
      journey("dialog-controls", dialog, async record => {
        await reset();
        if (!await dialog.isVisible() || !name.trim()) return;
        const named = page.getByRole("button", { name, exact: true });
        record("header", await inside(dialog, header) && await inside(header, close) && await close.and(named).isVisible()
          && await inside(close, icon) && !(await close.innerText()).trim());
        record("footer", !footer ? !await dialog.locator("footer").isVisible() :
          await inside(dialog, footer) && await inside(footer, commit));
        await page.keyboard.press("Escape");
        await settle();
        record("escape", !await dialog.isVisible());
        await reset();
        if (!await dialog.isVisible()) return;
        await close.click();
        await settle();
        record("closed", !await dialog.isVisible());
      }),
    "panel-commit-result": ({ dialog, commit, panel, row, panelState, rowState, search, scroller }) =>
      journey("panel-commit-result", dialog, async record => {
        const query = await search.inputValue();
        const top = () => scroller.evaluate(node => node.scrollTop);
        const before = await top();
        if (!query || before <= 0 || !await inside(dialog, commit) || !await panel.isVisible() || !await row.isVisible()
          || await panelState.isVisible() || await rowState.isVisible()) return;
        await commit.click();
        await settle();
        record("closed", !await dialog.isVisible());
        record("updated", await inside(panel, panelState) && await inside(row, rowState));
        record("context", await panel.isVisible() && await row.isVisible() && await search.inputValue() === query
          && Math.abs(await top() - before) <= 1);
      }),
    "confirmation-content": ({ trigger, dialog, heading, consequence, footer, confirm, safe }) =>
      journey("confirmation-content", trigger, async record => {
        if (await dialog.isVisible() || !confirm.trim() || !safe.trim() || confirm === safe) return;
        await trigger.click();
        await settle();
        const fields = dialog.locator("input:not([type=hidden]), textarea, select, [contenteditable=true], [role=textbox]");
        record("decision", await inside(dialog, heading) && await inside(dialog, consequence)
          && !await fields.evaluateAll(nodes => nodes.some(node => node.checkVisibility())));
        const choice = (name: string) => footer.getByRole("button", { name, exact: true }).isVisible();
        record("choices", await inside(dialog, footer) && await choice(confirm) && await choice(safe));
      }),
    "dismissal-focus-paths": ({ reset, surface, heading, outside }) =>
      journey("dismissal-focus-paths", surface, async record => {
        for (const path of ["fallback", "outside"] as const) {
          await reset(path);
          const target = path === "fallback" ? heading : outside;
          if (!await surface.isVisible() || !await target.isVisible() || await inside(surface, target)) return;
          if (path === "outside") await outside.focus();
          if (!await inside(path === "outside" ? page.locator("body") : surface, page.locator(":focus"))
            || path === "outside" && !await measureState(outside, "focused")) return;
          await page.keyboard.press("Escape");
          await settle();
          record(path, !await surface.isVisible() && await measureState(target, "focused"));
        }
      }),
    "validation-order": ({ submit, field, error }) => journey("validation-order", field, async record => {
      if (await field.isVisible() || await error.isVisible() || await field.count() !== 1 || await error.count() !== 1) return;
      // Observe synchronously at focus time. A snapshot after submitting misses late corrections.
      const message = await error.elementHandle();
      if (!message) return;
      const observed = await field.evaluateHandle((control, correction) => {
        const visible = (node: Element) => node.isConnected && node.checkVisibility({ opacityProperty: true, visibilityProperty: true })
          && node.getClientRects().length > 0;
        let first: boolean | null = null;
        const inspect = () => {
          first = visible(control) && visible(correction) && !!(correction as HTMLElement).innerText?.trim();
        };
        control.addEventListener("focus", inspect, { once: true, capture: true });
        return { read: () => first, stop: () => control.removeEventListener("focus", inspect, true) };
      }, message);
      try {
        await submit.click();
        await settle();
        record("revealed", await field.isVisible() && await error.isVisible() && await measureState(field, "focused"));
        record("before-focus", await observed.evaluate(state => state.read()));
      } finally {
        await observed.evaluate(state => state.stop()).catch(() => undefined);
        await observed.dispose();
        await message.dispose();
      }
    }),
    "regional-overflow": ({ workspace, allowed, wrap, width }) => journey("regional-overflow", workspace, async record => {
      if (!page.viewportSize() || !Number.isInteger(width) || width <= 0) return;
      await withViewport(async original => {
        await page.setViewportSize({ width, height: original!.height });
        await settle();
        if (!await workspace.isVisible()) return;
        for (const owner of allowed) if (!await inside(workspace, owner)) return;
        const owners = await Promise.all(allowed.map(owner => owner.elementHandle()));
        try {
          if (owners.includes(null)) return;
          record("contained", await workspace.evaluate((root, permitted) => {
            const inspect = (node: Element): boolean => {
              if (node.scrollWidth > node.clientWidth + 1 && node.clientWidth > 0
                && (node === root || getComputedStyle(node).overflowX !== "visible")
                && !(permitted.includes(node as HTMLElement) && ["auto", "scroll"].includes(getComputedStyle(node).overflowX))) return false;
              return Array.from(node.children).every(inspect) && (!node.shadowRoot || Array.from(node.shadowRoot.children).every(inspect));
            };
            return inspect(root);
          }, owners));
        } finally {
          await Promise.all(owners.map(owner => owner?.dispose()));
        }
        for (const value of wrap) {
          if (!await inside(workspace, value)) return;
          const wrapped = await value.evaluate(node => {
            const range = document.createRange();
            range.selectNodeContents(node);
            const lines = new Set(Array.from(range.getClientRects()).filter(r => r.width > 0).map(r => Math.round(r.top)));
            return lines.size > 1 && node.scrollWidth <= node.clientWidth + 1 && node.scrollHeight <= node.clientHeight + 1;
          });
          if (!wrapped) {
            record("wrapped", false);
            return;
          }
        }
        record("wrapped", true);
      });
    }),
    "independent-cell-effect": ({ control, effect, destinations }) => journey("independent-cell-effect", control, async record => {
      const open = () => destinations.evaluateAll(nodes => nodes.some(node => node.checkVisibility({ visibilityProperty: true })));
      if (!await control.isVisible() || await effect.isVisible() || await open()) return;
      const origin = page.url();
      await control.click();
      await settle();
      record("effect", await effect.isVisible());
      record("stationary", page.url() === origin && !await open());
    }),
    "draft-exit-decisions": ({ reset, field, draft, exits, guard, reopen }) =>
      journey("draft-exit-decisions", field, async record => {
        if (!exits.length) return;
        for (const exit of exits) {
          for (const keep of [true, false]) {
            await reset();
            const initial = await field.inputValue();
            const url = page.url();
            if (await guard.dialog.isVisible() || !await edit(field, draft)) return;
            if (exit === "Escape") await page.keyboard.press("Escape");
            else await exit.click();
            await settle();
            if (!await inside(guard.dialog, guard.keep) || !await inside(guard.dialog, guard.discard)) {
              record("protected", false);
              return;
            }
            await (keep ? guard.keep : guard.discard).click();
            await settle();
            if (!keep) {
              if (await field.isVisible() || !await reopen.isVisible()) {
                record("discarded", false);
                return;
              }
              await reopen.click();
              await settle();
            }
            if (await guard.dialog.isVisible() || page.url() !== url || !await field.isVisible()
              || await field.inputValue() !== (keep ? draft : initial)) {
              record(keep ? "kept" : "discarded", false);
              return;
            }
          }
        }
        record("protected", true);
        record("kept", true);
        record("discarded", true);
      }),
    "facts-match-object": ({ switchObject, previous, loading, error, request }) =>
      journey("facts-match-object", switchObject, async record => {
        if (!await previous.isVisible() || await loading.isVisible() || await error.isVisible()) return;
        await delayed(request, "fail", async ({ requests, release }) => {
          await switchObject.click();
          await settle();
          if (!requests.length || !await loading.isVisible()) return;
          record("pending", !await previous.isVisible());
          release();
          await settle();
          if (await error.isVisible()) record("failed", !await previous.isVisible() && !await loading.isVisible());
        });
      }),
    "preview-recovery": ({ reset, open, pane, run, load, execute }) =>
      journey("preview-recovery", open, async record => {
        for (const phase of ["load", "run"] as const) {
          await reset();
          if (await pane.isVisible()) return;
          const op = phase === "load" ? load : execute;
          if (!op.name.trim()) return;
          if (phase === "run") {
            await open.click();
            await settle();
            if (!await inside(pane, run)) return;
          }
          if (await op.error.isVisible() || await op.progress.isVisible()) return;
          await delayed(op.request, "fail", async ({ requests, release }) => {
            await (phase === "load" ? open : run).click();
            await settle();
            if (!requests.length) return;
            record(`${phase}-progress`, await inside(pane, op.progress) && !await op.error.isVisible());
            release();
            await settle();
            const scoped = await inside(pane, op.error) && await inside(pane, op.retry)
              && await op.retry.and(page.getByRole("button", { name: op.name, exact: true })).isVisible()
              && !await op.empty.isVisible() && !await op.progress.isVisible();
            record(`${phase}-error`, scoped);
            if (!scoped || requests.length !== 1) return;
            await op.retry.click();
            await settle();
            const attempts = requests.slice();
            record(`${phase}-retry`, attempts.length === 2 && attempts[0] === attempts[1] && await inside(pane, op.empty)
              && !await op.error.isVisible() && !await op.retry.isVisible() && !await op.progress.isVisible());
          }, { json: op.response });
        }
      }),
    "preview-isolation": ({ reset, open, pane, close, run, resource, switchObject, second, late, request, response, controls, shared }) =>
      journey("preview-isolation", open, async record => {
        for (const trial of ["unchanged", "positive", "after-switch", "after-close", "shared-action"] as const) {
          await reset();
          const initial = await snapshot(resource);
          if (!initial || await pane.isVisible() || await second.isVisible() || await late.isVisible()) return;
          await open.click();
          await settle();
          if (!await inside(pane, close) || !await inside(pane, run)) return;
          if (trial === "unchanged") {
            await close.click();
            await settle();
            record(trial, !await pane.isVisible() && initial === await snapshot(resource));
          } else if (trial === "shared-action") {
            if (!shared) {
              record(trial, await controls.count() === 0 ? true : null);
              return;
            }
            if (!shared.name.trim() || await controls.count() !== 1 || !await controls.and(shared.command).isVisible()) return;
            if (!await inside(pane, shared.command)
              || !await shared.command.and(page.getByRole("button", { name: shared.name, exact: true })).isVisible()) {
              record(trial, false);
              return;
            }
            await delayed(shared.request, "fail", async ({ requests }) => {
              await shared.command.click();
              await settle();
              if (!shared.confirmation) {
                record(trial, requests.length === 1);
                return;
              }
              const { dialog, cancel } = shared.confirmation;
              if (!await inside(dialog, cancel) || requests.length) {
                record(trial, false);
                return;
              }
              await cancel.click();
              await settle();
              record(trial, !await dialog.isVisible() && requests.length === 0);
            });
          } else {
            let observed = false;
            await delayed(request, { json: response }, async ({ requests, release }) => {
              await run.click();
              await settle();
              if (requests.length !== 1 || await late.isVisible()) return;
              if (trial !== "positive") {
                await (trial === "after-switch" ? switchObject : close).click();
                await settle();
              }
              release();
              await settle();
              if (trial === "positive") observed = await inside(pane, late);
              else {
                observed = true;
                if (trial === "after-switch") {
                  if (!await second.isVisible()) {
                    record(trial, false);
                    return;
                  }
                } else if (await pane.isVisible() || initial !== await snapshot(resource)) {
                  record(trial, false);
                  return;
                }
                if (!await pane.isVisible()) {
                  await open.click();
                  await settle();
                }
                record(trial, await pane.isVisible() && !await late.isVisible());
              }
            });
            if (!observed) return;
          }
        }
      }),
    "guard-departure-with-unsaved-work": ({ reset, field, draft, parent, history, guard, save, reopen }) =>
      journey("guard-departure-with-unsaved-work", field, async record => {
        for (const exit of ["parent", "history"] as const) {
          const destination = exit === "parent" ? parent : history;
          for (const choice of ["keep", "discard", "save"] as const) {
            const key = `${exit}-${choice}` as const;
            await reset();
            const origin = page.url();
            if (origin === destination.url || await guard.dialog.isVisible()) return;
            const original = await field.inputValue();
            if (!await edit(field, draft)) return;
            if (exit === "parent") await parent.link.click();
            else await page.goBack();
            await settle();
            if (!await guard.dialog.isVisible() || await at(destination) || !await inside(guard.dialog, guard.keep)
              || !await inside(guard.dialog, guard.discard)) {
              record(key, false);
              return;
            }
            if (choice === "keep") {
              await guard.keep.click();
              await settle();
              record(key, page.url() === origin && !await guard.dialog.isVisible() && await field.isVisible()
                && await field.inputValue() === draft);
              continue;
            }
            if (choice === "save") {
              if (!save) {
                // A two-choice guard with no third command has no save branch.
                const buttons = guard.dialog.getByRole("button");
                record(key, await buttons.count() === 2 && await buttons.and(guard.keep).count() === 1
                  && await buttons.and(guard.discard).count() === 1 && !await guard.dialog.getByRole("link").count() ? true : null);
                await guard.keep.click();
                await settle();
                continue;
              }
              if (!await inside(guard.dialog, save.button)) {
                record(key, false);
                return;
              }
              let writes = 0;
              let release!: () => void;
              const held = new Promise<void>(resolve => { release = resolve; });
              const intercept = async (route: import("@playwright/test").Route) => {
                if (!["POST", "PATCH", "PUT"].includes(route.request().method())) return route.fallback();
                writes++;
                await held;
                await route.fulfill({ json: save.response });
              };
              await page.route(save.request, intercept);
              try {
                await save.button.click();
                await settle();
                if (writes !== 1 || page.url() !== origin || await at(destination)) {
                  record(key, false);
                  return;
                }
                release();
                await settle();
                if (writes !== 1) {
                  record(key, false);
                  return;
                }
              } finally {
                release();
                await page.unroute(save.request, intercept);
              }
            } else {
              await guard.discard.click();
              await settle();
            }
            if (!await at(destination) || await guard.dialog.isVisible()) {
              record(key, false);
              return;
            }
            await reopen.click();
            await settle();
            record(key, page.url() === origin && await field.isVisible() && await field.inputValue() === (choice === "save" ? draft : original));
          }
        }
      }),
    "section-link-and-history": ({ first, second, object, parent }) => journey("section-link-and-history", first.link, async record => {
      const matches = async (destination: Section & Destination) => await at(destination) && await object.isVisible()
        && await destination.link.isVisible() && ["true", "page", "location"].includes(await destination.link.getAttribute("aria-current") ?? "");
      if (first.url === second.url || new URL(first.url).origin !== new URL(second.url).origin) return;
      await page.goto(first.url);
      await settle();
      record("direct", await matches(first));
      await page.reload();
      await settle();
      record("reload", await matches(first));
      await second.link.click();
      await settle();
      record("switch", await matches(second));
      if (page.url() !== second.url) return;
      await page.goBack();
      await settle();
      record("back", await matches(first));
      await page.goForward();
      await settle();
      record("forward", await matches(second));
      await page.goto(first.url);
      await settle();
      if (!await matches(first)) return;
      await parent.link.click();
      await settle();
      record("parent", await at(parent));
    }),
    "retain-drafts-when-switching": ({ field, draft, object, away, back, guard }) =>
      journey("retain-drafts-when-switching", field, async record => {
        if (!await object.isVisible() || !await back.heading.isVisible() || await away.heading.isVisible()) return;
        if (!await edit(field, draft)) return;
        record("edited", true);
        const url = page.url();
        await away.link.click();
        await settle();
        if (guard) {
          if (!await guard.dialog.isVisible() || !await inside(guard.dialog, guard.keep) || page.url() !== url || await away.heading.isVisible()) {
            record("protected", false);
            return;
          }
          await guard.keep.click();
        } else {
          if (!await away.heading.isVisible() || !await object.isVisible() || await back.heading.isVisible()) {
            record("protected", false);
            return;
          }
          await back.link.click();
        }
        await settle();
        record("protected", await object.isVisible() && await back.heading.isVisible() && !await away.heading.isVisible()
          && (!guard || !await guard.dialog.isVisible()) && await field.isVisible() && await field.inputValue() === draft);
      }),
    "restore-directory-context": ({ launcher, object, back, signals, scroller }) =>
      journey("restore-directory-context", launcher, async record => {
        const initial = await snapshot(signals);
        if (signals.length < 2 || !initial || !await scroller.isVisible() || await object.isVisible()) return;
        const offset = () => scroller.evaluate(el => el.scrollTop);
        const top = await offset();
        await launcher.click();
        await settle();
        const opened = await object.isVisible();
        record("opened", opened);
        if (!opened) return;
        await back.click();
        await settle();
        record("restored", !await object.isVisible() && await launcher.isVisible() && await scroller.isVisible()
          && Math.abs(await offset() - top) <= 1 && await snapshot(signals) === initial);
      }),
    "preview-returns-context": ({ launcher, pane, entry, close, selection, draft }) =>
      journey("preview-returns-context", launcher, async record => {
        const initial = await snapshot([selection, draft]);
        if (!initial || await pane.isVisible() || !await tabTo(launcher)) return;
        await page.keyboard.press("Enter");
        await settle();
        record("entered", await pane.isVisible() && await inside(pane, entry) && await measureState(entry, "focused"));
        if (!await inside(pane, close)) {
          record("returned", false);
          return;
        }
        await close.click();
        await settle();
        record("returned", !await pane.isVisible() && await measureState(launcher, "focused"));
        record("retained", await snapshot([selection, draft]) === initial);
      }),
    "preview-stale-output": ({ input, changed, run, previous, next, region, notice }) =>
      journey("preview-stale-output", input, async record => {
        if (!changed || !await input.inputValue() || await input.inputValue() === changed || await previous.isVisible() || await next.isVisible()) return;
        await run.click();
        await settle();
        record("initial", await inside(region, previous) && !await notice.isVisible());
        if (!await previous.isVisible()) return;
        if (!await edit(input, changed) || !await previous.isVisible()) return;
        record("stale", await inside(region, previous) && await inside(region, notice) && !await next.isVisible());
        await run.click();
        await settle();
        record("current", await inside(region, next) && !await previous.isVisible() && !await notice.isVisible()
          && await input.inputValue() === changed);
      }),
    "preserve-work": ({ toggle, settings, signals, advancing }) => journey("preserve-work", toggle, async record => {
      // Collapsed settings can retain a hidden native form value. Compare it in memory only.
      const state = async () => {
        const object = await snapshot([signals.object]);
        if (!object || !await signals.running.isVisible() || await signals.preferences.count() !== 1) return null;
        const running = await signals.running.evaluate(node => node.getAttribute("aria-pressed")
          ?? node.getAttribute("aria-label") ?? (node as HTMLElement).innerText?.trim());
        const preference = await signals.preferences.evaluate(node => {
          if (node instanceof HTMLSelectElement) return node.value;
          if (node instanceof HTMLInputElement) return ["checkbox", "radio"].includes(node.type) ? String(node.checked) : node.value;
          return node.checkVisibility() ? (node as HTMLElement).innerText?.trim() : null;
        });
        return running && preference ? JSON.stringify([object, running, preference]) : null;
      };
      const initial = await state();
      const position = async () => (await snapshot([signals.position]));
      let previous = await position();
      if (!previous) return;
      if (!initial || await settings.isVisible() || !await tabTo(toggle)) return;
      for (const expanded of [true, false]) {
        await page.keyboard.press("Enter");
        await settle();
        const current = await position();
        if (!current) return;
        const retained = advancing ? Number(JSON.parse(current)[0]) > Number(JSON.parse(previous)[0]) : current === previous;
        previous = current;
        record(expanded ? "expanded" : "collapsed", retained && await settings.isVisible() === expanded
          && await toggle.getAttribute("aria-expanded") === String(expanded)
          && await state() === initial && await measureState(toggle, "focused"));
        if (!await measureState(toggle, "focused")) return;
      }
    }),
    "companion-context": ({ open, primary, companion, back, object, signals }) =>
      journey("companion-context", open, async record => {
        const initial = await snapshot(signals);
        const identity = await snapshot([object]);
        if (!initial || !identity || !await primary.isVisible() || await companion.isVisible()) return;
        await open.click();
        await settle();
        record("opened", await snapshot([object]) === identity && await companion.isVisible() && await inside(companion, back)
          && (!await primary.isVisible() || await snapshot(signals) === initial));
        if (!await inside(companion, back)) return;
        await back.click();
        await settle();
        record("returned", await primary.isVisible() && await snapshot([object]) === identity && await snapshot(signals) === initial
          && !await companion.isVisible() && await measureState(open, "focused"));
      }),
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
        let acorn = false;
        for (let node: Element | null = element; node;) {
          if (node.localName.startsWith("acorn-") || node.hasAttribute("data-acorn-email-thread")) { acorn = true; break; }
          const root = node.getRootNode();
          node = node.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
        }
        const recipient = element.matches("[data-acorn-email-thread] [data-acorn-popover-trigger]");
        const chevron = recipient && element.querySelector(":scope > svg");
        return { recipient, chevronWeight: chevron ? getComputedStyle(chevron).strokeWidth : null,
          outline, shadow, background: style.backgroundColor, underline: style.textDecorationLine.includes("underline"),
          acornFocus: acorn && !matchMedia("(forced-colors: active)").matches };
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
        if (current.acornFocus) {
          if (current.outline || current.shadow !== initial.shadow || (current.underline && !initial.underline)) return false;
          if (current.recipient) return current.background === "rgba(0, 0, 0, 0)" && !current.underline &&
            !!current.chevronWeight && current.chevronWeight !== initial.chevronWeight;
          return current.background !== initial.background;
        }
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
    async "actions-reachable-short-host"({ host, controls, height = 192 }) {
      let blocked: boolean | null = false;
      const squeezed = () => host.evaluate(element => {
        const overflows = (root: Element | ShadowRoot): boolean => Array.from(root.children).some(child =>
          child.scrollHeight > child.clientHeight + 1 || (child.shadowRoot ? overflows(child.shadowRoot) : false) || overflows(child));
        const { bottom } = element.getBoundingClientRect();
        return element.scrollHeight > element.clientHeight + 1 || bottom > innerHeight + 1
          || (element.shadowRoot ? overflows(element.shadowRoot) : false) || overflows(element);
      });
      const bounds = () => host.evaluate(element => {
        const { left, right, top, bottom } = element.getBoundingClientRect();
        return { left, right, top, bottom };
      });
      await withViewport(original => step("actions-reachable-short-host", `Render the window ${height}px high, then Tab to and hit-test the body and surface actions`, async () => {
        if (!original) throw new Error("A fixed viewport is required to shorten the window.");
        await page.setViewportSize({ width: original.width, height });
        await settle();
        const stops = await controls.all();
        if (stops.length < 2 || !await host.isVisible() || !await squeezed()) throw new Error("Host content that overflows the short window and two controls are required.");
        for (const stop of stops) {
          if (!await stop.isVisible() || !await tabTo(stop)) { blocked = null; return; }
          const reachable = await stop.evaluate(async (element, { bounds, interactive }) => {
            function hit(target: Element, rect: DOMRectReadOnly) {
              const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
              if (!rect.width || !rect.height || x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return false;
              let node: Node | null = (target.getRootNode() as Document | ShadowRoot).elementFromPoint(x, y);
              while (node && node !== target) {
                if (target !== element && node instanceof Element && node.matches(interactive)) return false;
                node = node instanceof ShadowRoot ? node.host : (node as Element).assignedSlot ?? node.parentNode;
              }
              return node === target;
            }
            // The native radio receives Tab, but its label receives clicks. Measure the part
            // exposed by the body scroller without scrolling it on behalf of the user.
            if (element instanceof HTMLInputElement && element.type === "radio" && getComputedStyle(element).pointerEvents === "none") {
              for (const label of Array.from(element.labels ?? [])) {
                const visible = await new Promise<DOMRectReadOnly>(resolve => {
                  const observer = new IntersectionObserver(([entry]) => {
                    observer.disconnect();
                    resolve(entry.intersectionRect);
                  });
                  observer.observe(label);
                });
                if (hit(label, visible)) return true;
              }
              return false;
            }
            return hit(element, element.getBoundingClientRect());
          }, { bounds: await bounds(), interactive: INTERACTIVE });
          if (!reachable) { blocked = true; return; }
        }
      }, [{ observation: "unreachable-control", locator: controls, measure: async () => blocked, facts: { height } }]));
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
    async "card-title-layout"({ title, content }) {
      let inset: boolean | null = false;
      let clipped: boolean | null = false;
      await step("card-title-layout", "Compare the title and body after fonts settle and check title overflow", async () => {
        const measure = (locator: Locator) => locator.evaluate(async element => {
          await document.fonts.ready;
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          if (!rect.width || !rect.height || style.visibility !== "visible") return null;
          const range = document.createRange();
          range.selectNodeContents(element);
          const text = range.getBoundingClientRect();
          if (!text.width) return null;
          return {
            start: style.direction === "rtl" ? text.right : text.left,
            overflow: text.width > rect.width + 1 || text.height > rect.height + 1
              || element.scrollWidth > rect.width + 1 || element.scrollHeight > rect.height + 1
          };
        });
        const [heading, body] = await Promise.all([measure(title), measure(content)]);
        inset = heading && body ? Math.abs(heading.start - body.start) > 1 : null;
        clipped = heading?.overflow ?? null;
      }, [
        { observation: "extra-inset", locator: content, measure: async () => inset },
        { observation: "clipped-title", locator: title, measure: async () => clipped }
      ]);
    },
    "audio-loading": target => inspectSkeleton("audio-loading", target),
    "tabular-loading": target => inspectSkeleton("tabular-loading", target),
    "structured-loading": target => inspectSkeleton("structured-loading", target),
    "visualization-loading": target => inspectSkeleton("visualization-loading", target),
    async "balanced-block-spacing"({ container, block, next }) {
      let uneven: boolean | null = false;
      await step("balanced-block-spacing", "Compare space above and below the first framed block", async () => {
        uneven = null;
        if (!await container.isVisible() || !await block.isVisible() || !await next.isVisible()) return;
        const [body, frame, following] = await Promise.all([container.boundingBox(), block.boundingBox(), next.boundingBox()]);
        if (!body || !frame || !following) return;
        const above = frame.y - body.y;
        const below = following.y - frame.y - frame.height;
        uneven = above <= 0 || below <= 0 || Math.abs(above - below) > 1;
      }, [{ observation: "uneven-gaps", locator: container, measure: async () => uneven }]);
    },
    async "query-table"({ artifact, columns }) {
      let inspected = false;
      await step("query-table", "Inspect populated query panel", async () => { inspected = true; }, [{
        observation: "broken-layout", locator: artifact,
        measure: async () => {
          if (!inspected) return false;
          if (!await artifact.isVisible() || !Number.isInteger(columns) || columns < 1) return null;
          return artifact.evaluate((panel, expected) => {
            const visible = (el: Element) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === "visible";
            const table = Array.from(panel.querySelectorAll("table")).find(visible);
            const row = table?.tBodies[0]?.rows[0];
            if (!table || !row) return null;
            if (Array.from(panel.querySelectorAll("acorn-query-reader button"))
              .some(el => visible(el) && /^(view|hide) sql$/i.test(el.textContent?.trim() ?? ""))) return true;
            const titles = Array.from(panel.querySelectorAll("h1,h2,h3,[role=heading]"))
              .filter(visible).map(el => el.textContent?.trim()).filter(Boolean);
            if (new Set(titles).size !== titles.length) return true;
            const headers = Array.from(table.tHead?.rows[0]?.cells ?? []).filter(visible);
            const cells = Array.from(row.cells).filter(visible);
            if (headers.length !== expected || cells.length !== expected) return true;
            const bounds = (el: Element) => {
              const range = document.createRange();
              range.selectNodeContents(el);
              return range.getBoundingClientRect();
            };
            return headers.some((header, i) => {
              const label = bounds(header.querySelector("button") ?? header);
              const value = bounds(cells[i].querySelector("[data-acorn-query-cell] span") ?? cells[i]);
              return value.width > 0 && label.width > 0 &&
                Math.min(Math.abs(label.left - value.left), Math.abs(label.right - value.right),
                  Math.abs(label.left + label.right - value.left - value.right) / 2) > 3;
            });
          }, columns);
        }
      }]);
    },
    async "report-navigation"({ report, headings, citations, sources }) {
      let broken: boolean | null = null;
      const trigger = report.getByRole("button", { name: "Table of contents", exact: true });
      const check = async () => {
        if (!await report.isVisible()) return;
        const labels = await report.locator("acorn-source-citation[data-acorn-inline-citation]:visible").allInnerTexts();
        const links = await report.locator("[data-report-sources] a").evaluateAll(nodes => nodes.map(node => (node as HTMLAnchorElement).href));
        broken = labels.length !== citations || labels.some(label => !label.trim()) ||
          links.length !== sources || new Set(links).size !== sources;
        const expected = sources ? [...headings, "Sources"] : headings;
        if (expected.length < 2) { broken ||= await trigger.isVisible(); return; }
        if (await trigger.count() !== 1 || !await trigger.isVisible() || !await trigger.isEnabled()) { broken = true; return; }
        await trigger.press("Enter");
        const entries = report.page().getByRole("menuitem");
        await entries.first().waitFor({ state: "visible", timeout: 1200 }).catch(() => {});
        const actual = await entries.allInnerTexts();
        broken ||= actual.length !== expected.length || actual.some((name, i) => name.trim() !== expected[i]);
        await report.page().keyboard.press("Escape");
      };
      await step("report-navigation", "Open the contents with Enter and check citation destinations", check, [{
        observation: "broken-report", locator: report,
        measure: async () => await report.isVisible() ? broken ?? false : null
      }]);
    },
    async "artifact-recovery"({ artifact, retryable, recovered, retained }) {
      let inspected = false;
      let invalid = false;
      const alert = artifact.locator("acorn-inline-alert:visible");
      const retry = alert.getByRole("button", { name: /^(try again|retry)($| )/i });
      const check = async () => {
        if (!await artifact.isVisible()) return;
        inspected = true;
        const unavailable = !retryable && await alert.and(artifact.locator('[data-document-reader][data-state="unavailable"] > [role="status"]')).count() === 1;
        const message = unavailable ? alert : alert.getByRole("alert").or(alert.and(artifact.getByRole("alert")));
        const copy = await message.count() === 1 ? (await message.innerText()).trim() : "";
        invalid = await alert.count() !== 1 || !copy || /\bthis (?:change|evaluation) results\b/i.test(copy) ||
          await artifact.locator("[data-acorn-artifact-loading]:visible,[data-acorn-media-loading]:visible,acorn-empty-state:visible,acorn-skeleton:visible").count() > 0 ||
          await artifact.getByRole("button", { name: /^(try again|retry)($| )/i }).count() !== Number(retryable) ||
          (retryable && (await retry.count() !== 1 || !await retry.isEnabled() ||
            !await retry.evaluate(button => {
              if (!button.closest('acorn-button[variant="secondary"][size="sm"]')) return false;
              if (matchMedia("(forced-colors: active)").matches) return true;
              const style = getComputedStyle(button);
              const fill = style.backgroundColor;
              if (style.backgroundImage !== "none" || style.opacity !== "1") return false;
              if (style.colorScheme !== "dark") return fill === "rgb(255, 255, 255)";
              // Compare the dark fill with the theme's control color, including alpha.
              const ctx = document.createElement("canvas").getContext("2d");
              const token = style.getPropertyValue("--acorn-bg-field").trim();
              if (!ctx || !CSS.supports("color", token)) return false;
              ctx.fillStyle = token;
              const expected = ctx.fillStyle;
              ctx.fillStyle = fill;
              return /^#[0-9a-f]{6}$/i.test(expected) && ctx.fillStyle === expected;
            }))) ||
          (!!retained && !await retained.isVisible());
        if (invalid || !recovered) return;
        if (!retryable || await recovered.isVisible()) { invalid = true; return; }
        await retry.press("Enter");
        await recovered.waitFor({ state: "visible", timeout: 5000 }).catch(() => { invalid = true; });
        if (!invalid) invalid = await recovered.evaluate(el => {
          const doc = el.ownerDocument;
          return !doc.activeElement || doc.activeElement === doc.body || doc.activeElement === doc.documentElement;
        });
      };
      await step("artifact-recovery", recovered ? "Retry the failed artifact and verify recovery" : "Inspect failed artifact", check, [{
        observation: "bad-recovery", locator: artifact,
        measure: async () => {
          if (!inspected) return await artifact.isVisible() ? false : null;
          return invalid || (!!recovered && (!await recovered.isVisible() || await alert.count() !== 0));
        }
      }]);
    },
    async "artifact-action"({ artifact, control, run }) {
      await step("artifact-action", "Hold the artifact action", run, [{
        observation: "local-progress", locator: control,
        measure: async () => {
          if (!await control.isVisible()) return null;
          const active = artifact.locator('acorn-button[data-acorn-button-loading] > button[aria-busy=true]:visible');
          return await active.count() === 1 && await active.and(control).count() === 1 &&
            await control.isDisabled() && !await artifact.locator('[data-acorn-artifact-loading]:visible,[data-acorn-media-loading]:visible').count();
        }
      }]);
    },
    async "artifact-refresh"({ artifact, content, refresh }) {
      const prior = await content.elementHandle({ timeout: 1000 }).catch(() => null);
      try {
        await step("artifact-refresh", "Hold an update to an existing artifact", refresh, [{
          observation: "lost-content", locator: artifact,
          measure: async () => {
            if (!prior) return null;
            if (!await prior.isVisible() || !await content.isVisible()) return true;
            return artifact.evaluate((root, original) => !root.contains(original) ||
              Array.from(root.querySelectorAll("[data-acorn-artifact-loading],[data-acorn-media-loading],acorn-empty-state,acorn-skeleton"))
                .some(node => node.checkVisibility({ visibilityProperty: true, opacityProperty: true })),
              prior, { timeout: 1000 }).catch(() => null);
          }
        }]);
      } finally {
        await prior?.dispose();
      }
    },
    async "visual-generation"({ artifact }) {
      let issues: { conflict: boolean; unsafe: boolean } | null = { conflict: false, unsafe: false };
      await step("visual-generation", "Inspect the active visual generation preview", async () => {
        issues = await artifact.evaluate(root => {
          const visible = (node: Element) => node.getClientRects().length > 0 && getComputedStyle(node).visibility === "visible";
          if (!visible(root)) return null;
          const all = (selector: string) => Array.from(root.querySelectorAll(selector)).filter(visible);
          const covers = all("[data-acorn-media-loading]");
          const statuses = all('[role="status"]');
          const cover = covers[0], status = statuses[0];
          if (!cover || !status || !cover.contains(status)) return { conflict: true, unsafe: false };
          const text = status.textContent?.trim();
          const conflict = covers.length !== 1 || statuses.length !== 1 || !text ||
            cover.textContent?.trim() !== text || cover.getAttribute("data-loading-kind") === "audio" ||
            all('acorn-loading-indicator,acorn-skeleton,acorn-empty-state,[role="progressbar"]').length > 0;
          const box = cover.getBoundingClientRect(), label = status.getBoundingClientRect();
          const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
          const unsafe = box.width <= 0 || box.height <= 0 || box.left < -1 || box.right > document.documentElement.clientWidth + 1 ||
            label.width > box.width || label.height > box.height || status.scrollWidth > status.clientWidth + 1 ||
            Math.abs(label.left + label.right - box.left - box.right) > 4 ||
            Math.abs(label.top + label.bottom - box.top - box.bottom) > 4 ||
            (reduced && cover.getAnimations({ subtree: true }).some(animation => animation.playState === "running"));
          return { conflict, unsafe };
        }, undefined, { timeout: 1000 }).catch(() => null);
      }, [
        { observation: "conflicting-loader", locator: artifact, measure: async () => issues?.conflict ?? null },
        { observation: "unsafe-presentation", locator: artifact, measure: async () => issues?.unsafe ?? null },
      ]);
    },
    async "artifact-divider"({ chat, artifact }) {
      let framed: boolean | null = false;
      await step("artifact-divider", "Measure the divider and alignment of the visible panels", async () => {
        const [a, b] = await Promise.all([chat.boundingBox(), artifact.boundingBox()]);
        if (!a || !b) { framed = null; return; }
        const gap = Math.max(b.x - a.x - a.width, a.x - b.x - b.width);
        framed = Math.abs(gap - 1) > 0.5 || Math.abs(a.y - b.y) > 0.5 ||
          Math.abs(a.y + a.height - b.y - b.height) > 0.5;
      }, [{ observation: "extra-frame", locator: chat, measure: async () => framed }]);
    },
    async "artifact-transcript"({ artifact, messages }) {
      let mismatch: boolean | null = false;
      await step("artifact-transcript", "Inspect the sender, time and reply of each supplied message", async () => {
        mismatch = await artifact.evaluate((root, supplied) => {
          if (!root.getClientRects().length || !supplied.length) return null;
          const visible = (node: Element) => !!node.getClientRects().length && getComputedStyle(node).visibility === "visible";
          const rem = parseFloat(getComputedStyle(root.ownerDocument.documentElement).fontSize);
          const rows = (root.matches("ol") ? root : root.querySelector("ol"))?.children;
          function missing(container: Element, message: TranscriptMessage): boolean {
            const row = container.querySelector(":scope > article") ?? container;
            function matches(selector: string, value: string) {
              // A citation preview has its own heading even while closed.
              const field = row.querySelector(`${selector}:not(acorn-source-citation *)`);
              return field?.textContent === value && visible(field);
            }
            if (!matches("acorn-heading :is(h2,h3,h4,h5,h6)", message.title) ||
              (message.date && !matches('acorn-text[tone="secondary"]', message.date)) ||
              (message.description && !matches('acorn-text:not([tone="secondary"])', message.description))) return true;
            if (row.matches("[data-news-extra]:focus") && !matchMedia("(forced-colors: active)").matches &&
              !["none", "hidden"].includes(getComputedStyle(row).outlineStyle) && parseFloat(getComputedStyle(row).outlineWidth) > 0) return true;
            const icon = row.querySelector("acorn-heading a [data-acorn-web-source-external]");
            const headline = icon?.closest("a");
            if (headline && Array.from(row.querySelectorAll<HTMLAnchorElement>("acorn-source-citation a"))
              .some(link => link.href === headline.href)) return true;
            if (headline && icon && visible(icon)) {
              const text = headline.ownerDocument.createRange();
              text.selectNodeContents(headline);
              text.setEndBefore(icon);
              const last = Array.from(text.getClientRects()).filter(rect => rect.width && rect.height).at(-1);
              const glyph = icon.getBoundingClientRect();
              if (last && (glyph.top >= last.bottom || glyph.bottom <= last.top)) return true;
            }
            for (const image of Array.from(row.querySelectorAll("[data-email-preview] [data-document-image] > img")).filter(visible)) {
              const preview = image.closest("[data-email-preview]")!;
              if (preview.getBoundingClientRect().bottom - image.getBoundingClientRect().bottom > rem * 2) return true;
            }
            const files = Array.from(row.querySelectorAll('acorn-file-thumbnail[presentation="compact"]')).filter(visible);
            if (message.attachments?.some((file, i) => {
              const thumbnail = files[i];
              if (!thumbnail?.textContent?.includes(file.name)) return true;
              const card = thumbnail.closest("[data-email-file]") ?? thumbnail;
              const toggle = card.querySelector("button[aria-expanded]");
              if (file.mimeType && toggle) {
                const mime = file.mimeType.split(";", 1)[0]!.trim().toLowerCase();
                const photo = mime === "application/octet-stream" ? /\.(?:jpe?g|png|gif|webp|svg)$/i.test(file.name) : mime.startsWith("image/");
                const expanded = file.expanded ?? photo;
                if (toggle.getAttribute("aria-expanded") !== String(expanded)) return true;
                if (photo && expanded) {
                  const image = card.parentElement?.querySelector<HTMLImageElement>("[data-email-preview] [data-document-image] > img");
                  if (!image || !visible(image) || !image.naturalWidth) return true;
                }
              }
              return card.getBoundingClientRect().width > 17 * rem + 1;
            })) return true;
            const badges = Array.from(row.querySelectorAll("acorn-badge")).filter(visible);
            if (message.reactions?.some(reaction => {
              const count = reaction.count ?? 1;
              const badge = badges.find(b => b.getAttribute("aria-label") === reaction.name + ": " + count);
              if (!badge) return true;
              const [emoji, total] = Array.from(badge.children);
              return !emoji || !total || !visible(emoji) || !visible(total) ||
                (reaction.emoji !== undefined && emoji.textContent !== reaction.emoji) || total.textContent !== String(count) ||
                parseFloat(getComputedStyle(emoji).fontSize) < rem * 0.875 || parseFloat(getComputedStyle(total).fontSize) < rem * 0.6875 ||
                parseFloat(getComputedStyle(badge).borderTopLeftRadius) < badge.getBoundingClientRect().height / 2;
            })) return true;
            if (!message.replies?.length) {
              const notice = row.querySelector(":scope > footer > p");
              return !message.replyCount && !!notice && visible(notice) && /repl.*unavailable/i.test(notice.textContent ?? "");
            }
            const button = (row.querySelector(":scope > footer") ?? row).querySelector("button[aria-controls][aria-expanded]");
            const pane = button && container.ownerDocument.getElementById(button.getAttribute("aria-controls")!);
            if (!button || !visible(button) || !pane || !root.contains(pane) || container.contains(pane)) return true;
            const count = message.replies.length;
            const label = count + (count === 1 ? " reply" : " replies");
            const avatars = Array.from(button.querySelectorAll("acorn-avatar")).filter(visible);
            if (button.querySelector("span:last-child")?.textContent !== label ||
              avatars.length !== Math.min(3, new Set(message.replies.map(reply => reply.title)).size)) return true;
            if (button.getAttribute("aria-expanded") === "false") return visible(pane);
            // Opening a thread must not paint a partial selection panel around its source.
            const sibling = container.nextElementSibling ?? container.previousElementSibling;
            if (sibling) {
              const other = sibling.querySelector(":scope > article") ?? sibling;
              if (getComputedStyle(row).backgroundColor !== getComputedStyle(other).backgroundColor ||
                getComputedStyle(container).backgroundColor !== getComputedStyle(sibling).backgroundColor) return true;
            }
            // A long, side-by-side thread must scroll without moving the channel off screen.
            if (pane.getBoundingClientRect().height > window.innerHeight ||
              (pane.scrollHeight > pane.clientHeight + 1 && !["auto", "scroll"].includes(getComputedStyle(pane).overflowY))) return true;
            return missingThread(pane, message);
          }
          function missingThread(pane: Element, message: TranscriptMessage) {
            const parent = pane.querySelector(":scope > article");
            const close = pane.querySelector('button[aria-label="Close thread"]');
            const replies = Array.from(pane.querySelectorAll("[data-acorn-slack-thread-messages] > article")).filter(visible);
            return !visible(pane) || !close || !visible(close) || !parent || missing(parent, { ...message, replies: undefined }) ||
              replies.length !== (message.replies?.length ?? 0) ||
              !!message.replies?.some((reply, i) => missing(replies[i]!, reply));
          }
          if (rows?.length && !visible(rows[0]!)) {
            // A narrow reader replaces the channel until the thread closes.
            const index = Array.from(rows).findIndex(row => row.querySelector("footer button[aria-expanded=true]"));
            const id = rows[index]?.querySelector("footer button[aria-expanded=true]")?.getAttribute("aria-controls");
            const pane = id && root.ownerDocument.getElementById(id);
            return !pane || !root.contains(pane) || !supplied[index] || missingThread(pane, supplied[index]!);
          }
          return !rows || rows.length !== supplied.length || supplied.some((message, index) => missing(rows[index]!, message));
        }, messages, { timeout: 1000 }).catch(() => null);
      }, [{ observation: "unclear-message", locator: artifact, measure: async () => mismatch }]);
    },
    async "email-thread"({ thread }) {
      let mismatch: boolean | null = false;
      await step("email-thread", "Compare rendered sender and timestamp colors and inspect visible file labels", async () => {
        mismatch = await thread.evaluate(root => {
          const visible = (node: Element) => node.getClientRects().length > 0 && getComputedStyle(node).visibility === "visible";
          const headers = Array.from(root.querySelectorAll("[data-email-toggle]")).filter(visible);
          if (!headers.length) return null;
          if (Array.from(root.querySelectorAll("header button")).some(button => visible(button) && /^(expand|collapse) all$/i.test(button.textContent?.trim() ?? ""))) return true;
          for (const header of headers) {
            const [sender, date] = Array.from(header.querySelectorAll(":scope > span"));
            if (!sender || !date || !visible(sender) || !visible(date) || getComputedStyle(sender).color === getComputedStyle(date).color) return true;
          }
          for (const trigger of Array.from(root.querySelectorAll("[data-acorn-popover-trigger]")).filter(visible)) {
            const icon = trigger.querySelector("svg")?.getBoundingClientRect();
            if (!icon || icon.height <= 0 || icon.width < icon.height * 0.9) return true;
          }
          for (const file of Array.from(root.querySelectorAll("[data-email-file]")).filter(visible)) {
            if (!file.querySelector('acorn-file-thumbnail[presentation="compact"]')) return true;
          }
          for (const title of Array.from(root.querySelectorAll("[data-email-files] [data-document-identity]"))) {
            if (!visible(title)) continue;
            const name = title.textContent?.trim();
            const file = title.closest("acorn-document-reader")?.parentElement?.querySelector("acorn-file-thumbnail");
            if (name && file && visible(file) && file.textContent?.includes(name)) return true;
          }
          return false;
        }, undefined, { timeout: 1000 }).catch(() => null);
      }, [{ observation: "unclear-email", locator: thread, measure: async () => mismatch }]);
    },
    async "saved-file"({ artifact, state }) {
      let inspected = false;
      await step("saved-file", "Inspect file header, preview and feedback", async () => { inspected = true; }, [{
        observation: "inconsistent-reader", locator: artifact,
        measure: async () => !inspected ? false : await framedIcon(artifact.locator('button[aria-label="Download file"],button[aria-label^="Expand "],button[aria-label="Collapse artifact panel"]')) || artifact.evaluate((root, expected) => {
          const reader = root.querySelector("[data-document-reader]");
          if (!reader || !reader.checkVisibility()) return null;
          if (reader.getAttribute("data-state") !== expected) return true;
          const visible = (selector: string) => Array.from(reader.querySelectorAll(selector)).filter(el => el.checkVisibility());
          if (expected === "loading") {
            const [status] = visible('[role=status]');
            const spinner = status?.querySelector("acorn-loading-indicator");
            if (!status || !spinner?.checkVisibility() || status.querySelector("h1,h2,h3,strong")) return true;
            const css = getComputedStyle(status);
            return Number(css.fontWeight) > 500 || status.getBoundingClientRect().height > Math.max(spinner.getBoundingClientRect().height, parseFloat(css.lineHeight) || 24) + 4;
          }
          if (expected === "error" || expected === "unavailable") {
            const [alert] = visible("acorn-inline-alert");
            return !alert || !!alert.querySelector("h1,h2,h3,strong") ||
              (expected === "error" && (!alert.matches('[actions-layout="inline"]') || !alert.querySelector('acorn-button[variant="secondary"] button')));
          }
          if (expected === "empty") return visible("acorn-empty-state").length !== 1;
          if (visible("[data-acorn-pdf-reader]").length) {
            const bar = root.querySelector("[data-acorn-pdf-toolbar]");
            if (!bar?.checkVisibility() || visible("[data-acorn-pdf-reader] > acorn-disclosure").length) return true;
            const title = root.querySelector("[data-acorn-dialog-title]");
            if (title && title.scrollWidth > title.clientWidth + 1 && title.clientWidth < Math.min(160, root.clientWidth / 3)) return true;
            if (bar.querySelector("[data-acorn-pdf-jump][hidden]")?.checkVisibility()) return true;
            if (root.matches("acorn-panel,[role=dialog]") && !bar.closest('[slot="header"],[slot="heading"]')) return true;
          }
          const downloads = Array.from(root.querySelectorAll('button[aria-label="Download file"]')).filter(button => button.checkVisibility());
          if (downloads.length !== 1 || downloads[0]!.matches(":disabled")) return true;
          const box = root.getBoundingClientRect(), action = downloads[0]!.getBoundingClientRect();
          if (action.right > box.right + 1 || box.right - action.right > 128 || action.top - box.top > 40) return true;
          const [title] = visible("[data-document-identity]");
          // The panel has a separate header and divider. Inline navigation can wrap before the title.
          const inline = root.matches("[data-acorn-chat-inline-media]");
          const [toolbar] = visible("[data-acorn-pdf-toolbar]");
          if (title && inline && title.getBoundingClientRect().top - (toolbar ?? downloads[0]!).getBoundingClientRect().bottom > 16) return true;
          const [pager] = visible("[data-acorn-pdf-navigation]");
          if (pager && inline) {
            const nav = pager.getBoundingClientRect();
            if (nav.right > action.left || Math.abs(nav.top + nav.height / 2 - action.top - action.height / 2) > 4) return true;
          }
          if (visible("button").some(button => button.textContent?.trim() === "Show all columns")) return true;
          return visible("acorn-table").some(table => table.scrollWidth > table.clientWidth + 1 && !table.hasAttribute("data-acorn-table-scroll-fades"));
        }, state)
      }]);
    },
    async "artifact-controls"(targets) {
      const { artifact, expand, placement } = targets;
      const painted = (control: Locator) => control.evaluateAll(nodes =>
        nodes.length === 1 && nodes[0]!.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
      let incorrect: boolean | null = false;
      await step("artifact-controls", "Inspect the artifact controls at rest and on hover", async () => {
        if (await artifact.getByRole("button", { name: /^Show all columns(?: for .+)?$/ }).count()) {
          incorrect = true;
          return;
        }
        const workbook = artifact.locator("acorn-workbook-reader:visible");
        if (await workbook.evaluateAll(readers => readers.some(reader => {
          const box = reader.getBoundingClientRect();
          const parent = reader.parentElement!.getBoundingClientRect();
          const menu = reader.querySelector("[data-acorn-workbook-format]");
          if (menu?.checkVisibility()) {
            const frame = menu.getBoundingClientRect();
            const footer = menu.querySelector("footer")?.getBoundingClientRect();
            if (!footer || footer.bottom > Math.min(frame.bottom, window.innerHeight) + 1 ||
                footer.top < Math.max(0, frame.top) - 1 || menu.scrollWidth > menu.clientWidth + 1) return true;
            const choices = menu.querySelectorAll(':is([data-acorn-color-choice],[data-acorn-color-custom])[aria-pressed="true"]');
            if (Array.from(choices).some(choice => getComputedStyle(choice).boxShadow !== "none")) return true;
          }
          const editing = reader.querySelector("[data-acorn-cell-entry]")?.closest("[data-acorn-workbook-cell]");
          if (editing) {
            const entry = editing.querySelector<HTMLInputElement | HTMLTextAreaElement>("[data-acorn-cell-entry] :is(input, textarea)");
            const bar = reader.querySelector<HTMLInputElement | HTMLTextAreaElement>("[data-acorn-workbook-editor] :is(input, textarea)");
            if (!entry || !bar || entry.value !== bar.value) return true;
            const text = editing.querySelector("[data-acorn-workbook-cell-text]")?.textContent;
            if (text && /[\r\n]/.test(text) && (entry.tagName !== "TEXTAREA" || bar.tagName !== "TEXTAREA")) return true;
          }
          const grid = reader.querySelector("[data-acorn-workbook][data-interactive]");
          const tabs = grid?.querySelector("[data-acorn-tabs-list]");
          if (grid && tabs?.checkVisibility()) {
            const inset = tabs.getBoundingClientRect();
            const summary = grid.querySelector<HTMLElement>("[data-acorn-workbook-summary]");
            if (summary?.checkVisibility()) {
              const area = summary.getBoundingClientRect();
              if (Math.abs(area.top + area.height / 2 - inset.top - inset.height / 2) > 4 ||
                  area.left < inset.right - 1 || /[·•]/.test(summary.innerText) ||
                  Array.from(summary.querySelectorAll("button")).some(button =>
                    button.checkVisibility() && (button.ariaLabel || button.innerText).trim() === "Copy selection")) return true;
            }
            const frame = grid.getBoundingClientRect();
            const scale = frame.width / (grid as HTMLElement).offsetWidth;
            if (Math.min(inset.left - frame.left, frame.right - inset.right, frame.bottom - inset.bottom) < 7 * scale) return true;
          }
          return box.left < Math.max(0, parent.left) - 1 || box.right > Math.min(parent.right, reader.ownerDocument.documentElement.clientWidth) + 1 ||
            Array.from(reader.querySelectorAll("button")).some(button => button.checkVisibility() && button.textContent?.trim() === "Show all columns");
        }))) {
          incorrect = true;
          return;
        }
        if (await framedIcon(expand) || (targets.placement === "inline" && await framedIcon(targets.download))) {
          incorrect = true;
          return;
        }
        if (targets.placement !== "inline") {
          const icon = placement === "sidebar" ? "layout-sidebar-right-expand" : "layout-sidebar-right-collapse";
          incorrect = !await painted(expand) || !await painted(expand.locator('[data-acorn-icon="' + icon + '"]'));
          return;
        }
        const { download } = targets;
        // An open voice menu is a separate review state. Its trigger can already hold focus.
        const voices = artifact.locator("[data-acorn-podcast-voices]:visible");
        if (await voices.count()) {
          incorrect = await voices.evaluate(group => {
            const rows = Array.from(group.children);
            return !rows.length || rows.some(row => {
              const field = row.querySelector('[role=combobox]')?.getBoundingClientRect();
              const preview = row.querySelector('button[aria-label^="Preview"],button[aria-label^="Stop"]')?.getBoundingClientRect();
              if (!field || !preview || field.width < 64 || !preview.width) return true;
              const gap = Math.max(preview.left - field.right, field.left - preview.right);
              return gap < 0 || gap > 8 || Math.abs(field.top + field.height / 2 - preview.top - preview.height / 2) > 4;
            });
          });
          return;
        }
        const hover = await page.evaluate(() => matchMedia("(hover:hover) and (pointer:fine) and (not (any-pointer:coarse))").matches);
        if (hover && await artifact.evaluate(node => node.matches(":hover,:focus-within"))) {
          incorrect = null;
          return;
        }
        incorrect = await painted(expand) === hover || await painted(download) === hover;
        if (hover) await artifact.hover({ timeout: 1500 });
        incorrect ||= !await painted(expand) || !await painted(download);
        if (incorrect) return;
        const obstructed = await Promise.all([expand, download].map(control => control.evaluate(el => {
          const rect = el.getBoundingClientRect();
          const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
          if (el.matches(":disabled") || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
          const root = el.getRootNode() as Document | ShadowRoot;
          return !el.contains(root.elementFromPoint(x, y));
        })));
        incorrect = obstructed.some(Boolean) || await artifact.evaluate(root => {
          const toolbar = root.querySelector("[data-acorn-inline-artifact-actions]") ?? root;
          const boxes = Array.from(toolbar.querySelectorAll("button"), el => el.getBoundingClientRect());
          const range = document.createRange();
          for (const meta of Array.from(root.querySelectorAll("[data-acorn-python-metadata], [data-acorn-python-summary] h2"))) {
            if (meta.hasAttribute("data-acorn-python-metadata")) {
              const fields = Array.from(meta.children, field => field.getBoundingClientRect())
                .filter(box => box.width && box.height);
              if (fields.some(box => box.top >= fields[0].bottom || box.bottom <= fields[0].top)) return true;
            }
            const nodes = document.createTreeWalker(meta, NodeFilter.SHOW_TEXT);
            while (nodes.nextNode()) {
              if (!nodes.currentNode.textContent?.trim()) continue;
              range.selectNodeContents(nodes.currentNode);
              if (Array.from(range.getClientRects()).some(r => boxes.some(b =>
                r.width && r.height && r.left < b.right && r.right > b.left && r.top < b.bottom && r.bottom > b.top
              ))) return true;
            }
          }
          return false;
        });
        if (incorrect) return;
        const [a, b] = await Promise.all([expand.boundingBox(), download.boundingBox()]);
        // Separate action rows and opposite corners can both pass a visibility check.
        incorrect = !a || !b || Math.abs(a.y + a.height / 2 - b.y - b.height / 2) > 4 ||
          Math.max(a.x - b.x - b.width, b.x - a.x - a.width) > 16 || Math.min(a.x + a.width, b.x + b.width) > Math.max(a.x, b.x);
        if (!incorrect && a && b) {
          const bottom = Math.max(a.y + a.height, b.y + b.height);
          incorrect = await workbook.evaluateAll((readers, bottom) => readers.some(reader =>
            reader.getBoundingClientRect().top - bottom < 8 - 0.5
          ), bottom);
        }
      }, [{ observation: "incorrect-controls", locator: artifact, measure: async () => incorrect }]);
    },
    async "artifact-expansion"({ opener, surface, split, navigation }) {
      let launched: boolean | undefined;
      await step("artifact-expansion", "Expand the artifact and check its bounds and title", async () => {
        launched = await opener.isVisible() && await opener.isEnabled();
        if (!launched) return;
        await opener.click({ timeout: 1500 });
        if (navigation) {
          await navigation.trigger.click({ timeout: 1500 });
          await navigation.destination.click({ timeout: 1500 });
        }
      }, [{ observation: "wrong-size", locator: surface, measure: async () => {
        if (launched === undefined) return false;
        if (!launched || !await surface.isVisible()) return true;
        const box = await surface.boundingBox();
        if (!box) return true;
        const invalidReader = await surface.evaluate(root => {
          const icon = root.querySelector('[slot="header"] acorn-heading [data-acorn-heading-icon]');
          if (icon?.checkVisibility({ visibilityProperty: true })) {
            const label = document.createRange();
            label.selectNodeContents(icon.parentElement!);
            label.setStartAfter(icon);
            const text = label.getBoundingClientRect();
            const glyph = icon.getBoundingClientRect();
            if (text.width && Math.max(text.left - glyph.right, glyph.left - text.right) < 4) return true;
          }
          const player = root.querySelector("[data-motion-player]");
          if (player?.checkVisibility({ visibilityProperty: true })) {
            const controls = root.querySelector("[data-acorn-media-motion-controls]");
            if (!controls?.checkVisibility({ visibilityProperty: true })) return true;
            // Grid rows can touch while the frame and actual scrubber are far apart.
            const frame = player.querySelector("iframe");
            const slider = controls.querySelector('input[type="range"]');
            if (!frame || !slider) return true;
            const gap = slider.getBoundingClientRect().top - frame.getBoundingClientRect().bottom;
            if (gap < -1 || gap > 40) return true;
          }
          const frame = root.querySelector('[data-acorn-structured-block]:only-child > [data-acorn-structured-display] > [data-acorn-structured-chart-frame][data-presentation="sparkline"]');
          if (!frame || frame.closest("[data-acorn-report-region]")) return false;
          const chart = frame.querySelector("acorn-chart");
          const line = chart?.shadowRoot?.querySelector("path[stroke]:not(.domain)");
          return !chart || chart.clientWidth + 1 < frame.parentElement!.clientWidth ||
            !line?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || !line.getBoundingClientRect().width;
        });
        if (invalidReader) return true;
        if (split) {
          const layout = await split.boundingBox();
          if (!layout) return null;
          const available = layout.width - 1;
          return Math.abs(box.width - Math.min(available * 0.75, available - 320)) > 1;
        }
        const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
        return Math.max(Math.abs(box.x), Math.abs(box.y), Math.abs(box.width - viewport.width), Math.abs(box.height - viewport.height)) > 1;
      } }, { observation: "duplicate-title", locator: surface, measure: async () => {
        if (!await surface.isVisible()) return false;
        return surface.evaluate(root => {
          const title = root.querySelector('[data-acorn-dialog-title], [slot="header"] acorn-heading')?.textContent?.trim();
          return !!title && Array.from(root.querySelectorAll("[data-acorn-prepared-card-header] acorn-heading, [data-document-identity], article[data-media-kind] :is([data-acorn-media-info], acorn-surface-header acorn-heading) :is(h2,h3), [data-acorn-dialog-body] acorn-surface-header [slot=heading] acorn-heading"))
            .some(heading => heading.checkVisibility({ visibilityProperty: true }) && heading.textContent?.trim() === title);
        });
      } }]);
    },
    async "timeline-events"({ timeline, events }) {
      let mismatch: boolean | null = false;
      await step("timeline-events", "Compare ordered event markers and status with the source", async () => {
        mismatch = await timeline.evaluate((root, expected) => {
          if (!root.checkVisibility() || !expected.length) return null;
          const rows = Array.from(root.querySelectorAll("[data-acorn-milestone-row]"));
          return rows.length !== expected.length || rows.some((row, index) => {
            const event = expected[index]!;
            const state = row.querySelector("[data-acorn-milestone-state]");
            const icons = row.querySelectorAll("[data-acorn-milestone-marker] svg");
            return row.querySelector("h3")?.textContent !== event.title ||
              (state?.textContent?.trim().toLowerCase() || null) !== event.status ||
              (event.status !== null && (!state?.checkVisibility() || state.getBoundingClientRect().width <= 1)) ||
              (event.status !== null && event.status !== "error" && state !== null &&
                (state.matches("acorn-badge") || getComputedStyle(state.firstElementChild ?? state).color !== getComputedStyle(row).color)) ||
              icons.length !== 1 || !icons[0]!.checkVisibility() || icons[0]!.getAttribute("data-acorn-icon") !== event.icon;
          });
        }, events, { timeout: 1000 }).catch(() => null);
      }, [{ observation: "incorrect-event", locator: timeline, measure: async () => mismatch }]);
    },
    async "artifact-empty-state"({ result, framed, label }) {
      let mismatch: boolean | null = false;
      await step("artifact-empty-state", "Inspect the completed empty result and its frame, heading and graphic", async () => {
        mismatch = await result.evaluate((root, { insideFrame, label }) => {
          const visible = (node: Element) => node.getClientRects().length > 0 && getComputedStyle(node).visibility === "visible";
          if (!visible(root)) return null;
          const states = root.matches("acorn-empty-state") ? [root] : Array.from(root.querySelectorAll("acorn-empty-state")).filter(visible);
          if (states.length !== 1) return true;
          const state = states[0]!;
          if ((state.getAttribute("variant") || "plain") !== (insideFrame ? "plain" : "panel")) return true;
          const shadow = state.shadowRoot;
          if (!shadow) return true;
          const headings = "h1,h2,h3,h4,h5,h6";
          const title = Array.from(shadow.querySelectorAll(headings)).concat(Array.from(state.querySelectorAll("[slot=heading],[slot=heading] *")))
            .find(el => el.matches(headings) && visible(el));
          if (!title?.textContent?.trim() || title.textContent.trim() === label?.trim()) return true;
          const range = document.createRange();
          range.selectNodeContents(title);
          const bounds = range.getBoundingClientRect();
          if (!bounds.width || bounds.left < -1 || bounds.right > document.documentElement.clientWidth + 1) return true;
          const graphic = shadow.querySelector("[data-graphic]");
          const frame = insideFrame && state.parentElement?.matches("[data-acorn-table-reader], [data-acorn-workbook]") ? state.parentElement : null;
          if (frame) {
            if (frame.matches("[data-acorn-workbook]") &&
                Array.from(frame.querySelectorAll("[data-acorn-workbook-summary] button")).some(visible)) return true;
            const box = frame.getBoundingClientRect();
            const style = getComputedStyle(frame);
            const top = graphic && visible(graphic) ? graphic.getBoundingClientRect().top : bounds.top;
            if (top <= box.top + parseFloat(style.borderTopWidth) || bounds.bottom >= box.bottom - parseFloat(style.borderBottomWidth)) return true;
          }
          if (graphic && visible(graphic)) {
            const box = graphic.getBoundingClientRect();
            for (const icon of Array.from(state.querySelectorAll("[slot=graphic], [slot=graphic] svg"))) {
              if (!visible(icon)) continue;
              const bounds = icon.getBoundingClientRect();
              if (bounds.width > box.width + 1 || bounds.height > box.height + 1) return true;
            }
          }
          return false;
        }, { insideFrame: framed, label }, { timeout: 1000 }).catch(() => null);
      }, [{ observation: "nonstandard-empty-state", locator: result, measure: async () => mismatch }]);
    },
    async "inline-sparkline"({ trend }) {
      let mismatch: boolean | null = false;
      await step("inline-sparkline", "Check that the inline sparkline has no visible text or controls", async () => {
        mismatch = await trend.evaluate(el => {
          const bounds = el.getBoundingClientRect();
          if (!bounds.width || !bounds.height) return null;
          const chart = el.querySelector(":scope > acorn-chart");
          return Math.abs(bounds.width - 44) > 0.5 || Math.abs(bounds.height - 14) > 0.5
            || !el.getAttribute("aria-label")?.trim() || el.children.length !== 1 || !!el.textContent?.trim()
            || !chart?.hasAttribute("inert") || getComputedStyle(el).pointerEvents !== "none"
            || el.hasAttribute("tabindex") || !!el.closest("button,a,[role=button],[title],acorn-source-citation");
        }, undefined, { timeout: 1000 }).catch(() => null);
      }, [{ observation: "extra-content-or-controls", locator: trend, measure: async () => mismatch }]);
    },
    async "citation-reader"({ reader }) {
      let invalid: boolean | null = false;
      await step("citation-reader", "Inspect the loaded source title and passage", async () => {
        invalid = await reader.evaluate(panel => {
          const title = panel.querySelector("h1,h2,h3,[role=heading]")?.textContent?.trim();
          const text = Array.from(panel.querySelectorAll("[data-acorn-structured-text],pre")).find(node => node.getBoundingClientRect().width);
          if (!title || !text) return null;
          const titles = Array.from(panel.querySelectorAll("*")).filter(node =>
            node.getBoundingClientRect().width && Array.from(node.childNodes).some(child => child.nodeType === 3 && child.textContent?.trim() === title));
          return titles.length > 1 || text.scrollWidth > text.clientWidth + 1;
        }, undefined, { timeout: 1000 }).catch(() => null);
      }, [{ observation: "invalid-passage", locator: reader, measure: async () => invalid }]);
    },
    async "inline-citation"({ citations, fileTypes }) {
      let mismatch: boolean | null = false;
      await step("inline-citation", "Compare inline source labels with their surrounding text", async () => {
        mismatch = await citations.evaluateAll((nodes, formats) => {
          if (!nodes.length || (formats && nodes.length !== formats.length)) return null;
          for (const [index, host] of nodes.entries()) {
            const trigger = host.querySelector("[data-acorn-source-trigger]");
            const label = trigger?.querySelector("[data-acorn-resource-reference-label]");
            if (!host.parentElement || !trigger || !label || !label.getBoundingClientRect().width) return null;
            if (formats && !host.hasAttribute("hide-icons")) {
              for (const owner of [trigger, host.querySelector("[data-acorn-source-header]")]) {
                const icon = owner?.querySelector("acorn-file-type");
                if ((icon?.getAttribute("type") ?? null) !== formats[index]) return true;
                if (icon && owner === trigger && !icon.getBoundingClientRect().width) return true;
              }
            }
            const name = host.querySelector("[data-acorn-source-name]")?.textContent?.trim();
            const title = host.querySelector("[data-acorn-source-title]");
            if (name && title?.getBoundingClientRect().width && name === title.textContent?.trim()) return true;
            const prose = getComputedStyle(host.parentElement), text = getComputedStyle(label), control = getComputedStyle(trigger);
            if (text.fontSize !== prose.fontSize || text.fontWeight !== prose.fontWeight || text.lineHeight !== prose.lineHeight
              || parseFloat(control.paddingInlineStart) || parseFloat(control.paddingInlineEnd)) return true;
            const marker = host.ownerDocument.createElement("span");
            marker.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline";
            const reference = marker.cloneNode() as HTMLElement;
            try {
              host.parentElement.insertBefore(reference, host);
              label.insertBefore(marker, label.firstChild);
              const offset = Math.abs(marker.getBoundingClientRect().top - reference.getBoundingClientRect().top);
              // A source can wrap as a unit onto the following line.
              const line = parseFloat(prose.lineHeight);
              if (offset > 1 && !(line > 0 && Math.abs(offset - line) <= 1)) return true;
            } finally {
              marker.remove();
              reference.remove();
            }
          }
          return false;
        }, fileTypes).catch(() => null);
      }, [{ observation: "misaligned-source", locator: citations, measure: async () => mismatch }]);
    },
    async "no-sparkles"({ surface }) {
      // Acorn also renders the Tabler path directly without a class or symbol name.
      const path = "M16 18a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m0 -12a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m-7 12a6 6 0 0 1 6 -6a6 6 0 0 1 -6 -6a6 6 0 0 1 -6 6a6 6 0 0 1 6 6";
      const icons = surface.locator([
        '.lucide-sparkles', '.icon-tabler-sparkles', '[data-icon="sparkles"]', '[data-lucide="sparkles"]',
        'svg use[href$="#sparkles"]', 'svg path[d="' + path + '"]'
      ].join(", ")).filter({ visible: true });
      let found: boolean | null = false;
      await step("no-sparkles", "Check for visible sparkle icons", async () => {
        found = await surface.first().isVisible() ? await icons.count() > 0 : null;
      }, [{
        observation: "sparkle-icon", locator: surface,
        measure: async () => found
      }]);
    },
    async "uniform-card-edges"({ cards }) {
      let accent: boolean | null = false;
      await step("uniform-card-edges", "Check both sides of every visible component for accent stripes", async () => {
        accent = await cards.evaluateAll(elements => {
          const targets = new Set<Element>(elements);
          let measured = false;
          const visible = (color: string) => color !== "transparent" && !/^rgba\(.*?, 0\)$/.test(color);
          function stripe(style: CSSStyleDeclaration) {
            const edge = (side: string) => {
              const width = parseFloat(style.getPropertyValue("border-" + side + "-width"));
              const color = style.getPropertyValue("border-" + side + "-color");
              return width && visible(color) ? width + " " + color : "";
            };
            const left = edge("left"), right = edge("right");
            // A one-pixel grid divider has no surrounding frame.
            if (left !== right && [left, right].some(side => side && side !== edge("top") && side !== edge("bottom")
              && (parseFloat(side) > 1 || !!(left && right)))) return true;
            return style.boxShadow.split(/,(?![^(]*\))/).some(shadow =>
              shadow.includes("inset") && visible(shadow.split(")")[0] + ")")
              && /(?:^| )-?[1-9]\d*(?:\.\d+)?px 0px 0px 0px(?: |$)/.test(shadow));
          }
          for (const el of targets) {
            for (const child of Array.from(el.children)) targets.add(child);
            if (el.shadowRoot) for (const child of Array.from(el.shadowRoot.children)) targets.add(child);
            if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
            const box = el.getBoundingClientRect();
            if (!box.width || !box.height) continue;
            measured = true;
            const paint = getComputedStyle(el);
            if (stripe(paint)) return true;
            if (!matchMedia("(forced-colors: active)").matches && el.matches("[data-acorn-artifact-card][data-selected], [data-pane][tabindex='-1']")) {
              const colors = [paint.borderTopWidth !== "0px" && paint.borderTopColor, paint.outlineStyle !== "none" && paint.outlineColor];
              if (colors.some(color => {
                const rgb = color && /^rgba?\((\d+), (\d+), (\d+)/.exec(color);
                return rgb && Number(rgb[3]) - Math.max(Number(rgb[1]), Number(rgb[2])) > 32;
              })) return true;
            }
            // The separator occupies its own track between panes, not an edge of either card.
            if (el.matches("[data-pane=primary] + [data-separator]:has(+ [data-pane=companion])")) continue;
            for (const pseudo of ["::before", "::after"]) {
              const style = getComputedStyle(el, pseudo);
              if (["none", "normal"].includes(style.content) || style.display === "none"
                || style.visibility !== "visible" || style.opacity === "0") continue;
              if (stripe(style)) return true;
              const width = parseFloat(style.width);
              if (style.position === "absolute" && width > 0 && width <= 6 && visible(style.backgroundColor)
                && (style.left === "0px" || style.right === "0px")
                && (parseFloat(style.height) >= box.height * 0.7 || (style.top === "0px" && style.bottom === "0px"))) return true;
            }
          }
          return measured ? false : null;
        });
      }, [{ observation: "accent-edge", locator: cards, measure: async () => accent }]);
    },
    async "no-horizontal-overflow"({ workspace, width = 360 }) {
      const overflows = () => workspace.evaluate(element => element.scrollWidth > element.clientWidth + 1, undefined, { timeout: 1000 }).catch(() => null);
      await withViewport(original => step("no-horizontal-overflow", `Render the surface ${width}px wide`, async () => {
        await page.setViewportSize({ width, height: original?.height ?? 800 });
      }, [{ observation: "workspace-horizontal-scroll", locator: workspace, measure: overflows, facts: { width } }]));
    },
    async "named-facts"({ facts, name }) {
      let named: boolean | null = false;
      let extra: boolean | null = false;
      const main = page.getByRole("main");
      await step("named-facts", "Inspect the accessible facts group and count main landmarks", async () => {
        if (!name.trim() || await facts.count() !== 1 || !await facts.isVisible()) {
          named = extra = null;
          return;
        }
        const options = { name, exact: true };
        const regions = page.getByRole("region", options).or(page.getByRole("group", options))
          .or(page.getByRole("complementary", options));
        named = await facts.and(regions).count() === 1;
        extra = await main.count() > 1;
      }, [
        { observation: "named-region", locator: facts, measure: async () => named },
        { observation: "extra-main", locator: main, measure: async () => extra }
      ]);
    },
    async "keyboard-section-navigation"({ link, heading, content }) {
      let presses = 0;
      const current = () => link.getAttribute("aria-current", { timeout: 1000 })
        .then(value => !!value && value !== "false").catch(() => null);
      const focus = page.locator(":focus");
      await step("keyboard-section-navigation", "Tab to another section and press Enter", async () => {
        presses = await tabTo(link);
        if (!presses) throw new Error("Section link was not reached by Tab.");
        await page.keyboard.press("Enter");
      }, [
        { observation: "heading", locator: heading, facts: () => ({ reachedByTab: presses > 0 }),
          measure: async () => heading.and(content.locator("*")).isVisible() },
        { observation: "current", locator: link, measure: current },
        { observation: "usable-focus", locator: content, measure: async () => {
          if (!presses) return false;
          return focus.and(link.or(content).or(content.locator("*"))).isVisible();
        } }
      ]);
    },
    async "settings-action-gap"({ field, action }) {
      if (!page.viewportSize()) throw new Error("Use a resizable Playwright viewport for settings-action-gap.");
      await withViewport(async () => {
        for (const [observation, width, height] of [["desktop-crowded", 1440, 900], ["phone-crowded", 390, 844]] as const) {
          let crowded: boolean | null = false;
          const facts: Facts = { width };
          await step("settings-action-gap", `Measure the settings action gap at ${width}px`, async () => {
            await page.setViewportSize({ width, height });
            await settle();
            crowded = null;
            if (await field.count() !== 1 || await action.count() !== 1 || !await field.isVisible() || !await action.isVisible()) return;
            const minimum = await action.evaluate(node => {
              const value = getComputedStyle(node).getPropertyValue("--acorn-space-sm").trim();
              const match = /^([0-9]*\.?[0-9]+)(px|rem)$/.exec(value);
              if (!match) return null;
              return Number(match[1]) * (match[2] === "rem" ? parseFloat(getComputedStyle(document.documentElement).fontSize) : 1);
            });
            const [a, b] = await Promise.all([field.boundingBox(), action.boundingBox()]);
            if (!a || !b || !minimum || !Number.isFinite(minimum) || minimum <= 0) return;
            const gap = Math.hypot(Math.max(0, a.x - b.x - b.width, b.x - a.x - a.width),
              Math.max(0, a.y - b.y - b.height, b.y - a.y - a.height));
            Object.assign(facts, { gap, minimum });
            crowded = gap < minimum;
          }, [{ observation, locator: action, facts, measure: async () => crowded }]);
        }
      });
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

  async function run<P extends CanonicalProbeId>(probe: P, targets: ProbeTargets[P]): Promise<void> {
    const definition = canonicalProbes[probe];
    if (!("primary" in definition)) {
      const helper = helpers[probe as keyof Targets] as (args: ProbeTargets[P]) => Promise<void>;
      await helper(targets);
      return;
    }
    const pair = targets as ProbeTargets[PairedId];
    const observed = new Map<string, ProbeObservation>();
    const collect = async <K extends keyof Targets>(part: K, args: Targets[K]) => {
      const scoped = createUiReviewCapture(page, "Scoped check", "detail");
      await createUiReviewProbes(scoped, settleMs).run(part, args as ProbeTargets[K]);
      for (const item of (await scoped.evidence()).observations) {
        if (item.probe?.id !== part || item.probe.version !== canonicalProbes[part].version) continue;
        observed.set(item.id, item);
      }
    };
    try {
      await collect(definition.primary, pair.primary);
      await pair.reset();
      await collect(definition.supplement, pair.supplement);
    } finally {
      // Overwrite every prior observation, including steps interrupted before measurement.
      for (const { observation, state } of definition.expect) {
        const item = observed.get(probeObservationId(definition.primary, observation))
          ?? observed.get(probeObservationId(definition.supplement, observation));
        await capture.record({
          id: probeObservationId(probe, observation), state, action: item?.action ?? "Incomplete paired check",
          target: item?.target ?? observation, before: item?.before ?? null, after: item?.after ?? null,
          probe: { id: probe, version: definition.version, facts: item?.probe?.facts ?? {} }
        });
      }
    }
  }
  return { run };
}

function describe(locator: Locator) {
  return locator.toString().slice(0, 200) || "locator";
}
