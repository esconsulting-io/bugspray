import { type BlueprintContent, type BlueprintKind, type ChecklistPoint, type BlueprintExample } from "../../shared/blueprints.js";
import type { CanonicalProbeId } from "../../shared/canonical-probes.js";

/**
 * The starter blueprint library and the "start from scratch" templates, written from the page and section pattern
 * guide in plain language for product people.
 *
 * Seeding: the server publishes `starterLibrary()` as revision 1 under the IDs `starterBlueprintId(content.name)`
 * gives (`bp_starter-<slug of the name>`). Starter alternatives already point at those IDs, so seeding must use them;
 * `starterBlueprints()` returns each starter with its ID. Renaming a starter changes its ID, so keep names stable.
 */

/** `bp_starter-` + the name lowercased, each run of other characters turned into "-", trimmed, at most 40 characters. */
export function starterBlueprintId(name: string) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  return `bp_starter-${slug}`;
}

/**
 * Interaction points Bugspray can verify with a canonical probe helper, by checklist point ID. Starter and scratch
 * points use only these IDs for interaction checks; the checker (`blueprint-check.ts`) reads the map.
 */
export const starterInteractionProbes = {
  "open-with-keyboard": "keyboard-opens-record",
  "focus-returns-to-list": "dismiss-returns-focus",
  "whole-row-opens": "row-opens-record",
  "delete-confirms": "destructive-opens-confirmation",
  "popup-focus-returns": "dialog-restores-focus",
  "load-error": "failed-load-shows-error",
  "no-overflow": "no-horizontal-overflow",
  "next-disabled": "disabled-when-unavailable"
} as const satisfies Record<string, CanonicalProbeId>;
type InteractionPointId = keyof typeof starterInteractionProbes;

const NAMES = {
  sidePanel: "List with side panel",
  inline: "List with details in the row",
  fullPage: "List that opens a full page",
  popup: "List with a popup",
  settings: "Settings page with split sections",
  tabs: "Page with tabs",
  sideMenu: "Long page with a side menu",
  editor: "Editor with preview",
  comparison: "Side-by-side comparison",
  steps: "Step-by-step flow",
  branching: "Step-by-step flow with branches"
} as const;

// ── Shared points ───────────────────────────────────────────────────────────

const screenshot = (id: string, text: string, required = true): ChecklistPoint => ({ id, text, method: "screenshot", required });
const wording = (id: string, text: string, required = true): ChecklistPoint => ({ id, text, method: "wording", required });
const phone = (id: string, text: string, required = true): ChecklistPoint => ({ id, text, method: "phone", required });
const interaction = (id: InteractionPointId, text: string, required = false): ChecklistPoint => ({ id, text, method: "interaction", required });

const openWithKeyboard = (text = "You can open an item with the keyboard alone (Tab to it, then Enter).") => interaction("open-with-keyboard", text);
const deleteConfirms = interaction("delete-confirms", "Deleting an item asks you to confirm first, and the item stays until you do.");
const loadError = interaction("load-error", "If a section fails to load, it shows an error with a Try again button instead of looking empty.");
const noOverflow = (text = "At a narrow width the page itself doesn't scroll sideways.") => interaction("no-overflow", text);
const nextDisabled = interaction("next-disabled", "The Next button can't be pressed until the step's required answers are filled in.");

const example = (id: string, verdict: BlueprintExample["verdict"], template: Extract<BlueprintExample["image"], { type: "sketch" }>["template"],
  caption: string, pointId?: string): BlueprintExample => ({ id, verdict, caption, image: { type: "sketch", template }, ...(pointId ? { pointId } : {}) });

const alternative = (when: string, name: string) => ({ when, blueprintId: starterBlueprintId(name) });

// ── The library ─────────────────────────────────────────────────────────────

const library: BlueprintContent[] = [
  {
    name: NAMES.sidePanel,
    kind: "list",
    useWhen: "Use this when people work through many items one after another and need the list in view while they look at the open one.",
    examples: [
      example("side-panel-done-right", "do", "list-side-panel", "The list stays put on the left; the open item is highlighted and its details sit beside it.", "list-stays-visible"),
      example("replaces-the-list", "avoid", "list-full-page", "Opening an item replaces the list, so people lose their place every time they move to the next one."),
      example("popup-covers-list", "avoid", "list-popup", "A popup covers the list, so people can't see which item comes next.")
    ],
    checklist: [
      screenshot("list-stays-visible", "The list stays on screen beside the open item's details."),
      screenshot("open-item-highlighted", "The open item is highlighted in the list, so you can tell which one the panel shows."),
      screenshot("panel-names-item", "The side panel's heading names the open item."),
      screenshot("panel-has-close", "The side panel has a visible way to close it."),
      screenshot("actions-with-item", "Buttons that change the open item sit in the side panel, not in the page header.", false),
      phone("phone-details-view", "At phone size the details take the whole screen, still name the item, and have a clear way back to the list."),
      interaction("focus-returns-to-list", "Closing the side panel puts keyboard focus back on the item you had open.", true),
      openWithKeyboard()
    ],
    alternatives: [
      alternative("Each item's details are only a few lines and belong to that one row", NAMES.inline),
      alternative("An item has several topics or lots of editing and needs its own page", NAMES.fullPage),
      alternative("The task is one small, quick edit that returns to the same row", NAMES.popup)
    ]
  },
  {
    name: NAMES.inline,
    kind: "list",
    useWhen: "Use this when each item's details are short, belong to that one row, and people only look at them now and then.",
    examples: [
      example("details-under-row", "do", "list-inline", "The fee calculation opens right under its transaction; the rest of the list stays in order.", "details-under-row"),
      example("panel-for-two-lines", "avoid", "list-side-panel", "A side panel for two lines of detail takes space from the list for no gain.")
    ],
    checklist: [
      screenshot("details-under-row", "The details open directly under the row they belong to."),
      screenshot("details-stay-short", "The opened details are short (a few lines or a small table), not a whole page of topics."),
      screenshot("row-shows-open", "The opened row looks open (for example its arrow points down), and closed rows look closed."),
      screenshot("rest-of-list-intact", "The rows after the opened one keep their order and stay readable.", false),
      phone("phone-details-in-row", "At phone size the opened details still sit under their row and nothing is cut off."),
      openWithKeyboard("You can open a row's details with the keyboard alone (Tab to it, then Enter).")
    ],
    alternatives: [
      alternative("People go through many items one after another and the details are longer", NAMES.sidePanel),
      alternative("The details grow into several topics or need lots of editing", NAMES.fullPage)
    ]
  },
  {
    name: NAMES.fullPage,
    kind: "list",
    useWhen: "Use this when each item has enough to it (several topics, history, or lots of editing) to need its own page.",
    examples: [
      example("own-page-with-way-back", "do", "list-full-page", "Opening an asset goes to its own page with history and links, and a clear way back to the filtered list.", "page-has-way-back"),
      example("profile-under-row", "avoid", "list-inline", "Stuffing a whole profile under a row pushes the rest of the list off screen.")
    ],
    checklist: [
      screenshot("list-shows-key-columns", "The list shows the details people need to compare items without opening each one."),
      screenshot("list-controls-together", "Search, filters and the button to add a new item sit together above the list they affect.", false),
      screenshot("item-page-names-item", "The item's page heading names the item."),
      screenshot("page-has-way-back", "The item's page has a clear way back to the list, such as a back link that names the list."),
      wording("remove-says-what-changes", "Buttons say exactly what they change: \"Delete asset\" removes it everywhere, while \"Remove from project\" only takes it out of this list.", false),
      phone("phone-list-readable", "At phone size the list stays readable: a wide table scrolls inside itself, not the whole page."),
      interaction("whole-row-opens", "Clicking anywhere on a row, or pressing Enter on it, opens that item's page; a switch or button inside a row does only its own job.", true),
      deleteConfirms
    ],
    alternatives: [
      alternative("People need the list in view while they go through items one after another", NAMES.sidePanel),
      alternative("The details are only a few lines that belong to one row", NAMES.inline)
    ]
  },
  {
    name: NAMES.popup,
    kind: "list",
    useWhen: "Use this when the task on an item is small and quick, like editing one or two values, and people should land back on the same row.",
    examples: [
      example("small-titled-popup", "do", "list-popup", "Editing one delivery target opens a small popup titled with the target's name; saving lands you back on the same row.", "popup-names-task"),
      example("page-for-one-field", "avoid", "list-full-page", "Sending people to a whole new page for a one-field edit loses their place in the list.")
    ],
    checklist: [
      screenshot("popup-names-task", "The popup's title says what you're doing and to which item, like \"Edit delivery target: Warehouse 3\"."),
      screenshot("popup-one-task", "The popup holds one short task: no tabs, long forms or menus of its own."),
      screenshot("list-behind-popup", "The list stays visible behind the popup, so you know where you'll land.", false),
      wording("popup-buttons-say-result", "The main button names the result, like \"Save delivery target\", and there is a Cancel or close option."),
      phone("phone-popup-fits", "At phone size the popup fits the screen and its buttons stay visible without scrolling the page behind it."),
      interaction("popup-focus-returns", "Closing the popup puts keyboard focus back on the button or row that opened it.", true),
      deleteConfirms
    ],
    alternatives: [
      alternative("The task grows to several topics or many fields", NAMES.fullPage),
      alternative("People go through many items one after another", NAMES.sidePanel)
    ]
  },
  {
    name: NAMES.settings,
    kind: "page",
    useWhen: "Use this when a page holds a few self-contained groups of settings and a short explanation beside each group helps people choose.",
    examples: [
      example("explanation-beside-fields", "do", "settings", "Each group's explanation sits on the left and its fields on the right, all lined up down the page.", "explanation-beside-fields"),
      example("table-squeezed", "avoid", "custom", "A six-column table squeezed into the narrow fields column cuts off owner names; it needed a full-width section.", "wide-content-full-width")
    ],
    checklist: [
      screenshot("explanation-beside-fields", "Each section's heading and short explanation sit in a column to the left of its fields."),
      screenshot("sections-line-up", "All sections line up: the explanations start at the same edge, and so do the fields."),
      screenshot("wide-content-full-width", "A wide table or chart gets a full-width section with its heading above it, instead of being squeezed into the fields column.", false),
      wording("section-says-how-it-saves", "Each section makes clear how it saves (its own Save button, or a note that changes save automatically) and shows when there are unsaved changes."),
      wording("save-button-names-what", "Save buttons name what they save, like \"Save delivery settings\".", false),
      phone("phone-explanation-above", "At phone size each section's explanation sits above its fields."),
      loadError
    ],
    alternatives: [
      alternative("A few separate views share one page heading and people switch between them", NAMES.tabs),
      alternative("There are many sections and people jump between them", NAMES.sideMenu)
    ]
  },
  {
    name: NAMES.tabs,
    kind: "page",
    useWhen: "Use this when one page has a few separate views of the same thing and people switch between them.",
    examples: [
      example("tabs-under-heading", "do", "tabs", "The tabs sit under the shared heading, and the date range stays in place as you switch views.", "tabs-under-heading"),
      example("menu-for-three-views", "avoid", "side-menu", "A side menu for three views of the same thing makes them look like separate pages.")
    ],
    checklist: [
      screenshot("tabs-under-heading", "The tabs sit right under the page heading and above the content they switch."),
      screenshot("selected-tab-marked", "The selected tab is clearly marked."),
      screenshot("shared-parts-stay-put", "The page heading and any shared controls, like a date range, stay in the same place on every tab."),
      screenshot("section-tabs-stay-inside", "Tabs that switch only part of the page sit inside that section, not up with the page tabs.", false),
      wording("shared-control-says-scope", "Shared controls say what they affect, like \"Period (all reports)\", and values with their own period are labeled with it.", false),
      phone("phone-tabs-reachable", "At phone size every tab can still be reached (the row scrolls or wraps) and the selected one is still marked."),
      loadError
    ],
    alternatives: [
      alternative("There are many sections, or people scroll through them rather than switch", NAMES.sideMenu),
      alternative("It's one view with a few groups of settings", NAMES.settings)
    ]
  },
  {
    name: NAMES.sideMenu,
    kind: "page",
    useWhen: "Use this when a page has many named sections and people need to jump between them while keeping their place.",
    examples: [
      example("menu-marks-current", "do", "side-menu", "A side menu lists every section and marks the one you're reading.", "menu-marks-current"),
      example("ten-tabs", "avoid", "tabs", "Ten tabs crammed into one row are hard to scan and hide where you are.")
    ],
    checklist: [
      screenshot("menu-lists-sections", "A side menu lists the page's sections by name."),
      screenshot("menu-marks-current", "The menu marks the section you're in."),
      screenshot("one-page-heading", "The page has one heading above everything; sections don't add a second page header."),
      screenshot("section-names-match", "Section headings in the content use the same names as the side menu.", false),
      phone("phone-menu-moves", "At phone size the side menu moves above the content or behind a menu button, and the current section is still shown."),
      noOverflow()
    ],
    alternatives: [
      alternative("There are only a few separate views that people switch between", NAMES.tabs),
      alternative("It's one view with a few groups of settings", NAMES.settings)
    ]
  },
  {
    name: NAMES.editor,
    kind: "workspace",
    useWhen: "Use this when people write or edit something and need to see the result next to it as they go.",
    examples: [
      example("editor-beside-preview", "do", "workspace-split", "The editor is on the left and the live preview on the right; the header shows the draft was saved.", "two-panes-labeled"),
      example("preview-on-another-page", "avoid", "custom", "A preview on a separate page means people save and reload just to see their change.")
    ],
    checklist: [
      screenshot("two-panes-labeled", "The editor and the preview sit side by side, each with a clear label."),
      screenshot("input-versus-result", "It's clear which side you type in and which side only shows the result."),
      wording("unsaved-changes-shown", "Unsaved changes are shown, like \"Unsaved changes\" or \"Saved 2 minutes ago\"."),
      wording("preview-says-when-stale", "If the preview is out of date, it says so.", false),
      wording("save-and-publish-differ", "Saving a draft and publishing are separate buttons with different names."),
      phone("phone-switch-views", "At phone size you switch between editor and preview, and it's clear which one you're looking at."),
      noOverflow()
    ],
    alternatives: [
      alternative("People weigh a few options against the same questions", NAMES.comparison),
      alternative("The work is filling in settings rather than writing", NAMES.settings)
    ]
  },
  {
    name: NAMES.comparison,
    kind: "workspace",
    useWhen: "Use this when people weigh a few options against the same questions and need to see them lined up.",
    examples: [
      example("aligned-columns", "do", "custom", "Three plans in aligned columns: each row compares the same detail across every plan.", "same-details-line-up"),
      example("cards-in-any-order", "avoid", "custom", "Cards that list details in a different order make people hunt for the same fact in each one.")
    ],
    checklist: [
      screenshot("option-names-on-top", "Each column is headed by the option's name."),
      screenshot("same-details-line-up", "Every option shows the same details in the same order, so they line up across columns."),
      screenshot("missing-values-visible", "A missing value shows as a dash or \"Not set\", never as a blank or a zero."),
      screenshot("same-units-everywhere", "Numbers use the same units and format in every column."),
      wording("pick-button-says-result", "The button to pick an option says what happens, like \"Use this plan\".", false),
      phone("phone-still-comparable", "At phone size you can still compare: the columns scroll sideways inside the comparison, or options stack with the same labels."),
      noOverflow("At a narrow width the page itself doesn't scroll sideways; only the comparison may.")
    ],
    alternatives: [
      alternative("People browse many items rather than weigh a few", NAMES.fullPage),
      alternative("People edit one thing and check the result", NAMES.editor)
    ]
  },
  {
    name: NAMES.steps,
    kind: "step",
    useWhen: "Use this when people must finish a task in a fixed order and later steps depend on earlier ones.",
    examples: [
      example("numbered-steps", "do", "steps", "Numbered steps across the top: the current one is highlighted and finished ones are ticked.", "steps-show-progress"),
      example("vague-finish", "avoid", "steps", "A last button that just says \"Finish\" leaves people guessing what will happen.", "last-button-says-result")
    ],
    checklist: [
      screenshot("steps-show-progress", "The flow shows every step, which one you're on, and which are done."),
      screenshot("step-has-heading", "Each step has a heading that says what to do in it."),
      screenshot("back-next-same-place", "Back and Next sit in the same place on every step."),
      wording("last-button-says-result", "The last button says exactly what will happen, like \"Import 240 records\", not just \"Finish\"."),
      wording("running-task-explained", "Once the task starts, the screen shows its progress and says whether closing it stops the task.", false),
      phone("phone-current-step", "At phone size the current step and its number stay visible, even if the list of steps is shortened."),
      nextDisabled
    ],
    alternatives: [
      alternative("Earlier answers decide which later steps people see", NAMES.branching),
      alternative("The questions don't depend on each other, so a plain page of settings is enough", NAMES.settings)
    ]
  },
  {
    name: NAMES.branching,
    kind: "step",
    useWhen: "Use this when earlier answers decide which later steps people need to see.",
    examples: [
      example("step-added-by-choice", "do", "steps", "Picking \"Scheduled import\" adds a Schedule step to the list right away.", "steps-match-answers"),
      example("steps-that-dont-apply", "avoid", "steps", "Showing steps that no longer apply makes people fill in things that will be ignored.")
    ],
    checklist: [
      screenshot("steps-match-answers", "The list of steps shows only the steps that apply to the answers so far."),
      wording("choice-says-what-follows", "A choice that changes later steps says so, like \"You'll set a schedule next\"."),
      screenshot("step-has-heading", "Each step has a heading that says what to do in it."),
      screenshot("review-skips-unused", "The review step lists only the answers that apply, leaving out ones from skipped steps.", false),
      wording("last-button-says-result", "The last button says exactly what will happen, like \"Import 240 records\", not just \"Finish\"."),
      phone("phone-current-step", "At phone size the current step and its number stay visible, even if the list of steps is shortened."),
      nextDisabled
    ],
    alternatives: [
      alternative("Everyone goes through the same steps", NAMES.steps)
    ]
  }
];

/** The starter library, in library order. Each item validates against `blueprintContentSchema`. */
export function starterLibrary(): BlueprintContent[] {
  return structuredClone(library);
}

/** Each starter with the ID it must be seeded under (alternatives point at these IDs). */
export function starterBlueprints(): { id: string; content: BlueprintContent }[] {
  return starterLibrary().map(content => ({ id: starterBlueprintId(content.name), content }));
}

// ── Start from scratch ──────────────────────────────────────────────────────

const replaceDo = "Replace this sketch with a screenshot of the screen done right, and say what makes it right.";
const replaceAvoid = "Replace this sketch with a screenshot of what to avoid, and say what goes wrong.";

const scratch: Record<BlueprintKind, BlueprintContent> = {
  list: {
    name: "New list blueprint",
    kind: "list",
    useWhen: "Use this when people find, compare and open items in a list. (Say what makes this list different.)",
    examples: [example("done-right", "do", "list-side-panel", replaceDo), example("to-avoid", "avoid", "list-full-page", replaceAvoid)],
    checklist: [
      screenshot("open-item-shown", "You can tell which item is open."),
      screenshot("way-back-to-list", "The open item's details have a clear way back to the list."),
      screenshot("list-controls-together", "Search, filters and the button to add a new item sit together above the list they affect.", false),
      phone("phone-list-readable", "At phone size the list and the open item stay readable and nothing is cut off."),
      openWithKeyboard()
    ],
    alternatives: []
  },
  page: {
    name: "New page blueprint",
    kind: "page",
    useWhen: "Use this when a page holds several named sections. (Say what the page is for.)",
    examples: [example("done-right", "do", "settings", replaceDo), example("to-avoid", "avoid", "custom", replaceAvoid)],
    checklist: [
      screenshot("one-page-heading", "The page has one heading above everything; sections don't add a second page header."),
      screenshot("sections-named", "Each section has a heading that says what it's for."),
      wording("section-says-how-it-saves", "Each section makes clear how it saves and shows when there are unsaved changes."),
      phone("phone-page-readable", "At phone size every section stays readable and nothing is cut off."),
      loadError
    ],
    alternatives: []
  },
  workspace: {
    name: "New workspace blueprint",
    kind: "workspace",
    useWhen: "Use this when people do ongoing work, like editing or comparing, in one place. (Say what the work is.)",
    examples: [example("done-right", "do", "workspace-split", replaceDo), example("to-avoid", "avoid", "custom", replaceAvoid)],
    checklist: [
      screenshot("panes-labeled", "Each part of the workspace has a clear label."),
      screenshot("input-versus-result", "It's clear where you work and where the result shows."),
      wording("unsaved-changes-shown", "Unsaved changes are shown, like \"Unsaved changes\" or \"Saved 2 minutes ago\"."),
      phone("phone-switch-views", "At phone size you can still reach every part, and it's clear which one you're looking at."),
      noOverflow()
    ],
    alternatives: []
  },
  step: {
    name: "New step-by-step blueprint",
    kind: "step",
    useWhen: "Use this when people must finish a task in order. (Say what the task is.)",
    examples: [example("done-right", "do", "steps", replaceDo), example("to-avoid", "avoid", "steps", replaceAvoid)],
    checklist: [
      screenshot("steps-show-progress", "The flow shows every step, which one you're on, and which are done."),
      screenshot("step-has-heading", "Each step has a heading that says what to do in it."),
      wording("last-button-says-result", "The last button says exactly what will happen, not just \"Finish\"."),
      phone("phone-current-step", "At phone size the current step and its number stay visible."),
      nextDisabled
    ],
    alternatives: []
  }
};

/** The template a new blueprint of this kind starts from ("Start from scratch"). The caller may override the name. */
export function starterContentFor(kind: BlueprintKind): BlueprintContent {
  return structuredClone(scratch[kind]);
}
