/**
 * Zod-free on purpose: this file and `apps/server/src/ui-review-probes.ts` are transpiled into the plugin's
 * `plugins/bugspray/skills/review-ui-before-push/probes/bugspray-probes.mjs` (`pnpm build:plugin-probes`), so a consuming repository runs the
 * exact helper the server verifies against. Keep it free of runtime imports.
 */
export type CanonicalExpectation = { observation: string; state: "visible" | "focused" | "disabled" | "present"; before: boolean; after: boolean };

/**
 * Canonical probes Bugspray ships as Playwright helpers (`apps/server/src/ui-review-probes.ts`, published to the plugin as
 * `plugins/bugspray/skills/review-ui-before-push/probes/bugspray-probes.mjs`). The catalog lives in
 * shared code so the server can verify a stamped observation against the same definition the helper
 * ran. Bump `version` whenever a helper's measurement changes; the server accepts listed versions only.
 */
export const canonicalProbes = {
  "row-opens-record": {
    version: 1,
    targets: {
      cell: "A noninteractive cell in the actionable row (not the name link).",
      destination: "A locator unique to the expected record's detail view.",
      keyboardTarget: "The row or opening control that should receive Tab focus.",
      cellControl: "An independent control inside a cell of another row (e.g. a switch); activating it must not open the record.",
      reset: "Callback returning to the collection between the three measurements (navigation only, no measurement)."
    },
    expect: [
      { observation: "record-detail", state: "visible", before: false, after: true },
      { observation: "record-detail-via-keyboard", state: "visible", before: false, after: true },
      { observation: "record-detail-from-cell-control", state: "visible", before: false, after: false }
    ]
  },
  "keyboard-opens-record": {
    version: 1,
    targets: { keyboardTarget: "The row or opening control that should receive Tab focus.", destination: "A locator unique to the expected record's detail view." },
    expect: [{ observation: "record-detail-via-keyboard", state: "visible", before: false, after: true }]
  },
  "destructive-opens-confirmation": {
    version: 1,
    targets: {
      trigger: "The destructive control (e.g. the Delete button for one record).",
      confirmation: "The confirmation dialog that should appear.",
      targetRecord: "The record the action would remove; it must still exist while confirmation is open."
    },
    expect: [
      { observation: "confirm-dialog", state: "visible", before: false, after: true },
      { observation: "target-record", state: "present", before: true, after: true }
    ]
  },
  "dialog-restores-focus": {
    version: 1,
    targets: { launcher: "The control that opens the dialog.", dialog: "The dialog.", dismiss: "The control that closes it, or \"Escape\"." },
    expect: [
      { observation: "dialog", state: "visible", before: true, after: false },
      { observation: "launcher", state: "focused", before: false, after: true }
    ]
  },
  // The Acorn manifest's name for the focus-return probe: same helper, launcher focus only.
  "dismiss-returns-focus": {
    version: 1,
    targets: { launcher: "The control that opens the surface.", dialog: "The dialog, drawer or panel.", dismiss: "The control that closes it, or \"Escape\"." },
    expect: [{ observation: "launcher", state: "focused", before: false, after: true }]
  },
  "redundant-dismissal-controls": {
    version: 1,
    targets: {
      surface: "The single owning dialog, drawer or panel.",
      close: "Its designated dismissal control.",
      actions: "Locators for the other visible peer action controls on that same surface, including any that save, discard or cancel work. Use an empty array if Close has no peers.",
      effects: "Locators for observable consequences, such as draft value, saved value and operation status. At least one must be readable before and after clicking Close; together they must cover the meaningful effects of the actions.",
      reset: "Callback that restores and opens the same disposable fixture before each action, with the same unsaved draft or pending work when applicable. Arrange state only."
    },
    expect: [{ observation: "duplicate-dismissal", state: "present", before: false, after: false }]
  },
  "failed-load-shows-error": {
    version: 1,
    targets: {
      failRequest: "URL glob or RegExp for the region's data request; the helper aborts it while the region loads.",
      load: "Callback that loads or reloads the region (navigation only, no measurement).",
      errorState: "The error message (with its retry control) the region should show.",
      emptyState: "The empty state that must not appear when loading failed."
    },
    expect: [
      { observation: "error-state-with-retry", state: "visible", before: false, after: true },
      { observation: "empty-state", state: "visible", before: false, after: false }
    ]
  },
  "no-horizontal-overflow": {
    version: 1,
    targets: { workspace: "The workspace or surface host that must not scroll sideways.", width: "Optional narrow viewport width in CSS pixels (default 360)." },
    expect: [{ observation: "workspace-horizontal-scroll", state: "present", before: false, after: false }]
  },
  "settings-action-gap": {
    version: 1,
    targets: {
      field: "The rendered input, textarea or picker closest to the standalone settings action. Use one visible control.",
      action: "The nearest visible button in the standalone settings action group. Exclude integrated control buttons."
    },
    expect: [
      { observation: "desktop-clearance", state: "present", before: false, after: true },
      { observation: "mobile-clearance", state: "present", before: false, after: true }
    ]
  },
  "drawer-header-scroll-fade": {
    version: 2,
    targets: {
      header: "The header container of one open Acorn drawer.",
      scroller: "The drawer body's visible vertical scroll viewport, including a nested viewport when it owns scrolling."
    },
    expect: [
      { observation: "fade-after-scroll", state: "visible", before: false, after: true },
      { observation: "fade-after-return-to-top", state: "visible", before: true, after: false }
    ]
  },
  "disabled-when-unavailable": {
    version: 1,
    targets: { control: "The control whose action becomes unavailable.", makeUnavailable: "An arrangement callback that puts the app in the unavailable state (no measurement)." },
    expect: [{ observation: "control-disabled", state: "disabled", before: false, after: true }]
  }
} as const satisfies Record<string, { version: number; targets: Record<string, string>; expect: readonly CanonicalExpectation[] }>;

export type CanonicalProbeId = keyof typeof canonicalProbes;
export const isCanonicalProbe = (id: string): id is CanonicalProbeId => Object.hasOwn(canonicalProbes, id);
/** Observation IDs a canonical helper emits are namespaced by probe so several probes share one bundle. */
export const probeObservationId = (probe: string, observation: string) => `${probe}.${observation}`;
