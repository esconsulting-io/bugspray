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
function completedSteps<K extends string>(...steps: K[]) {
  return steps.map(observation => ({ observation, state: "present", before: false, after: true } as const));
}

const individualProbes = {
  "list-controls-together": {
    version: 1,
    targets: {
      collection: "The region owning this list and its controls.",
      list: "The loaded list, grid or table below the controls.",
      search: "Search input locator and workflow support.",
      filters: "Filter launcher or filter group locator and workflow support.",
      add: "Add action locator and workflow support. Check the workflow independently of rendering."
    },
    expect: completedSteps("supported-controls", "above-list", "grouped")
  },
  "secondary-settings": {
    version: 1,
    targets: {
      toggle: "The same disclosure in both states.",
      settings: "Secondary controls revealed by the disclosure.",
      primary: "Frequent actions visible in both modes.",
      position: "Visible selection or position."
    },
    expect: completedSteps("initial", "expanded", "collapsed")
  },
  "submission-recovery": {
    version: 1,
    targets: {
      submit: "Submit on a disposable fixture.",
      write: "Isolated submission endpoint to intercept with 503.",
      region: "Affected task region.",
      notice: "Specific explanation for the uncertain outcome.",
      check: "Check the saved state.",
      read: "Expected scoped verification request.",
      response: "Fixture for the verification response.",
      result: "Visible verification result for the submitted object.",
      signals: "Retained selection or input values."
    },
    expect: completedSteps("explained", "verified", "no-repeat")
  },
  "pointer-opens-record": {
    version: 1,
    targets: {
      cell: "Noninteractive cell in the record row.",
      destination: "Heading unique to the expected record."
    },
    expect: completedSteps("opened")
  },
  "cancel-deletion": {
    version: 1,
    targets: {
      trigger: "Delete action on disposable data.",
      record: "Record identifier visible behind confirmation.",
      dialog: "Confirmation for this item.",
      cancel: "Cancel button inside the confirmation."
    },
    expect: completedSteps("pending", "retained")
  },
  "dismissal-focus-paths": {
    version: 1,
    targets: {
      reset: "Open the surface with a removed opener or a usable outside focus target.",
      surface: "Open surface.",
      heading: "Retained heading when the opener disappears.",
      outside: "Focusable workspace control outside the surface."
    },
    expect: [
      { observation: "fallback", state: "present", before: false, after: true },
      { observation: "outside", state: "present", before: false, after: true }
    ]
  },
  "validation-order": {
    version: 1,
    targets: {
      submit: "Submit invalid form.",
      field: "Initially collapsed field.",
      error: "Associated correction message."
    },
    expect: [
      { observation: "revealed", state: "present", before: false, after: true },
      { observation: "before-focus", state: "present", before: false, after: true }
    ]
  },
  "regional-overflow": {
    version: 1,
    targets: {
      workspace: "Workspace or panel containing the regions.",
      allowed: "Permitted horizontal scroll owners within this workspace.",
      wrap: "Long values that must actually wrap, or an empty array.",
      width: "Narrow viewport width."
    },
    expect: [
      { observation: "contained", state: "present", before: false, after: true },
      { observation: "wrapped", state: "present", before: false, after: true }
    ]
  },
  "independent-cell-effect": {
    version: 1,
    targets: {
      control: "Independent control within a cell.",
      effect: "Visible result specific to this control, initially absent.",
      destinations: "All record destinations or details, initially closed."
    },
    expect: [
      { observation: "effect", state: "present", before: false, after: true },
      { observation: "stationary", state: "present", before: false, after: true }
    ]
  },
  "draft-exit-decisions": {
    version: 1,
    targets: {
      reset: "Open a clean disposable editor for each exit.",
      field: "Editable field.",
      draft: "Disposable replacement text.",
      exits: "All supported dismissal, navigation or selection controls and Escape as applicable.",
      guard: "Decision, Keep editing and Discard controls.",
      reopen: "Reopen the same record after discarding."
    },
    expect: [
      { observation: "protected", state: "present", before: false, after: true },
      { observation: "kept", state: "present", before: false, after: true },
      { observation: "discarded", state: "present", before: false, after: true }
    ]
  },
  "scoped-read-retry": {
    version: 1,
    targets: {
      load: "Load the read under test.",
      request: "Exact request pattern to fail once.",
      region: "Owner of this read.",
      errors: "All error messages for the operation.",
      retry: "Retry action in this region.",
      empty: "Successful empty result in the region.",
      response: "Successful empty response for this operation.",
      retained: "Stable report or tab identities that must remain visible.",
      navigation: "Unaffected navigation controls that must remain reachable.",
      unrelated: "Other request patterns that must not repeat on retry."
    },
    expect: [
      { observation: "failed", state: "present", before: false, after: true },
      { observation: "scoped", state: "present", before: false, after: true },
      { observation: "retried", state: "present", before: false, after: true },
      { observation: "empty", state: "present", before: false, after: true }
    ]
  },
  "restored-result-set": {
    version: 1,
    targets: {
      search: "Search input.",
      remove: "Last filter removal control.",
      records: "All rendered result items in this controlled, unpaginated example.",
      attribute: "Attribute containing stable record IDs.",
      expected: "Complete expected unique IDs."
    },
    expect: [
      { observation: "query", state: "present", before: false, after: true },
      { observation: "results", state: "present", before: false, after: true }
    ]
  },
  "confirmation-decline": {
    version: 1,
    targets: {
      trigger: "Disposable destructive command.",
      dialog: "Decision dialog.",
      decline: "Safe choice inside the dialog.",
      signals: "Target and retained draft signals.",
      reversible: "Reversible draft removal action, row and possible confirmation."
    },
    expect: [
      { observation: "declined", state: "present", before: false, after: true },
      { observation: "reversible", state: "present", before: false, after: true }
    ]
  },
  "dialog-controls": {
    version: 1,
    targets: {
      reset: "Open the same clean ordinary dialog.",
      dialog: "Dialog container.",
      header: "Dialog header.",
      close: "Icon-only Close button.",
      name: "Expected accessible name.",
      icon: "Close icon inside the button.",
      footer: "Native footer when the dialog has a task.",
      commit: "Task action in the footer, when applicable."
    },
    expect: [
      { observation: "header", state: "present", before: false, after: true },
      { observation: "footer", state: "present", before: false, after: true },
      { observation: "escape", state: "present", before: false, after: true },
      { observation: "closed", state: "present", before: false, after: true }
    ]
  },
  "panel-commit-result": {
    version: 1,
    targets: {
      dialog: "Open action dialog.",
      commit: "Action completing the operation.",
      panel: "Panel specific to the open record.",
      row: "Row specific to the same record.",
      panelState: "Expected new status in the panel.",
      rowState: "Expected new status on the row.",
      search: "Retained list query.",
      scroller: "List scroll owner."
    },
    expect: [
      { observation: "closed", state: "present", before: false, after: true },
      { observation: "updated", state: "present", before: false, after: true },
      { observation: "context", state: "present", before: false, after: true }
    ]
  },
  "confirmation-content": {
    version: 1,
    targets: {
      trigger: "Action opening the decision.",
      dialog: "Confirmation dialog.",
      heading: "Heading with expected action and item.",
      consequence: "Visible consequence matching the operation.",
      footer: "Decision footer.",
      confirm: "Expected accessible name of the committing button.",
      safe: "Expected accessible name of the safe choice."
    },
    expect: [
      { observation: "decision", state: "present", before: false, after: true },
      { observation: "choices", state: "present", before: false, after: true }
    ]
  },
  "facts-match-object": {
    version: 1,
    targets: {
      switchObject: "Open another object from an already loaded one.",
      previous: "Visible facts specific to the original object.",
      loading: "Pending state of the new object.",
      error: "Failed state of the new object.",
      request: "New object read pattern to delay and fail."
    },
    expect: [
      { observation: "pending", state: "present", before: false, after: true },
      { observation: "failed", state: "present", before: false, after: true }
    ]
  },
  "preview-recovery": {
    version: 1,
    targets: {
      reset: "Restore the closed preview before each trial.",
      open: "Preview launcher.",
      pane: "Preview region.",
      run: "Run action within the ready pane.",
      load: "Load request pattern, progress, error, named retry, empty result and empty response.",
      execute: "Run request pattern, progress, error, named retry, empty result and empty response."
    },
    expect: [
      { observation: "load-progress", state: "present", before: false, after: true },
      { observation: "load-error", state: "present", before: false, after: true },
      { observation: "load-retry", state: "present", before: false, after: true },
      { observation: "run-progress", state: "present", before: false, after: true },
      { observation: "run-error", state: "present", before: false, after: true },
      { observation: "run-retry", state: "present", before: false, after: true }
    ]
  },
  "preview-isolation": {
    version: 1,
    targets: {
      reset: "Arrange the first resource with preview closed.",
      open: "Open the preview.",
      pane: "Preview container.",
      close: "Close preview.",
      run: "Start a disposable preview trial.",
      resource: "Authoritative resource signals including its revision.",
      switchObject: "Switch to another resource.",
      second: "Second resource identity.",
      late: "Output unique to the delayed run.",
      request: "Request to delay.",
      response: "Response containing that unique output.",
      shared: "If preview can change shared data, the named command, expected name and confirmation or immediate policy. Otherwise null.",
      controls: "All shared mutation controls, including disabled actions."
    },
    expect: [
      { observation: "unchanged", state: "present", before: false, after: true },
      { observation: "after-switch", state: "present", before: false, after: true },
      { observation: "after-close", state: "present", before: false, after: true },
      { observation: "shared-action", state: "present", before: false, after: true }
    ]
  },
  "section-link-and-history": {
    version: 1,
    targets: {
      first: "Direct section URL, link and heading.",
      second: "Another section URL, link and heading on the same object.",
      object: "Visible identity specific to the intended object.",
      parent: "Breadcrumb link, expected parent URL and destination heading."
    },
    expect: [
      { observation: "direct", state: "present", before: false, after: true },
      { observation: "reload", state: "present", before: false, after: true },
      { observation: "switch", state: "present", before: false, after: true },
      { observation: "back", state: "present", before: false, after: true },
      { observation: "forward", state: "present", before: false, after: true },
      { observation: "parent", state: "present", before: false, after: true }
    ]
  },
  "retain-drafts-when-switching": {
    version: 1,
    targets: {
      field: "Visible editable text field.",
      draft: "A distinct disposable edit.",
      object: "Current object identity.",
      away: "Link and heading of the second section.",
      back: "Link and heading of the original section.",
      guard: "When a switch risks losing work, the confirmation and Keep editing button."
    },
    expect: [
      { observation: "edited", state: "present", before: false, after: true },
      { observation: "protected", state: "present", before: false, after: true }
    ]
  },
  "guard-departure-with-unsaved-work": {
    version: 1,
    targets: {
      reset: "Arrange a disposable clean editor with its previous history entry before each trial.",
      field: "Text field in the current editor.",
      draft: "Disposable replacement value.",
      parent: "Parent link and expected destination.",
      history: "Expected destination of Back.",
      guard: "Confirmation with Keep editing and Discard controls.",
      save: "Save button, request pattern and confirmation response fixture, or null for a decision without Save.",
      reopen: "Reopen the same record from the destination to verify the stored value."
    },
    expect: [
      { observation: "parent-keep", state: "present", before: false, after: true },
      { observation: "parent-discard", state: "present", before: false, after: true },
      { observation: "parent-save", state: "present", before: false, after: true },
      { observation: "history-keep", state: "present", before: false, after: true },
      { observation: "history-discard", state: "present", before: false, after: true },
      { observation: "history-save", state: "present", before: false, after: true }
    ]
  },
  "restore-directory-context": {
    version: 1,
    targets: {
      launcher: "Record in the arranged directory.",
      object: "Expected object heading.",
      back: "Return to the directory.",
      signals: "Visible search or sort state and corresponding results.",
      scroller: "Directory scroll owner."
    },
    expect: [
      { observation: "opened", state: "present", before: false, after: true },
      { observation: "restored", state: "present", before: false, after: true }
    ]
  },
  "preview-returns-context": {
    version: 1,
    targets: {
      launcher: "Preview action.",
      pane: "Preview container.",
      entry: "Expected initial focus target inside the pane.",
      close: "Visible Close or Back inside the pane.",
      selection: "Selected record identity.",
      draft: "Text field with unsaved input."
    },
    expect: [
      { observation: "entered", state: "present", before: false, after: true },
      { observation: "returned", state: "present", before: false, after: true },
      { observation: "retained", state: "present", before: false, after: true }
    ]
  },
  "preview-stale-output": {
    version: 1,
    targets: {
      input: "Editable query field.",
      changed: "Second query, distinct from the first.",
      run: "Preview action.",
      previous: "First query result.",
      next: "Distinct second result.",
      region: "Output region containing results and notice.",
      notice: "Explicit earlier-input notice, located by its text."
    },
    expect: [
      { observation: "initial", state: "present", before: false, after: true },
      { observation: "stale", state: "present", before: false, after: true },
      { observation: "current", state: "present", before: false, after: true }
    ]
  },
  "preserve-work": {
    version: 2,
    targets: {
      toggle: "Collapsed ActionBar disclosure.",
      settings: "Settings region revealed in detailed mode.",
      signals: "Object, position, preferences and running-state signals visible in both modes.",
      advancing: "Set true for active numeric playback. Also run separately paused with a fixed position."
    },
    expect: [
      { observation: "expanded", state: "present", before: false, after: true },
      { observation: "collapsed", state: "present", before: false, after: true }
    ]
  },
  "companion-context": {
    version: 2,
    targets: {
      open: "Action opening related evidence.",
      primary: "Primary pane.",
      companion: "Evidence pane.",
      back: "Return control inside the companion.",
      object: "Object identifier visible in both contexts.",
      signals: "Primary pane position, selection and settings to compare on return."
    },
    expect: [
      { observation: "opened", state: "present", before: false, after: true },
      { observation: "returned", state: "present", before: false, after: true }
    ]
  },
  "named-facts": {
    version: 1,
    targets: { facts: "Visible facts region or group.", name: "Expected accessible name of the facts region." },
    expect: [
      { observation: "named-region", state: "present", before: false, after: true },
      { observation: "extra-main", state: "present", before: false, after: false }
    ]
  },
  "keyboard-section-navigation": {
    version: 1,
    targets: {
      link: "A section link that is not current yet.",
      heading: "The destination section heading, scoped to the expected object and section.",
      content: "Content area of that same section."
    },
    expect: [
      { observation: "heading", state: "visible", before: false, after: true },
      { observation: "current", state: "present", before: false, after: true },
      { observation: "usable-focus", state: "present", before: false, after: true }
    ]
  },
  "return-preserves-context": {
    version: 1,
    targets: {
      launcher: "Opens detail from the retained workspace.", detail: "The destination for that specific record.",
      dismiss: "Close or Back control in the detail.",
      signals: "Visible nonempty values to compare on return, such as search, selected option, record identifier and draft.",
      scroller: "The collection viewport, already scrolled away from its origin."
    },
    expect: [
      { observation: "detail-opened", state: "visible", before: false, after: true },
      { observation: "detail-dismissed", state: "visible", before: true, after: false },
      { observation: "context-restored", state: "present", before: true, after: true }
    ]
  },
  "select-visible-labels": {
    version: 1,
    targets: { controls: "All visible native selects or combobox controls in one group, including each side of a comparison." },
    expect: [{ observation: "missing-or-duplicate-label", state: "present", before: false, after: false }]
  },
  "row-roles-aligned": {
    version: 1,
    targets: {
      values: "At least two visible content elements, one per row for the same role. Target the ink or icon wrapper, not the full cell.",
      edge: "Logical start (default) or end. Include long, missing and alternative values."
    },
    expect: [{ observation: "misaligned-edges", state: "present", before: false, after: false }]
  },
  "invalid-field-revealed": {
    version: 1,
    targets: { submit: "Submit control on an invalid draft.", field: "The first invalid input, initially collapsed.", error: "Its correction message." },
    expect: [
      { observation: "invalid-field", state: "visible", before: false, after: true },
      { observation: "field-focus", state: "focused", before: false, after: true },
      { observation: "field-error", state: "visible", before: false, after: true }
    ]
  },
  "dismissal-guards-draft": {
    version: 1,
    targets: {
      reset: "Prepare the same disposable dirty draft before each path.",
      field: "Focused editor with unsaved text.", close: "The surface Close button.", confirmation: "The discard decision."
    },
    expect: [
      { observation: "discard-confirmation-on-escape", state: "visible", before: false, after: true },
      { observation: "discard-confirmation-on-close", state: "visible", before: false, after: true }
    ]
  },
  "focus-indicator-visible": {
    version: 4,
    targets: { control: "One initially unfocused keyboard stop.", ring: "Control or its visible focus wrapper. Check Acorn for a changed background without focus outlines, shadows or underlines. Keep Email Thread recipients transparent and change the chevron weight instead. Respect forced colors." },
    expect: [{ observation: "focus-indicator", state: "visible", before: false, after: true }]
  },
  "pending-action-blocks-repeat": {
    version: 1,
    targets: {
      control: "Initially enabled submit button in a disposable fixture.",
      name: "Expected accessible button name throughout submission.",
      request: "Exact URL pattern for the commit request. The probe intercepts and aborts it. Use only synthetic, isolated data."
    },
    expect: [
      { observation: "duplicate-request", state: "present", before: false, after: false },
      { observation: "action-name", state: "present", before: true, after: true },
      { observation: "pending-disabled", state: "disabled", before: false, after: true }
    ]
  },
  "actions-reachable-short-host": {
    version: 4,
    targets: {
      host: "The panel, drawer or dialog to check. The helper shortens the window; the host's content must then overflow.",
      controls: "First and last body controls and all enabled header and footer actions, in the host.",
      height: "Optional short window height in CSS pixels (default 192)."
    },
    expect: [{ observation: "unreachable-control", state: "present", before: false, after: false }]
  },
  "remove-last-filter": {
    version: 1,
    targets: {
      remove: "Remove button of the last applied filter in a no-match state.",
      noMatches: "Filtered empty result.", record: "Record restored after clearing the filter.", search: "Search input with a nonempty query."
    },
    expect: [
      { observation: "matches-restored", state: "visible", before: false, after: true },
      { observation: "no-matches", state: "visible", before: true, after: false },
      { observation: "query-preserved", state: "present", before: true, after: true },
      { observation: "remove-filter", state: "visible", before: true, after: false }
    ]
  },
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
  "tab-content-gap": {
    version: 1,
    targets: { tabs: "The visible underlined tab list.", content: "First visible text block or frame in the active panel at scroll start, excluding padded containers." },
    expect: [{ observation: "crowded", state: "present", before: false, after: false }]
  },
  "card-title-layout": {
    version: 1,
    targets: { title: "The visible primary title text element.", content: "The first body label or text sharing its logical start edge." },
    expect: [
      { observation: "extra-inset", state: "present", before: false, after: false },
      { observation: "clipped-title", state: "present", before: false, after: false }
    ]
  },
  "structured-loading": {
    version: 1,
    targets: { artifact: "One structured artifact body awaiting content.", shape: "Expected layout: meetings, list or document." },
    expect: [{ observation: "incorrect-skeleton", state: "present", before: false, after: false }]
  },
  "visualization-loading": {
    version: 1,
    targets: { artifact: "One data visualization body awaiting content.", shape: "Expected layout: chart, map, sparkline or kpi." },
    expect: [{ observation: "incorrect-skeleton", state: "present", before: false, after: false }]
  },
  "tabular-loading": {
    version: 1,
    targets: { artifact: "One tabular artifact body awaiting content.", shape: "Expected layout: table." },
    expect: [{ observation: "incorrect-skeleton", state: "present", before: false, after: false }]
  },
  "audio-loading": {
    version: 1,
    targets: { artifact: "One audio artifact body awaiting content.", shape: "Expected layout: audio or audio-player." },
    expect: [{ observation: "incorrect-skeleton", state: "present", before: false, after: false }]
  },
  "artifact-refresh": {
    version: 1,
    targets: { artifact: "Artifact body.", content: "A visible part of the current result.", refresh: "Start and hold an update." },
    expect: [{ observation: "lost-content", state: "present", before: false, after: false }]
  },
  "artifact-action": {
    version: 1,
    targets: { artifact: "Artifact surface.", control: "The initiating button.", run: "Start and hold the action." },
    expect: [{ observation: "local-progress", state: "present", before: false, after: true }]
  },
  "balanced-block-spacing": {
    version: 1,
    targets: { container: "Padded body at scroll start.", block: "First visible framed block.", next: "Following content frame." },
    expect: [{ observation: "uneven-gaps", state: "present", before: false, after: false }]
  },
  "query-table": {
    version: 1,
    targets: { artifact: "Whole query panel with title and populated results.", columns: "Number of fields returned by the query." },
    expect: [{ observation: "broken-layout", state: "present", before: false, after: false }]
  },
  "report-navigation": {
    version: 1,
    targets: { report: "Visible standalone report.", headings: "Expected nonempty section labels in order.", citations: "Number of visible inline citations.", sources: "Number of distinct web destinations." },
    expect: [{ observation: "broken-report", state: "present", before: false, after: false }]
  },
  "artifact-recovery": {
    version: 6,
    targets: { artifact: "Failed artifact surface.", retryable: "Whether the read can be repeated safely.", recovered: "Optional fresh content to verify after pressing Try again with Enter without losing keyboard focus.", retained: "Optional last usable content that must remain visible on a failed refresh." },
    expect: [{ observation: "bad-recovery", state: "present", before: false, after: false }]
  },
  "visual-generation": {
    version: 1,
    targets: { artifact: "One generating visual artifact body including any sibling indicators." },
    expect: [
      { observation: "conflicting-loader", state: "present", before: false, after: false },
      { observation: "unsafe-presentation", state: "present", before: false, after: false }
    ]
  },
  "artifact-divider": {
    version: 1,
    targets: { chat: "Visible conversation panel inside the inbox.", artifact: "Adjacent visible artifact sidebar." },
    expect: [{ observation: "extra-frame", state: "present", before: false, after: false }]
  },
  "artifact-transcript": {
    version: 7,
    targets: { artifact: "Visible thread reader.", messages: "Ordered messages with sender title, date, description, attachments, reactions and replies. Check collapsed and expanded views, including file width, visible emoji counts and participant avatars, counts and a separate thread with the original message. Supply attachment mimeType to check automatic photos and compact documents, or expanded for intentional toggles. Check matching row backgrounds and independent scrolling." },
    expect: [{ observation: "unclear-message", state: "present", before: false, after: false }]
  },
  "email-thread": {
    version: 3,
    targets: { thread: "Visible Acorn email reader with at least one message. Also run with a file preview open." },
    expect: [{ observation: "unclear-email", state: "present", before: false, after: false }]
  },
  "saved-file": {
    version: 1,
    targets: { artifact: "Complete Saved File surface including its header.", state: "Expected document state, such as loading or ready." },
    expect: [{ observation: "inconsistent-reader", state: "present", before: false, after: false }]
  },
  "artifact-controls": {
    version: 6,
    targets: { artifact: "A ready inline artifact or open sidebar including its reader and controls.", expand: "Its expand or collapse button.", download: "Inline only, the whole artifact download control.", placement: "inline, sidebar or expanded" },
    expect: [{ observation: "incorrect-controls", state: "present", before: false, after: false }]
  },
  "artifact-expansion": {
    version: 7,
    targets: { opener: "The ready artifact's expand button.", surface: "The fullscreen dialog or sidebar panel.", split: "For sidebar expansion only, the containing split layout.", navigation: "When available, repeat with the contents trigger and a later section destination to check bounds after navigation." },
    expect: [{ observation: "wrong-size", state: "present", before: false, after: false }, { observation: "duplicate-title", state: "present", before: false, after: false }]
  },
  "timeline-events": {
    version: 2,
    targets: { timeline: "Visible Acorn milestones body.", events: "Ordered source titles, explicit status or null and expected Tabler marker names." },
    expect: [{ observation: "incorrect-event", state: "present", before: false, after: false }]
  },
  "artifact-empty-state": {
    version: 3,
    targets: { label: "Original section label when supplied, to distinguish it from an empty heading.", result: "Visible empty artifact body or its EmptyState.", framed: "True when the result already sits inside a card or panel." },
    expect: [{ observation: "nonstandard-empty-state", state: "present", before: false, after: false }]
  },
  "inline-sparkline": {
    version: 1,
    targets: { trend: "One visible inline sparkline wrapper in a sentence." },
    expect: [{ observation: "extra-content-or-controls", state: "present", before: false, after: false }]
  },
  "citation-reader": {
    version: 1,
    targets: { reader: "Visible citation panel containing the title and loaded passage." },
    expect: [{ observation: "invalid-passage", state: "present", before: false, after: false }]
  },
  "inline-citation": {
    version: 2,
    targets: { citations: "Visible inline citation hosts with source labels, including web links and document buttons.", fileTypes: "Expected file type for each citation in order. Use null for a website or an unknown format." },
    expect: [{ observation: "misaligned-source", state: "present", before: false, after: false }]
  },
  "no-sparkles": {
    version: 1,
    targets: { surface: "Visible product surface including headers, controls and empty states." },
    expect: [{ observation: "sparkle-icon", state: "present", before: false, after: false }]
  },
  "uniform-card-edges": {
    version: 3,
    targets: { cards: "Visible screen or component roots. Check every nested component and state, including highlighted and selected items." },
    expect: [{ observation: "accent-edge", state: "present", before: false, after: false }]
  },
  "no-horizontal-overflow": {
    version: 1,
    targets: { workspace: "The workspace or surface host that must not scroll sideways.", width: "Optional narrow viewport width in CSS pixels (default 360)." },
    expect: [{ observation: "workspace-horizontal-scroll", state: "present", before: false, after: false }]
  },
  "settings-action-gap": {
    version: 1,
    targets: {
      field: "Nearest visible field in the settings section, excluding integrated controls.",
      action: "One standalone action in that section. Include disabled actions in separate runs."
    },
    expect: [
      { observation: "desktop-crowded", state: "present", before: false, after: false },
      { observation: "phone-crowded", state: "present", before: false, after: false }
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

function pair<A extends keyof typeof individualProbes, B extends keyof typeof individualProbes>(primary: A, supplement: B) {
  const original = individualProbes[primary], extra = individualProbes[supplement];
  const expect: readonly CanonicalExpectation[] = [...original.expect, ...extra.expect];
  if (new Set(expect.map(item => item.observation)).size !== expect.length || expect.length > 6) {
    throw new Error(`Incompatible probe observations in ${primary} + ${supplement}`);
  }
  // Both methods contribute to the stamp. A revision of either invalidates old observations.
  if (extra.version >= 1000) throw new Error("Supplement version is outside the paired version range.");
  return {
    version: original.version * 1000 + extra.version,
    primary, supplement,
    targets: {
      primary: `Targets for ${primary}: ${Object.keys(original.targets).join(", ")}.`,
      reset: "Restore the same subject and starting state for the supplemental check.",
      supplement: `Targets for ${supplement}: ${Object.keys(extra.targets).join(", ")}.`
    },
    expect
  } as const;
}

export const canonicalProbes = {
  ...individualProbes,
  "focus-on-dismissal": pair("dismiss-returns-focus", "dismissal-focus-paths"),
  "invalid-field-focus-order": pair("invalid-field-revealed", "validation-order"),
  "contained-horizontal-scroll": pair("no-horizontal-overflow", "regional-overflow"),
  "row-and-cell-actions": pair("row-opens-record", "independent-cell-effect"),
  "protected-draft-exits": pair("dismissal-guards-draft", "draft-exit-decisions"),
  "read-error-and-retry": pair("failed-load-shows-error", "scoped-read-retry"),
  "complete-filter-reset": pair("remove-last-filter", "restored-result-set"),
  "destructive-and-reversible": pair("destructive-opens-confirmation", "confirmation-decline"),
  "single-dialog-dismissal": pair("redundant-dismissal-controls", "dialog-controls"),
  "commit-preserves-context": pair("return-preserves-context", "panel-commit-result"),
  "named-confirmation": pair("destructive-opens-confirmation", "confirmation-content"),
} as const;

export type CanonicalProbeId = keyof typeof canonicalProbes;
export const isCanonicalProbe = (id: string): id is CanonicalProbeId => Object.hasOwn(canonicalProbes, id);
/** Observation IDs a canonical helper emits are namespaced by probe so several probes share one bundle. */
export const probeObservationId = (probe: string, observation: string) => `${probe}.${observation}`;
