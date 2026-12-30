import { z } from "zod";
import { canonicalProbes, type CanonicalProbeId } from "./canonical-probes.js";
import { catalogRequestId, catalogVersion } from "./catalog.js";
import { evidenceImageFields, evidenceKeySchema as evidenceKey, evidenceViewportSchema } from "./ui-review.js";

/**
 * Blueprints: approved page shapes (a list with a side panel, a settings page, a step-by-step flow…) that agents pick
 * before they build a screen and are checked against afterwards. Authored by product people, so every text field is
 * plain language that agents also read. Separate from design rule sets: rules judge how a component is used;
 * blueprints judge the shape of a whole screen.
 *
 * Lifecycle: every edit happens in a draft. Agents only ever see the published revision. Publishing appends an
 * immutable revision; checks record the revision they were graded against, so a check is "outdated" once a newer
 * revision exists. A specific version (parentId set) inherits its parent's published checklist, examples and
 * alternatives and adds its own. An agent suggestion is a blueprint with a draft (origin "agent") and no published
 * revision until a person publishes it.
 *
 * HTTP (JSON, errors use the catalog error body; mutations carry requestId and expectedVersion like the catalog):
 *   GET    /api/blueprints?status=active|archived|suggested&kind=…           → BlueprintList
 *   POST   /api/blueprints                         createBlueprintSchema       → BlueprintDetail (draft only)
 *   GET    /api/blueprints/:id                                                 → BlueprintDetail
 *   PUT    /api/blueprints/:id/draft               saveDraftSchema             → BlueprintDetail (opens a draft from the published revision when none exists)
 *   DELETE /api/blueprints/:id/draft               discardDraftSchema          → BlueprintDetail
 *   POST   /api/blueprints/:id/publish             publishBlueprintSchema      → BlueprintDetail
 *   POST   /api/blueprints/:id/archive             archiveBlueprintSchema      → BlueprintDetail (also archives specific versions)
 *   POST   /api/blueprints/:id/restore             restoreBlueprintSchema      → BlueprintDetail
 *   POST   /api/blueprints/:id/examples            addBlueprintExampleSchema   → BlueprintDetail (uploads a screenshot and adds it as an example to the draft; publish: true publishes it)
 *   POST   /api/blueprints/:id/edits               editBlueprintSchema         → BlueprintDetail (rewords details, checklist points and captions, adds or removes points and alternative links in the draft; publish: true publishes it)
 *   GET    /api/blueprints/:id/revisions                                       → BlueprintRevision[]
 *   GET    /api/blueprints/:id/screens                                         → BlueprintScreen[] (latest check per screen)
 *   GET    /api/blueprints/:id/checks?route=…&repository=…&limit&cursor        → BlueprintChecksPage
 *   GET    /api/blueprints/:id/failed-checks?days=30                           → BlueprintFailedCheck[] (for "Add example")
 *   POST   /api/blueprint-assets                   raw image body (png/jpeg/webp ≤ 2 MiB) → { assetId }
 *   GET    /api/blueprint-assets/:assetId                                      → the image bytes
 *   GET    /api/blueprint-checks/:id                                           → BlueprintCheck
 *   POST   /api/blueprint-checks                   submitBlueprintCheckSchema  → BlueprintCheck (also the agent path)
 *   POST   /api/blueprint-checks/:id/return        returnBlueprintCheckSchema  → BlueprintCheck (sends it back to the agent with a note; replaces an earlier note)
 *   POST   /api/blueprint-checks/:id/recheck       recheckBlueprintCheckSchema → BlueprintCheck (the new check: the stored evidence re-graded against another blueprint)
 *   POST   /api/blueprint-selection                selectBlueprintSchema       → BlueprintSelection
 *   POST   /api/blueprint-suggestions              suggestBlueprintSchema      → BlueprintDetail (status suggested; the suggest_blueprint path)
 *
 * MCP tools (same domain functions): select_blueprint, get_blueprint (AgentBlueprint), check_blueprint
 * (submitBlueprintCheckSchema), list_blueprint_checks, suggest_blueprint (suggestBlueprintSchema). Authoring tools
 * for reviewers: add_blueprint_example (addBlueprintExampleSchema), edit_blueprint (editBlueprintSchema), archive_blueprint and
 * restore_blueprint. Returning
 * and re-checking are reviewer work in the web app; agents read a returned note from list_blueprint_checks.
 */

export const blueprintIdSchema = z.string().regex(/^bp_[A-Za-z0-9_-]{8,64}$/, "Blueprint IDs are bp_ followed by 8 to 64 letters, digits, _ or -.");
export const blueprintCheckIdSchema = z.string().regex(/^bpc_[A-Za-z0-9_-]{8,64}$/);
export const blueprintAssetIdSchema = z.string().regex(/^bpa_[A-Za-z0-9_-]{8,64}$/);
/** Stable within a blueprint across revisions, so checks and examples can point at a checklist point. */
export const blueprintItemIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "Use lowercase letters, digits and hyphens.");

export const blueprintKinds = ["list", "page", "workspace", "step"] as const;
export const blueprintKindSchema = z.enum(blueprintKinds);
export type BlueprintKind = z.infer<typeof blueprintKindSchema>;
/** Library group labels, in display order. */
export const blueprintKindLabels: Record<BlueprintKind, string> = { list: "Lists", page: "Pages", workspace: "Workspaces", step: "Step by step" };

/**
 * How Bugspray decides a point. screenshot and wording are judged by Clef from the screenshots and text the agent
 * sends. interaction needs probe-stamped observations (canonical Bugspray probe helpers); phone needs a screenshot at a
 * phone-size viewport (width ≤ 480). Missing evidence is "unverified", never a pass: an agent's own say-so never passes a point.
 * A check of a screen built for desktop only (checkWidths "desktop") scopes phone points out instead: "out-of-scope".
 */
export const checkMethods = ["screenshot", "interaction", "phone", "wording"] as const;
export const checkMethodSchema = z.enum(checkMethods);
export type CheckMethod = z.infer<typeof checkMethodSchema>;
export const checkMethodLabels: Record<CheckMethod, string> = {
  screenshot: "Seen in a screenshot", interaction: "Bugspray clicks through", phone: "Checked at phone size", wording: "Agent reads the wording"
};
export const PHONE_MAX_WIDTH = 480;

/**
 * The widths a checked screen is built for. "desktop-and-phone" (the default) checks every point; "desktop" is a screen
 * used at a desk only, so its phone points come back "out-of-scope" without being judged. Stored with the check, so a
 * re-check grades with the same widths and reviewers see the scope.
 */
export const checkWidths = ["desktop", "desktop-and-phone"] as const;
export type CheckWidths = (typeof checkWidths)[number];
export const DEFAULT_CHECK_WIDTHS: CheckWidths = "desktop-and-phone";

const name = z.string().trim().min(1, "Enter a name.").max(80);
const sentence = z.string().trim().min(1).max(400);
const shortText = z.string().trim().min(1).max(200);
const distinctIds = (items: { id: string }[]) => new Set(items.map(item => item.id)).size === items.length;

/** A rectangle in image pixels, e.g. where a failed point shows up in a screenshot. */
export const imageRegionSchema = z.strictObject({ x: z.number().min(0), y: z.number().min(0), width: z.number().positive(), height: z.number().positive() });
export type ImageRegion = z.infer<typeof imageRegionSchema>;

const probeIdSchema = z.enum(Object.keys(canonicalProbes) as [CanonicalProbeId, ...CanonicalProbeId[]]);

const capability = z.enum(["bulk-selection", "remove-or-delete", "independent-row-actions", "deletion"]);
export const checklistPointSchema = z.strictObject({
  appliesWhen: capability.optional(),
  id: blueprintItemIdSchema,
  /** Something you could see is true or false, e.g. "The open item is highlighted in the list." */
  text: sentence,
  method: checkMethodSchema,
  /** Must pass before the agent hands off. Optional points are reported but never block. */
  required: z.boolean(),
  /** An example that illustrates this point. */
  exampleId: blueprintItemIdSchema.optional(),
  /**
   * Interaction points only: the canonical Bugspray probe helper whose stamped run proves this point. Without one the
   * point is always unverified, because no other click-through can stand in for it.
   */
  probe: probeIdSchema.optional()
}).refine(point => point.probe === undefined || point.method === "interaction", { path: ["probe"], message: "Only click-through points name a probe." });

/** What each canonical probe tries, in words a product person can pick from. */
export const probeLabels: Record<CanonicalProbeId, string> = {
  "list-controls-together": "Supported controls are grouped above their own list",
  "secondary-settings": "Frequent actions and position remain available when settings open and close",
  "submission-recovery": "An uncertain submission can be checked before retrying",
  "pointer-opens-record": "An ordinary cell opens its record",
  "cancel-deletion": "Deletion waits for confirmation and cancellation keeps the record",
  "focus-on-dismissal": "Dismissal returns focus and respects outside focus",
  "invalid-field-focus-order": "Invalid fields reveal corrections before receiving focus",
  "contained-horizontal-scroll": "Only designated regions scroll sideways",
  "row-and-cell-actions": "Row activation leaves independent controls free to act",
  "protected-draft-exits": "Dirty drafts survive dismissal until a decision",
  "read-error-and-retry": "Failed reads offer a scoped retry and distinguish empty results",
  "complete-filter-reset": "Removing a final filter restores all matching records",
  "destructive-and-reversible": "Declining preserves the record and reversible changes skip confirmation",
  "single-dialog-dismissal": "One icon-only header control and Escape dismiss the dialog",
  "commit-preserves-context": "Completion updates both views and retains the list",
  "named-confirmation": "Consequential actions name the target, effect and choices before commitment",
  "dismissal-focus-paths": "Closing respects fallback and outside focus",
  "validation-order": "Invalid fields and messages appear before focus",
  "regional-overflow": "Only declared wide regions scroll horizontally",
  "independent-cell-effect": "Row controls perform only their own action",
  "draft-exit-decisions": "Keeping and discarding drafts work on every declared exit",
  "scoped-read-retry": "Retry repeats the failed read and distinguishes a valid empty response",
  "restored-result-set": "Removing the last filter restores all expected records",
  "confirmation-decline": "Declining preserves the target and reversible removals skip confirmation",
  "dialog-controls": "An icon-only header Close and Escape dismiss the dialog",
  "panel-commit-result": "Committing updates both record views in place",
  "confirmation-content": "Confirmation identifies the item, consequence and both choices",
  "facts-match-object": "Facts clear on delayed and failed object changes",
  "preview-recovery": "Preview progress, failure, retry and empty outcomes remain local",
  "preview-isolation": "Late preview results stay with the correct resource",
  "section-link-and-history": "Section links survive reload and browser history",
  "retain-drafts-when-switching": "Section switches retain edits or ask before losing them",
  "guard-departure-with-unsaved-work": "Unsaved work is protected on parent and history exits",
  "restore-directory-context": "Returning restores the filtered or sorted directory",
  "preview-returns-context": "Keyboard preview restores focus, selection and unsaved input",
  "preview-stale-output": "Earlier preview output is marked until rerun",
  "preserve-work": "The console keeps focus and work through both display modes",
  "companion-context": "Related evidence retains the object and working context",
  "named-facts": "Supporting facts have an accessible name without a second main landmark",
  "keyboard-section-navigation": "Keyboard navigation updates the current section and keeps focus usable",
  "settings-action-gap": "Standalone settings actions have enough space on desktop and phone",
  "return-preserves-context": "Returning restores query, selection and scroll position",
  "select-visible-labels": "Selectors have distinct visible labels",
  "tab-content-gap": "Tab content has room below the divider",
  "card-title-layout": "Card titles align with the body and remain fully readable",
  "structured-loading": "Structured artifacts use one accessible Acorn skeleton",
  "visualization-loading": "Data visualizations use one accessible Acorn skeleton",
  "tabular-loading": "Tabular artifacts use one accessible Acorn skeleton",
  "audio-loading": "Audio artifacts use one accessible Acorn skeleton",
  "artifact-refresh": "Artifact updates retain visible content",
  "artifact-action": "Show progress on the active artifact control",
  "balanced-block-spacing": "First block has equal space above and below",
  "query-table": "Query panels show one title and aligned columns",
  "report-navigation": "Report contents and citations remain usable",
  "artifact-recovery": "Artifact failures have one local recovery path",
  "visual-generation": "Visual generation uses one accessible Acorn preview",
  "artifact-divider": "Keep one flush divider between conversation and artifact",
  "artifact-transcript": "Keep senders, dates and replies distinguishable in transcript order",
  "email-thread": "Distinguish email senders from timestamps and label attachments once",
  "saved-file": "Check file controls, loading and recovery across placements",
  "artifact-controls": "Check inline download and expansion controls and drawer direction",
  "artifact-expansion": "Expand inline artifacts to fullscreen and sidebars to three quarters",
  "timeline-events": "Timeline events retain their supplied status and marker",
  "artifact-empty-state": "Empty artifacts use the shared empty state with one frame",
  "inline-sparkline": "Keep each inline trend a static 44 by 14 pixel line with an accessible name",
  "citation-reader": "Show one source title and wrap the cited passage",
  "inline-citation": "Match inline citation typography and baseline to the surrounding sentence",
  "no-sparkles": "Use task-specific icons without sparkles",
  "uniform-card-edges": "No component has a decorative side stripe in any state",
  "row-roles-aligned": "Comparable values share an edge",
  "invalid-field-revealed": "Submission reveals and focuses the invalid field",
  "dismissal-guards-draft": "Escape and Close both guard unsaved changes",
  "focus-indicator-visible": "Tab focus is visible",
  "pending-action-blocks-repeat": "A pending commit retains its name and blocks repeats",
  "actions-reachable-short-host": "Surface controls remain reachable in a short host",
  "remove-last-filter": "Clearing a filter restores results and retains search",
  "row-opens-record": "Clicking a row opens it, and controls inside a row don't",
  "keyboard-opens-record": "An item opens with the keyboard alone",
  "destructive-opens-confirmation": "A destructive action asks to confirm first",
  "dialog-restores-focus": "Closing a popup closes it and returns focus to what opened it",
  "dismiss-returns-focus": "Closing a panel or popup returns focus to what opened it",
  "redundant-dismissal-controls": "One control dismisses the surface without changing work",
  "failed-load-shows-error": "A failed load shows an error with Try again, not an empty state",
  "no-horizontal-overflow": "The page doesn't scroll sideways at a narrow width",
  "drawer-header-scroll-fade": "The drawer header fades while the body is scrolled",
  "disabled-when-unavailable": "A control can't be used while it isn't available"
};

/** Built-in starter sketches, for blueprints that have no real screenshot yet. */
export const sketchTemplates = ["list-side-panel", "list-inline", "list-full-page", "list-popup", "settings", "tabs", "side-menu", "workspace-split", "steps", "custom"] as const;

/** What every example says about itself, whether stored or being added. */
const exampleFields = {
  verdict: z.enum(["do", "avoid"]),
  /** What it shows, in words agents read: "The list stays put; the open item is highlighted." */
  caption: sentence
};

export const blueprintExampleSchema = z.strictObject({
  id: blueprintItemIdSchema,
  ...exampleFields,
  image: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("asset"), assetId: blueprintAssetIdSchema }),
    z.strictObject({ type: z.literal("sketch"), template: z.enum(sketchTemplates) })
  ]),
  pointId: blueprintItemIdSchema.optional(),
  /** Set when the example was taken from a failed check (the image is a redacted copy uploaded as an asset). */
  fromCheckId: blueprintCheckIdSchema.optional()
});

export const blueprintAlternativeSchema = z.strictObject({ when: shortText, blueprintId: blueprintIdSchema });

/** Everything a person edits. Published revisions and drafts both hold one of these. */
export const blueprintContentSchema = z.strictObject({
  name,
  kind: blueprintKindSchema,
  /** "Use this when…" — agents read this sentence to decide whether the blueprint fits. */
  useWhen: sentence,
  examples: z.array(blueprintExampleSchema).max(6).refine(distinctIds, "Example IDs must be unique.")
    .refine(items => items.filter(item => item.verdict === "do").length <= 3 && items.filter(item => item.verdict === "avoid").length <= 3, "Use up to 3 of each kind of example."),
  checklist: z.array(checklistPointSchema).max(20).refine(distinctIds, "Checklist point IDs must be unique."),
  alternatives: z.array(blueprintAlternativeSchema).max(6)
});
export type BlueprintContent = z.infer<typeof blueprintContentSchema>;
export type ChecklistPoint = z.infer<typeof checklistPointSchema>;
export type BlueprintExample = z.infer<typeof blueprintExampleSchema>;
export type BlueprintAlternative = z.infer<typeof blueprintAlternativeSchema>;

/** A screen as agents describe it: the route (never a localhost URL), the repository, and optionally its main file. */
export const blueprintScreenSchema = z.strictObject({
  route: z.string().trim().min(1).max(200).refine(value => !/^https?:\/\//i.test(value), "Use the route path, such as /exceptions, not a URL."),
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).max(200).optional(),
  file: z.string().trim().min(1).max(300).optional()
});
export type BlueprintScreenRef = z.infer<typeof blueprintScreenSchema>;

// ── Mutations ────────────────────────────────────────────────────────────────

export const createBlueprintSchema = z.discriminatedUnion("start", [
  /** From scratch: the server seeds a starter checklist and sketch examples for the kind. */
  z.strictObject({ requestId: catalogRequestId, start: z.literal("scratch"), kind: blueprintKindSchema, name: name.optional() }),
  /** A specific version that inherits the parent's published content. */
  z.strictObject({ requestId: catalogRequestId, start: z.literal("specific"), parentId: blueprintIdSchema, name })
]);
export const saveDraftSchema = z.strictObject({
  requestId: catalogRequestId,
  /** The blueprint version last read; a stale save is rejected so concurrent editors reconcile. */
  expectedVersion: catalogVersion,
  /** For a specific version, only its own additions; inherited items are not repeated. */
  content: blueprintContentSchema
});
export const discardDraftSchema = z.strictObject({ requestId: catalogRequestId, expectedVersion: catalogVersion });
export const publishBlueprintSchema = z.strictObject({ requestId: catalogRequestId, expectedVersion: catalogVersion, note: z.string().trim().max(400).optional() });
export const archiveBlueprintSchema = z.strictObject({ requestId: catalogRequestId, expectedVersion: catalogVersion, redirectTo: blueprintIdSchema.optional() });
export const restoreBlueprintSchema = z.strictObject({ requestId: catalogRequestId, expectedVersion: catalogVersion });
/** An author tool's change lands in the draft; publish: true publishes it in the same step, with an optional revision note. */
const publishFields = { publish: z.boolean().optional(), note: z.string().trim().max(400).optional() };
/**
 * Adds one screenshot as a "do" or "avoid" example. It lands in the draft (opened from the published revision when
 * there is none); publish: true publishes the draft in the same step. replaces swaps out one of the blueprint's own
 * examples, which is how to add a fourth of a kind (each kind holds at most 3).
 */
export const addBlueprintExampleSchema = z.strictObject({
  requestId: catalogRequestId,
  expectedVersion: catalogVersion,
  ...exampleFields,
  image: z.strictObject(evidenceImageFields),
  pointId: blueprintItemIdSchema.optional(),
  replaces: blueprintItemIdSchema.optional(),
  ...publishFields
});
export type AddBlueprintExample = z.infer<typeof addBlueprintExampleSchema>;

/**
 * Changes a blueprint's own wording and checklist without resending its content (the MCP path for authors). Points are
 * matched by ID: a known ID changes only the fields given (null clears probe or exampleId), a new ID adds a point at the
 * end and needs text, method and required. removePoints drops points and unlinks examples that showed them. alternatives
 * links other blueprints by ID (rewording a link that exists) and removeAlternatives unlinks them. Inherited points and
 * links are edited on the parent. Lands in the draft like addBlueprintExampleSchema; publish: true publishes it.
 */
export const editBlueprintFields = z.strictObject({
  requestId: catalogRequestId,
  expectedVersion: catalogVersion,
  name: name.optional(),
  useWhen: sentence.optional(),
  points: z.array(z.strictObject({
    id: blueprintItemIdSchema,
    text: sentence.optional(),
    method: checkMethodSchema.optional(),
    required: z.boolean().optional(),
    probe: probeIdSchema.nullable().optional(),
    appliesWhen: capability.nullable().optional(),
    exampleId: blueprintItemIdSchema.nullable().optional()
  })).max(20).refine(distinctIds, "Name each point once.").optional(),
  removePoints: z.array(blueprintItemIdSchema).max(20).optional(),
  examples: z.array(z.strictObject({ id: blueprintItemIdSchema, caption: sentence })).max(6).refine(distinctIds, "Name each example once.").optional(),
  /** Links to other blueprints by their ID: a linked one gets new wording, a new one is added at the end. */
  alternatives: z.array(blueprintAlternativeSchema).max(6).refine(items => new Set(items.map(item => item.blueprintId)).size === items.length, "Name each alternative once.").optional(),
  removeAlternatives: z.array(blueprintIdSchema).max(6).optional(),
  ...publishFields
});
export const editBlueprintSchema = editBlueprintFields.refine(input => input.name !== undefined || input.useWhen !== undefined || !!input.points?.length || !!input.removePoints?.length || !!input.examples?.length
  || !!input.alternatives?.length || !!input.removeAlternatives?.length,
  "Say what to change: name, useWhen, points, removePoints, examples, alternatives or removeAlternatives.");
export type EditBlueprint = z.infer<typeof editBlueprintSchema>;

// ── Agent inputs ────────────────────────────────────────────────────────────

export const selectBlueprintSchema = z.strictObject({
  screen: blueprintScreenSchema,
  /** What the screen is for, in a sentence: "Ops staff work through delivery exceptions one at a time." */
  purpose: sentence,
  /** Also return the full published library when the shortlist may have missed a suitable shape. */
  includeLibrary: z.boolean().optional()
});

export const submitBlueprintCheckSchema = z.strictObject({
  primaryAction: z.strictObject({
    heading: shortText, label: shortText, accessibleName: shortText
  }).optional().describe("For commit-names-transaction, send capture.readPrimaryAction(surface, heading, button) from the open creation form. Never infer the object from the button."),
  capabilities: z.array(z.strictObject({
    id: capability,
    supported: z.boolean(),
    rendered: z.boolean(),
    basis: z.string().trim().min(1).max(300)
  })).max(4).refine(distinctIds, "Report each capability once.").optional()
    .describe("For appliesWhen points, cite the workflow contract in basis. Inspect rendered controls independently. Never infer unsupported from missing controls."),
  blueprintId: blueprintIdSchema,
  screen: blueprintScreenSchema,
  /** The agent session or tool that built the screen, shown on the check page. */
  source: z.strictObject({ agent: shortText, sessionId: z.string().max(200).optional() }).optional(),
  screenshots: z.array(z.strictObject({
    id: evidenceKey,
    label: shortText,
    viewport: evidenceViewportSchema,
    // Same image limits as review_ui, so four fit Clef's 8 MiB request budget.
    ...evidenceImageFields
  })).min(1).max(4).refine(distinctIds, "Screenshot IDs must be unique."),
  /** Visible copy for wording points: button labels, headings, confirmation text. */
  text: z.array(z.strictObject({ id: evidenceKey, text: z.string().trim().min(1).max(1000) })).max(16).optional(),
  /** Probe-stamped observations from Bugspray's canonical probe helpers, for interaction points. Unstamped ones are ignored. */
  observations: z.array(z.strictObject({
    pointId: blueprintItemIdSchema,
    probe: z.strictObject({ id: evidenceKey, version: z.number().int().positive(), facts: z.record(z.string(), z.union([z.boolean(), z.number(), z.string().max(200)])) }),
    before: z.boolean().nullable(),
    after: z.boolean().nullable()
  })).max(24).optional(),
  widths: z.enum(checkWidths).optional().describe("The widths the screen is built for. desktop means it's used at a desk only, so phone points don't apply: "
    + "they come back out-of-scope and need no phone screenshot. Omit it, or send desktop-and-phone, to check every point.")
});
export type SubmitBlueprintCheck = z.infer<typeof submitBlueprintCheckSchema>;

// ── Reviewer actions on a check ─────────────────────────────────────────────

export const BLUEPRINT_RETURN_NOTE_MAX = 600;
/** Sends a check back to the agent: the note is what the agent reads on its next list_blueprint_checks. */
export const returnBlueprintCheckSchema = z.strictObject({
  requestId: catalogRequestId,
  note: z.string().trim().min(1, "Write what the agent should do.").max(BLUEPRINT_RETURN_NOTE_MAX, `Keep the note to ${BLUEPRINT_RETURN_NOTE_MAX} characters.`)
});
/** The agent picked the wrong blueprint: grade the same screenshots, text and observations against another active, published one. */
export const recheckBlueprintCheckSchema = z.strictObject({ requestId: catalogRequestId, blueprintId: blueprintIdSchema });

export const suggestBlueprintSchema = z.strictObject({
  requestId: catalogRequestId,
  screen: blueprintScreenSchema,
  /** Why nothing in the library fit. */
  reason: sentence,
  content: blueprintContentSchema.extend({ examples: z.array(blueprintExampleSchema).max(0).default([]) })
});

// ── Read shapes ─────────────────────────────────────────────────────────────

export type BlueprintRef = { id: string; name: string; kind: BlueprintKind };

/** Content with inherited items resolved. Items from the parent carry inheritedFrom and are read-only in a child's editor. */
export type ResolvedBlueprintContent = Omit<BlueprintContent, "checklist" | "examples" | "alternatives"> & {
  checklist: (ChecklistPoint & { inheritedFrom?: BlueprintRef })[];
  examples: (BlueprintExample & { inheritedFrom?: BlueprintRef; imageUrl: string | null })[];
  alternatives: (BlueprintAlternative & { blueprint: BlueprintRef | null; inheritedFrom?: BlueprintRef })[];
};

/** What the draft changes against the published revision, in plain words: "Reworded point 02". */
export type BlueprintChange = { kind: "example" | "checklist" | "details" | "alternative"; summary: string };

export type BlueprintHealth = { screens: number; needsFix: number; passing: number; outdated: number; unverified: number };

export type BlueprintSummary = BlueprintRef & {
  status: "active" | "archived" | "suggested";
  useWhen: string;
  parent: BlueprintRef | null;
  /** The first "do" example (or its sketch) for the library card. */
  cover: BlueprintExample["image"] | null;
  hasDraft: boolean;
  health: BlueprintHealth;
  updatedAt: string;
};
export type BlueprintList = { items: BlueprintSummary[]; suggestionsWaiting: number; capabilities: { canEdit: boolean } };

export type BlueprintDetail = {
  id: string;
  status: BlueprintSummary["status"];
  parent: BlueprintRef | null;
  children: BlueprintRef[];
  archivedRedirect: BlueprintRef | null;
  version: number;
  published: { revisionId: string; sequence: number; content: ResolvedBlueprintContent; publishedAt: string; publishedBy: string } | null;
  draft: {
    content: ResolvedBlueprintContent;
    origin: "person" | "agent";
    /** For an agent suggestion: the screen it was building and why nothing fit. */
    proposal: { screen: BlueprintScreenRef; reason: string; agent: string } | null;
    changes: BlueprintChange[];
    /** Screens whose latest check predates a point this draft adds or changes. */
    screensToRecheck: number;
    updatedAt: string;
    updatedBy: string;
  } | null;
  health: BlueprintHealth;
  capabilities: { canEdit: boolean };
};

export type BlueprintRevision = { id: string; sequence: number; publishedAt: string; publishedBy: string; note: string | null; changes: BlueprintChange[] };

/** out-of-scope: the point doesn't apply at the widths the screen is built for (a phone point on a desktop-only screen). Never a pass. */
export type CheckOutcome = "pass" | "fail" | "unverified" | "out-of-scope";
export type BlueprintPointResult = {
  pointId: string;
  pointText: string;
  method: CheckMethod;
  required: boolean;
  outcome: CheckOutcome;
  /** fail: what the screenshot shows now, and what it should be. */
  now: string | null;
  shouldBe: string | null;
  /** unverified: what evidence was missing, e.g. "The agent only sent a desktop screenshot." out-of-scope: why the point doesn't apply. */
  reason: string | null;
  imageId: string | null;
  region: ImageRegion | null;
};
export type BlueprintCheckSummary = {
  id: string;
  blueprint: BlueprintRef;
  revisionSequence: number;
  /** A newer revision has been published since. */
  outdated: boolean;
  screen: BlueprintScreenRef;
  /** The widths the screen was checked for; "desktop" scopes phone points out. Checks stored before widths existed read "desktop-and-phone". */
  widths: CheckWidths;
  counts: Record<CheckOutcome, number>;
  createdAt: string;
  /** A reviewer sent this check back to the agent: address the note, then check the screen again. */
  returned: { note: string; by: string; at: string } | null;
  /** A reviewer re-checked this screen against another blueprint; the new check replaces this one. */
  movedTo: { checkId: string; blueprint: BlueprintRef } | null;
};
export type BlueprintCheck = BlueprintCheckSummary & {
  source: { agent: string; sessionId: string | null } | null;
  images: { id: string; label: string; viewport: { width: number; height: number }; url: string }[];
  results: BlueprintPointResult[];
  /** Ready to hand off: every required point passed or is out of scope. */
  handoffReady: boolean;
};
/** A page of GET /api/blueprints/:id/checks, newest first. */
export type BlueprintChecksPage = { items: BlueprintCheckSummary[]; nextCursor: string | null };
/** GET /api/blueprints/:id/failed-checks: recent checks with a failed point, their screenshots and the failed results only. */
export type BlueprintFailedCheck = BlueprintCheckSummary & { images: BlueprintCheck["images"]; failed: BlueprintPointResult[] };
/** The latest check per screen, for "Screens checked against it". */
export type BlueprintScreen = { screen: BlueprintScreenRef; latest: BlueprintCheckSummary; earlierChecks: number };

type BlueprintOption = { blueprint: BlueprintRef; useWhen: string };

export type BlueprintSelection = {
  candidates: (BlueprintOption & { why: string })[];
  /** True when the ranked suggestions are below the shortlist threshold. */
  noneFit: boolean;
  /** All active, published blueprints, including those outside the shortlist. */
  library?: BlueprintOption[];
};

/** What an agent reads before building or reviewing: the published revision, resolved, with example image URLs. */
export type AgentBlueprint = {
  id: string; revisionSequence: number;
  /** The blueprint's version, for authoring tools' expectedVersion (it changes with every edit, not only publishes). */
  version: number;
  content: ResolvedBlueprintContent;
};

// ── Check evaluation (pure; the server injects the judge) ────────────────────

/** One Clef call for one point. images are the screenshots relevant to the point. */
export type BlueprintJudgeRequest = { criterion: string; method: "screenshot" | "phone" | "wording"; images: { id: string; contentType: string; base64: string }[]; text: { id: string; text: string }[] };
export type BlueprintJudgeDecision = {
  decision: "pass" | "fail" | "unclear"; confidence: number;
  /** How likely the judge thought its own decision was, when it reports that (Clef's option probability). */
  probability?: number;
  now?: string; shouldBe?: string; imageId?: string; region?: ImageRegion;
};
export type BlueprintJudge = (request: BlueprintJudgeRequest) => Promise<BlueprintJudgeDecision>;
/** Implemented in apps/server/src/blueprint-check.ts. Decisions below minConfidence are unverified. */
export type EvaluateBlueprintCheck = (input: { content: ResolvedBlueprintContent; evidence: SubmitBlueprintCheck; minConfidence: number }, judge: BlueprintJudge) => Promise<BlueprintPointResult[]>;
