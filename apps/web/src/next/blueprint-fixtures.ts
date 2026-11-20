import {
  PHONE_MAX_WIDTH, archiveBlueprintSchema, blueprintKinds, createBlueprintSchema, discardDraftSchema, publishBlueprintSchema, recheckBlueprintCheckSchema,
  restoreBlueprintSchema, returnBlueprintCheckSchema, saveDraftSchema,
  type BlueprintChange, type BlueprintCheck, type BlueprintCheckSummary, type BlueprintContent, type BlueprintDetail, type BlueprintExample,
  type BlueprintHealth, type BlueprintKind, type BlueprintPointResult, type BlueprintRef, type BlueprintRevision, type BlueprintScreen,
  type BlueprintScreenRef, type BlueprintSummary, type CheckMethod, type ChecklistPoint, type ResolvedBlueprintContent
} from "@shared/blueprints";
import type { z } from "zod";
import { ApiError } from "../api";
import type { BlueprintClient } from "./blueprint-api";
import { ASSET_TYPES, MAX_ASSET_BYTES } from "./blueprint-model";

/**
 * Synthetic Blueprints data behind the same client the pages use, for development until the server routes exist
 * and for the browser self-check. Stateful and in memory: every mutation is validated against the contract's
 * schemas, checks `expectedVersion` like the server, and replays a repeated requestId.
 */

/* ----------------------------------------------------------------------------------------------
 * Synthetic screenshots (SVG, same-origin data URLs so the browser can redraw them on a canvas)
 * -------------------------------------------------------------------------------------------- */

const svgUrl = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
const font = `font-family="Inter, system-ui, sans-serif"`;

type MockRow = [string, string, string];
/** A desktop list with a side panel; `open` is the open row, `highlight` whether the list shows it. */
function listScreen({ title, columns, rows, open, highlight, panelTitle, panelMeta, coverList = false }: {
  title: string; columns: MockRow; rows: MockRow[]; open: number; highlight: boolean; panelTitle: string; panelMeta: string; coverList?: boolean;
}) {
  const width = 1440, height = 900, listWidth = coverList ? 560 : 820, rowHeight = 56, top = 132;
  const rowSvg = rows.map((row, index) => {
    const y = top + index * rowHeight, isOpen = index === open && highlight;
    return `<g>${isOpen ? `<rect x="0" y="${y}" width="${listWidth}" height="${rowHeight}" fill="#eff6ff"/><rect x="0" y="${y}" width="4" height="${rowHeight}" fill="#2563eb"/>` : ""}
      <text x="32" y="${y + 34}" font-size="18" fill="#171717" ${font}>${row[0]}</text>
      <text x="300" y="${y + 34}" font-size="18" fill="#404040" ${font}>${row[1]}</text>
      <text x="600" y="${y + 34}" font-size="18" fill="#404040" ${font}>${row[2]}</text>
      <line x1="0" x2="${listWidth}" y1="${y + rowHeight}" y2="${y + rowHeight}" stroke="#f0f0f0"/></g>`;
  }).join("");
  const panelX = coverList ? 420 : listWidth;
  return svgUrl(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <rect width="${width}" height="${height}" fill="#ffffff"/>
    <text x="32" y="56" font-size="24" font-weight="600" fill="#171717" ${font}>${title}</text>
    <text x="${listWidth - 220}" y="56" font-size="15" fill="#6b6b6b" ${font}>This week · All regions</text>
    <line x1="0" x2="${listWidth}" y1="84" y2="84" stroke="#e5e5e5"/>
    <text x="32" y="114" font-size="14" fill="#6b6b6b" ${font}>${columns[0]}</text><text x="300" y="114" font-size="14" fill="#6b6b6b" ${font}>${columns[1]}</text><text x="600" y="114" font-size="14" fill="#6b6b6b" ${font}>${columns[2]}</text>
    ${rowSvg}
    ${coverList ? `<rect x="${panelX - 24}" y="0" width="24" height="${height}" fill="#000000" opacity="0.06"/>` : ""}
    <rect x="${panelX}" y="0" width="${width - panelX}" height="${height}" fill="#ffffff"/>
    <line x1="${panelX}" x2="${panelX}" y1="0" y2="${height}" stroke="#e5e5e5"/>
    <text x="${panelX + 32}" y="60" font-size="24" font-weight="600" fill="#171717" ${font}>${panelTitle}</text>
    <text x="${panelX + 32}" y="92" font-size="15" fill="#6b6b6b" ${font}>${panelMeta}</text>
    <rect x="${panelX + 32}" y="124" width="${(width - panelX) * 0.7}" height="10" rx="4" fill="#e5e5e5"/>
    <rect x="${panelX + 32}" y="148" width="${(width - panelX) * 0.6}" height="10" rx="4" fill="#e5e5e5"/>
    <rect x="${panelX + 32}" y="172" width="${(width - panelX) * 0.45}" height="10" rx="4" fill="#e5e5e5"/>
    <text x="${panelX + 32}" y="240" font-size="15" fill="#404040" ${font}>Contact: jamie.rivera@example.com</text>
  </svg>`);
}

/** A phone-size screen: the list only, or the open item full screen with a back link. */
function phoneScreen(title: string, rows: string[], openTitle?: string) {
  const width = 390, height = 844;
  const body = openTitle
    ? `<text x="20" y="96" font-size="16" fill="#2563eb" ${font}>‹ Back to ${title}</text><text x="20" y="140" font-size="22" font-weight="600" fill="#171717" ${font}>${openTitle}</text><rect x="20" y="164" width="300" height="9" rx="4" fill="#e5e5e5"/><rect x="20" y="184" width="240" height="9" rx="4" fill="#e5e5e5"/>`
    : rows.map((row, index) => `<text x="20" y="${120 + index * 56}" font-size="16" fill="#171717" ${font}>${row}</text><line x1="0" x2="${width}" y1="${136 + index * 56}" y2="${136 + index * 56}" stroke="#f0f0f0"/>`).join("") + `<text x="20" y="70" font-size="20" font-weight="600" fill="#171717" ${font}>${title}</text>`;
  return svgUrl(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="#ffffff"/>${body}</svg>`);
}

/** A plain page mock for the simpler fixture checks. */
function pageScreen(title: string) {
  return svgUrl(`<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="800" viewBox="0 0 1280 800"><rect width="1280" height="800" fill="#ffffff"/>
    <text x="40" y="70" font-size="26" font-weight="600" fill="#171717" ${font}>${title}</text>
    <rect x="40" y="110" width="360" height="12" rx="4" fill="#d4d4d4"/><rect x="40" y="150" width="1200" height="200" rx="8" fill="#f4f4f5"/>
    <rect x="40" y="380" width="580" height="160" rx="8" fill="#f4f4f5"/><rect x="660" y="380" width="580" height="160" rx="8" fill="#f4f4f5"/></svg>`);
}

const requestRows: MockRow[] = [["Refund for order 1042", "Harbor Design", "Today"], ["Change billing email", "Northstar Labs", "Today"], ["Add two seats", "Acme Studio", "Yesterday"], ["Cancel annual plan", "Lumen Works", "Monday"]];
const exceptionRows: MockRow[] = [["#8807", "Address not found", "North"], ["#8812", "Late delivery", "East"], ["#8815", "Damaged parcel", "East"], ["#8821", "Late delivery", "West"]];

/* ----------------------------------------------------------------------------------------------
 * Stored state
 * -------------------------------------------------------------------------------------------- */

type Revision = BlueprintRevision & { content: BlueprintContent };
type Draft = { content: BlueprintContent; origin: "person" | "agent"; proposal: { screen: BlueprintScreenRef; reason: string; agent: string } | null; updatedAt: string; updatedBy: string };
type Stored = {
  id: string;
  status: BlueprintSummary["status"];
  parentId: string | null;
  version: number;
  revisions: Revision[];
  draft: Draft | null;
  archivedRedirect: string | null;
  updatedAt: string;
};

const NOW = Date.now();
const ago = (days: number, hours = 0) => new Date(NOW - days * 86_400_000 - hours * 3_600_000).toISOString();
const point = (id: string, text: string, method: CheckMethod, required = true, exampleId?: string): ChecklistPoint => ({ id, text, method, required, ...(exampleId ? { exampleId } : {}) });
const sketch = (id: string, verdict: BlueprintExample["verdict"], caption: string, template: Extract<BlueprintExample["image"], { type: "sketch" }>["template"], pointId?: string): BlueprintExample =>
  ({ id, verdict, caption, image: { type: "sketch", template }, ...(pointId ? { pointId } : {}) });

const assets = new Map<string, string>();
assets.set("bpa_requests-good-01", listScreen({ title: "Requests", columns: ["REQUEST", "CUSTOMER", "OPENED"], rows: requestRows, open: 1, highlight: true, panelTitle: "Change billing email", panelMeta: "Northstar Labs · opened today" }));
assets.set("bpa_requests-cover-01", listScreen({ title: "Requests", columns: ["REQUEST", "CUSTOMER", "OPENED"], rows: requestRows, open: 1, highlight: false, panelTitle: "Request details", panelMeta: "Opened today", coverList: true }));

const sidePanelPublished: BlueprintContent = {
  name: "List with side panel",
  kind: "list",
  useWhen: "Use this when people go through items one by one, like a queue of requests, and need the list to stay in view while they read each one.",
  examples: [
    { id: "good-queue", verdict: "do", caption: "The list stays put. The open item is highlighted, and the panel's title matches it.", image: { type: "asset", assetId: "bpa_requests-good-01" }, pointId: "open-highlighted" },
    sketch("bad-popup", "avoid", "The details open in a popup that hides the list, so you lose your place.", "list-popup", "list-and-item")
  ],
  checklist: [
    point("list-and-item", "The list and the open item are on screen together.", "screenshot"),
    point("open-highlighted", "The open item is highlighted in the list.", "screenshot", true, "good-queue"),
    point("no-stale-details", "Sorting or filtering never leaves the wrong item's details showing.", "interaction"),
    point("close-returns", "Closing the panel puts you back on the same row.", "interaction"),
    point("phone-full-screen", "On a phone, details open full screen with a clear way back to the list.", "phone", false)
  ],
  alternatives: [
    { when: "Each item needs several tabs of detail", blueprintId: "bp_list-full-page" },
    { when: "Details are only a line or two", blueprintId: "bp_list-inline-details" }
  ]
};
const sidePanelDraft: BlueprintContent = {
  ...sidePanelPublished,
  examples: [
    sidePanelPublished.examples[0],
    { id: "bad-cover", verdict: "avoid", caption: "The panel covers the list and has a generic title, so you can't tell which request you're reading.", image: { type: "asset", assetId: "bpa_requests-cover-01" }, pointId: "open-highlighted" }
  ],
  checklist: [
    sidePanelPublished.checklist[0],
    { ...sidePanelPublished.checklist[1], text: "The open item is highlighted in the list, and the panel's title names it." },
    ...sidePanelPublished.checklist.slice(2),
    point("action-labels", "Labels say what happens: “Remove from queue” is not “Delete request.”", "wording")
  ],
  alternatives: [sidePanelPublished.alternatives[0]]
};

function simpleContent(name: string, kind: BlueprintKind, useWhen: string, template: Extract<BlueprintExample["image"], { type: "sketch" }>["template"], points: Array<[string, CheckMethod]>): BlueprintContent {
  return {
    name, kind, useWhen,
    examples: [sketch("good-sketch", "do", `${name}, laid out the way agents should build it.`, template)],
    checklist: points.map(([text, method], index) => point(`point-${index + 1}`, text, method, index < 2)),
    alternatives: []
  };
}

const revision = (sequence: number, content: BlueprintContent, days: number, note: string | null, changes: BlueprintChange[] = []): Revision =>
  ({ id: `rev_${sequence}_${content.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, sequence, publishedAt: ago(days), publishedBy: "Andy", note, changes, content });

function published(id: string, content: BlueprintContent, days: number, extra: Partial<Stored> = {}): Stored {
  return { id, status: "active", parentId: null, version: 3, revisions: [revision(1, content, days + 30, "First version"), revision(2, content, days, null, [{ kind: "details", summary: "Reworded “Use this when…”" }])], draft: null, archivedRedirect: null, updatedAt: ago(days), ...extra };
}

function seedBlueprints(): Stored[] {
  const sidePanel = published("bp_list-side-panel", sidePanelPublished, 3, {
    version: 7,
    revisions: [
      revision(1, { ...sidePanelPublished, checklist: sidePanelPublished.checklist.slice(0, 3) }, 60, "First version from the pattern guide"),
      revision(2, { ...sidePanelPublished, checklist: sidePanelPublished.checklist.slice(0, 4) }, 24, "Agents kept closing the panel to the top of the list", [{ kind: "checklist", summary: "Added point 04 about closing the panel" }]),
      revision(3, sidePanelPublished, 3, null, [{ kind: "checklist", summary: "Added point 05 about phone screens" }])
    ],
    draft: { content: sidePanelDraft, origin: "person", proposal: null, updatedAt: ago(0, 1), updatedBy: "Andy" }
  });
  const supportInbox: Stored = {
    id: "bp_support-inbox", status: "active", parentId: "bp_list-side-panel", version: 2, archivedRedirect: null, updatedAt: ago(9), draft: null,
    revisions: [revision(1, {
      name: "Support inbox", kind: "list", useWhen: "Use this for support queues where agents answer customers one conversation at a time.",
      examples: [], checklist: [point("reply-box", "The reply box stays at the bottom of the open conversation.", "screenshot")], alternatives: []
    }, 9, "Built on List with side panel")]
  };
  return [
    sidePanel,
    supportInbox,
    published("bp_list-inline-details", simpleContent("List with inline details", "list", "Use this when a row opens right where it is, for short details that belong to that one item.", "list-inline", [["The opened row expands in place without moving other rows off screen.", "screenshot"], ["Only one row is open at a time.", "interaction"], ["The expanded details are at most a few lines.", "screenshot"]]), 12),
    published("bp_list-full-page", simpleContent("List that opens a full page", "list", "Use this when each item has enough history and detail to deserve a page of its own.", "list-full-page", [["The item page has a clear way back to the list, keeping filters.", "interaction"], ["The item page title names the item.", "screenshot"], ["On a phone, the back link stays visible.", "phone"]]), 20),
    published("bp_list-popup", simpleContent("List with a popup", "list", "Use this for a small, quick edit to one item that returns you to the same row.", "list-popup", [["The popup has at most a few fields.", "screenshot"], ["Closing the popup returns focus to the same row.", "interaction"], ["The save button says what it saves.", "wording"]]), 40),
    published("bp_page-settings", simpleContent("Settings page", "page", "Use this for settings: short explanations on the left, the controls they describe on the right.", "settings", [["Every control has a short explanation beside it.", "screenshot"], ["Changes say whether they are saved.", "wording"], ["On a phone, explanations sit above their controls.", "phone"]]), 6),
    published("bp_page-tabs", simpleContent("Page with tabs", "page", "Use this when a page shows a few views of the same thing, switched with tabs right under the title.", "tabs", [["Tabs sit directly under the page title.", "screenshot"], ["The selected tab is clear without colour alone.", "screenshot"], ["Switching tabs keeps your place on the page.", "interaction"]]), 15),
    published("bp_page-side-menu", simpleContent("Long page with a side menu", "page", "Use this for long pages with many named sections, with a menu that always shows where you are.", "side-menu", [["The side menu stays visible while you scroll.", "interaction"], ["The current section is marked in the menu.", "screenshot"]]), 30),
    published("bp_workspace-split", simpleContent("Workspace with a split view", "workspace", "Use this when people edit one thing while watching another, like a form beside its live preview.", "workspace-split", [["Both panes are visible at desktop width.", "screenshot"], ["The divider between panes can be moved.", "interaction"]]), 18),
    published("bp_workspace-tools", simpleContent("Workspace with tool panels", "workspace", "Use this for tools people keep open all day, with panels they can show and hide around a main area.", "custom", [["The main area keeps most of the screen.", "screenshot"], ["Hidden panels can be brought back from one place.", "interaction"]]), 45),
    published("bp_step-form", simpleContent("Step-by-step form", "step", "Use this when a task has to be done in order, one short step at a time.", "steps", [["People can see which step they are on and how many are left.", "screenshot"], ["Going back keeps what they already entered.", "interaction"], ["The last button says what will happen.", "wording"]]), 10),
    published("bp_step-review", simpleContent("Review before you confirm", "step", "Use this when people must check a summary before something hard to undo, like sending a payment.", "steps", [["The summary shows everything that will happen.", "screenshot"], ["The confirm button names the action.", "wording"]]), 25),
    {
      id: "bp_suggest-timeline", status: "suggested", parentId: null, version: 1, archivedRedirect: null, updatedAt: ago(1), revisions: [],
      draft: {
        origin: "agent", updatedAt: ago(1), updatedBy: "Agent",
        proposal: { screen: { route: "/shipments/:id/history", repository: "acme/delivery-web" }, reason: "The screen is a timeline of events for one shipment. None of the list blueprints fit a read-only history.", agent: "Claude Code" },
        content: { name: "Activity timeline", kind: "list", useWhen: "Use this when people read what happened to one record over time, newest first.", examples: [], checklist: [point("newest-first", "The newest event is at the top.", "screenshot"), point("event-actor", "Every event says who or what did it.", "screenshot")], alternatives: [] }
      }
    },
    {
      id: "bp_suggest-board", status: "suggested", parentId: null, version: 1, archivedRedirect: null, updatedAt: ago(4), revisions: [],
      draft: {
        origin: "agent", updatedAt: ago(4), updatedBy: "Agent",
        proposal: { screen: { route: "/claims/board", repository: "acme/claims-app" }, reason: "Claims move between columns by stage. A list with a side panel would hide the stages.", agent: "Codex" },
        content: { name: "Board with columns", kind: "workspace", useWhen: "Use this when items move through a few stages and people need to see every stage at once.", examples: [], checklist: [point("all-columns", "Every stage is visible as a column at desktop width.", "screenshot")], alternatives: [] }
      }
    },
    { ...published("bp_old-master-detail", simpleContent("Master–detail (old)", "list", "Use this for any list with details. Replaced by the more specific list blueprints.", "list-side-panel", [["The list is on the left.", "screenshot"]]), 120), status: "archived", archivedRedirect: "bp_list-side-panel" }
  ];
}

/* ----------------------------------------------------------------------------------------------
 * Checks
 * -------------------------------------------------------------------------------------------- */

type StoredCheck = BlueprintCheck & { blueprintId: string };

const result = (content: BlueprintContent, pointId: string, outcome: BlueprintPointResult["outcome"], extra: Partial<BlueprintPointResult> = {}): BlueprintPointResult => {
  const found = content.checklist.find((entry) => entry.id === pointId)!;
  return { pointId, pointText: found.text, method: found.method, required: found.required, outcome, now: null, shouldBe: null, reason: null, imageId: null, region: null, ...extra };
};
const counts = (results: BlueprintPointResult[]) => ({ pass: results.filter((r) => r.outcome === "pass").length, fail: results.filter((r) => r.outcome === "fail").length, unverified: results.filter((r) => r.outcome === "unverified").length });

function exceptionsCheck(id: string, days: number, hours: number, fixed: boolean): StoredCheck {
  const content = sidePanelPublished;
  const results = [
    result(content, "list-and-item", "pass"),
    fixed
      ? result(content, "open-highlighted", "pass")
      : result(content, "open-highlighted", "fail", {
        now: "Order #8812 is open on the right, but its row looks the same as every other row.",
        shouldBe: "Highlight the open row so people can see which order they're reading.",
        imageId: "desktop", region: { x: 0, y: 188, width: 820, height: 56 }
      }),
    result(content, "no-stale-details", "pass"),
    result(content, "close-returns", "pass"),
    result(content, "phone-full-screen", "unverified", { reason: "The agent only sent a desktop screenshot. Ask it to check the page at phone size too." })
  ];
  return {
    id, blueprintId: "bp_list-side-panel", blueprint: { id: "bp_list-side-panel", name: "List with side panel", kind: "list" }, revisionSequence: 3, outdated: false,
    screen: { route: "/exceptions", repository: "acme/delivery-web", file: "src/routes/exceptions/+page.svelte" }, counts: counts(results), createdAt: ago(days, hours),
    source: { agent: "Claude Code", sessionId: "sess_9f2c1d" }, returned: null, movedTo: null,
    images: [{ id: "desktop", label: "Exceptions, desktop", viewport: { width: 1440, height: 900 }, url: listScreen({ title: "Exceptions", columns: ["ORDER", "REASON", "REGION"], rows: exceptionRows, open: 1, highlight: fixed, panelTitle: "Late delivery · #8812", panelMeta: "East region · 2 days late" }) }],
    results, handoffReady: results.every((r) => !r.required || r.outcome === "pass")
  };
}

type Outcome = "pass" | "fail" | "outdated" | "unverified";
/** A compact check for blueprints whose screens only need to exist for health and listings. */
function simpleCheck(stored: Stored, index: number, route: string, repository: string, outcome: Outcome, days: number): StoredCheck {
  const content = stored.revisions.at(-1)!.content;
  const sequence = outcome === "outdated" ? Math.max(1, stored.revisions.length - 1) : stored.revisions.length;
  const results = content.checklist.map((entry, position) => {
    if (position === 0 && outcome === "fail") return result(content, entry.id, "fail", { now: "This part of the screen doesn't follow the blueprint yet.", shouldBe: entry.text, imageId: "desktop", region: { x: 40, y: 150, width: 1200, height: 200 } });
    if (position === content.checklist.length - 1 && outcome === "unverified") return result(content, entry.id, "unverified", { reason: "The agent didn't send what Bugspray needs to decide this point." });
    return result(content, entry.id, "pass");
  });
  return {
    id: `bpc_${stored.id.slice(3)}-${index}`, blueprintId: stored.id, blueprint: { id: stored.id, name: content.name, kind: content.kind }, revisionSequence: sequence,
    outdated: outcome === "outdated", screen: { route, repository }, counts: counts(results), createdAt: ago(days), source: { agent: "Claude Code", sessionId: null }, returned: null, movedTo: null,
    images: [{ id: "desktop", label: "Desktop", viewport: { width: 1280, height: 800 }, url: pageScreen(content.name) }], results,
    handoffReady: results.every((r) => !r.required || r.outcome === "pass")
  };
}

function seedChecks(blueprints: Stored[]): StoredCheck[] {
  const byId = new Map(blueprints.map((stored) => [stored.id, stored]));
  const sidePanel = byId.get("bp_list-side-panel")!;
  const checks: StoredCheck[] = [
    exceptionsCheck("bpc_exceptions-0004", 0, 2, false),
    // A reviewer sent this one back; the agent's next check (0004) still failed the same point.
    { ...exceptionsCheck("bpc_exceptions-0003", 1, 5, false), returned: { note: "Highlight the open row so people can see which order they're reading, then check the screen again.", by: "Andy Park", at: ago(1, 4) } },
    exceptionsCheck("bpc_exceptions-0002", 2, 3, false),
    exceptionsCheck("bpc_exceptions-0001", 6, 1, false),
    simpleCheck(sidePanel, 1, "/support/queue", "acme/helpdesk-app", "pass", 2),
    simpleCheck(sidePanel, 2, "/approvals", "acme/expenses-web", "pass", 7),
    simpleCheck(sidePanel, 3, "/review-inbox", "acme/content-hub", "outdated", 21),
    simpleCheck(sidePanel, 4, "/returns", "acme/delivery-web", "pass", 9),
    simpleCheck(sidePanel, 5, "/disputes", "acme/payments-web", "pass", 12)
  ];
  // The /approvals screen failed a point earlier in the month, so "Add example" has more than one failed check to offer.
  checks.push({ ...simpleCheck(sidePanel, 6, "/approvals", "acme/expenses-web", "fail", 11), images: [{ id: "desktop", label: "Approvals, desktop", viewport: { width: 1440, height: 900 }, url: listScreen({ title: "Approvals", columns: ["EXPENSE", "SUBMITTED BY", "AMOUNT"], rows: [["Team offsite", "Priya Shah", "$1,240"], ["Laptop stand", "Jamie Rivera", "$85"], ["Client dinner", "Sam Okafor", "$310"]], open: 0, highlight: false, panelTitle: "Expense", panelMeta: "Submitted 4 days ago", coverList: true }) }] });
  const plan: Record<string, Array<[string, string, Outcome, number]>> = {
    "bp_list-inline-details": [["/faq", "acme/help-center", "pass", 3], ["/team", "acme/admin-web", "pass", 6], ["/pricing/plans", "acme/marketing", "pass", 14]],
    "bp_list-full-page": [["/customers", "acme/crm", "pass", 2], ["/orders", "acme/shop-admin", "unverified", 4], ["/invoices", "acme/billing", "outdated", 30], ["/projects", "acme/pm-web", "pass", 8]],
    "bp_list-popup": [["/tags", "acme/content-hub", "pass", 5], ["/users", "acme/admin-web", "pass", 10]],
    "bp_page-settings": [["/settings/notifications", "acme/helpdesk-app", "fail", 1], ["/settings/billing", "acme/billing", "fail", 3], ["/settings/profile", "acme/admin-web", "pass", 6]],
    "bp_page-tabs": [["/customers/:id", "acme/crm", "pass", 2], ["/reports", "acme/analytics", "pass", 9]],
    "bp_page-side-menu": [["/docs/handbook", "acme/help-center", "pass", 11]],
    "bp_workspace-split": [["/templates/:id/edit", "acme/email-studio", "pass", 4]],
    "bp_step-form": [["/onboarding", "acme/signup", "pass", 5], ["/claims/new", "acme/claims-app", "fail", 2]],
    "bp_old-master-detail": [["/legacy/accounts", "acme/admin-web", "outdated", 140]]
  };
  for (const [id, screens] of Object.entries(plan)) {
    const stored = byId.get(id)!;
    screens.forEach(([route, repository, outcome, days], index) => checks.push(simpleCheck(stored, index + 1, route, repository, outcome, days)));
  }
  return checks;
}

/* ----------------------------------------------------------------------------------------------
 * Reads
 * -------------------------------------------------------------------------------------------- */

let blueprints: Stored[] = [];
let checks: StoredCheck[] = [];
const replays = new Map<string, BlueprintDetail>();
/** Check actions replay by requestId like the server's, answering with the check as it is now. */
const checkReplays = new Map<string, { hash: string; checkId: string }>();

function reset() {
  blueprints = seedBlueprints();
  checks = seedChecks(blueprints);
  replays.clear();
  checkReplays.clear();
}
reset();

const latestRevision = (stored: Stored) => stored.revisions.at(-1) ?? null;
const ownContent = (stored: Stored) => stored.draft?.content ?? latestRevision(stored)?.content ?? null;
const find = (id: string) => blueprints.find((stored) => stored.id === id);

function mustFind(id: string) {
  const stored = find(id);
  if (!stored) throw new ApiError("We couldn't find that blueprint. It may have been removed.", 404, { code: "not_found" });
  return stored;
}

function ref(stored: Stored): BlueprintRef {
  const content = ownContent(stored)!;
  return { id: stored.id, name: content.name, kind: content.kind };
}

const assetUrl = (assetId: string) => assets.get(assetId) ?? `/api/blueprint-assets/${encodeURIComponent(assetId)}`;

/** Own content plus the parent's published checklist, examples and alternatives, labelled as inherited. */
function resolve(stored: Stored, content: BlueprintContent): ResolvedBlueprintContent {
  const parent = stored.parentId ? find(stored.parentId) : undefined;
  const parentContent = parent ? latestRevision(parent)?.content : undefined;
  const from = parent ? ref(parent) : undefined;
  const alternative = (entry: BlueprintContent["alternatives"][number]) => { const target = find(entry.blueprintId); return { ...entry, blueprint: target ? ref(target) : null }; };
  const example = (entry: BlueprintExample) => ({ ...entry, imageUrl: entry.image.type === "asset" ? assetUrl(entry.image.assetId) : null });
  return {
    name: content.name, kind: content.kind, useWhen: content.useWhen,
    checklist: [...(parentContent?.checklist ?? []).map((entry) => ({ ...entry, inheritedFrom: from })), ...content.checklist],
    examples: [...(parentContent?.examples ?? []).map((entry) => ({ ...example(entry), inheritedFrom: from })), ...content.examples.map(example)],
    alternatives: [...(parentContent?.alternatives ?? []).map((entry) => ({ ...alternative(entry), inheritedFrom: from })), ...content.alternatives.map(alternative)]
  };
}

const sequenceOf = (stored: Stored) => latestRevision(stored)?.sequence ?? 0;
const summarize = (check: StoredCheck): BlueprintCheckSummary => {
  const { blueprintId: _b, source: _s, images: _i, results: _r, handoffReady: _h, ...summary } = check;
  return summary;
};
const isOutdated = (check: StoredCheck) => check.revisionSequence < sequenceOf(mustFind(check.blueprintId));
const screenKey = (screen: BlueprintScreenRef) => `${screen.repository ?? ""} ${screen.route}`;

function latestScreens(id: string): BlueprintScreen[] {
  const groups = new Map<string, StoredCheck[]>();
  checks.filter((check) => check.blueprintId === id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).forEach((check) => {
    const key = screenKey(check.screen);
    groups.set(key, [...(groups.get(key) ?? []), check]);
  });
  return [...groups.values()].map((group) => ({ screen: group[0].screen, latest: { ...summarize(group[0]), outdated: isOutdated(group[0]) }, earlierChecks: group.length - 1 }));
}

function health(id: string): BlueprintHealth {
  const screens = latestScreens(id);
  const tally = { screens: screens.length, needsFix: 0, passing: 0, outdated: 0, unverified: 0 };
  screens.forEach(({ latest }) => {
    if (latest.outdated) tally.outdated++;
    else if (latest.counts.fail) tally.needsFix++;
    else if (latest.counts.unverified) tally.unverified++;
    else tally.passing++;
  });
  return tally;
}

/** Plain-words differences between a draft and the published content; only the blueprint's own items. */
function diff(before: BlueprintContent | null, after: BlueprintContent): BlueprintChange[] {
  if (!before) return [{ kind: "details", summary: "New blueprint, not published yet" }];
  const changes: BlueprintChange[] = [];
  if (before.name !== after.name) changes.push({ kind: "details", summary: `Renamed to “${after.name}”` });
  if (before.kind !== after.kind) changes.push({ kind: "details", summary: "Changed the kind of page" });
  if (before.useWhen !== after.useWhen) changes.push({ kind: "details", summary: "Reworded “Use this when…”" });
  const label = (verdict: BlueprintExample["verdict"]) => verdict === "do" ? "“Do this”" : "“Not this”";
  // A removed example and an added one of the same kind read as one replacement; each removal pairs once.
  const removed = before.examples.filter((entry) => !after.examples.some((kept) => kept.id === entry.id));
  for (const example of after.examples) {
    const old = before.examples.find((entry) => entry.id === example.id);
    if (!old) {
      const pair = removed.findIndex((entry) => entry.verdict === example.verdict);
      changes.push({ kind: "example", summary: pair >= 0 ? `Replaced the ${label(example.verdict)} example` : `Added a ${label(example.verdict)} example` });
      if (pair >= 0) removed.splice(pair, 1);
    } else if (JSON.stringify(old) !== JSON.stringify(example)) changes.push({ kind: "example", summary: `Edited a ${label(example.verdict)} example` });
  }
  removed.forEach((example) => changes.push({ kind: "example", summary: `Removed a ${label(example.verdict)} example` }));
  after.checklist.forEach((entry, index) => {
    const number = String(index + 1).padStart(2, "0");
    const old = before.checklist.find((candidate) => candidate.id === entry.id);
    if (!old) changes.push({ kind: "checklist", summary: `Added point ${number}` });
    else if (old.text !== entry.text) changes.push({ kind: "checklist", summary: `Reworded point ${number}` });
    else if (old.method !== entry.method || old.required !== entry.required || old.exampleId !== entry.exampleId) changes.push({ kind: "checklist", summary: `Changed how point ${number} is checked` });
  });
  before.checklist.forEach((entry) => { if (!after.checklist.some((candidate) => candidate.id === entry.id)) changes.push({ kind: "checklist", summary: `Deleted “${entry.text}”` }); });
  if (after.checklist.length === before.checklist.length && after.checklist.some((entry, index) => before.checklist[index]?.id !== entry.id) && after.checklist.every((entry) => before.checklist.some((old) => old.id === entry.id))) {
    changes.push({ kind: "checklist", summary: "Reordered the checklist" });
  }
  if (JSON.stringify(before.alternatives) !== JSON.stringify(after.alternatives)) changes.push({ kind: "alternative", summary: "Changed “Pick a different blueprint when”" });
  return changes;
}

function detail(stored: Stored): BlueprintDetail {
  const live = latestRevision(stored);
  const publishedContent = live?.content ?? null;
  const changes = stored.draft ? diff(publishedContent, stored.draft.content) : [];
  const checklistChanged = changes.some((change) => change.kind === "checklist" && !change.summary.startsWith("Deleted") && change.summary !== "Reordered the checklist");
  return {
    id: stored.id,
    status: stored.status,
    parent: stored.parentId && find(stored.parentId) ? ref(find(stored.parentId)!) : null,
    children: blueprints.filter((child) => child.parentId === stored.id && child.status !== "archived").map(ref),
    archivedRedirect: stored.archivedRedirect && find(stored.archivedRedirect) ? ref(find(stored.archivedRedirect)!) : null,
    version: stored.version,
    published: live ? { revisionId: live.id, sequence: live.sequence, content: resolve(stored, live.content), publishedAt: live.publishedAt, publishedBy: live.publishedBy } : null,
    draft: stored.draft ? {
      content: resolve(stored, stored.draft.content), origin: stored.draft.origin, proposal: stored.draft.proposal, changes,
      screensToRecheck: checklistChanged ? latestScreens(stored.id).length : 0, updatedAt: stored.draft.updatedAt, updatedBy: stored.draft.updatedBy
    } : null,
    health: health(stored.id),
    capabilities: { canEdit: true }
  };
}

function summary(stored: Stored): BlueprintSummary {
  const live = latestRevision(stored)?.content;
  const shown = live ?? stored.draft!.content;
  const resolved = resolve(stored, shown);
  const cover = resolved.examples.find((example) => example.verdict === "do")?.image ?? null;
  const parent = stored.parentId ? find(stored.parentId) : undefined;
  return { id: stored.id, name: shown.name, kind: shown.kind, status: stored.status, useWhen: shown.useWhen, parent: parent ? ref(parent) : null, cover, hasDraft: Boolean(stored.draft), health: health(stored.id), updatedAt: stored.updatedAt };
}

/* ----------------------------------------------------------------------------------------------
 * Mutations
 * -------------------------------------------------------------------------------------------- */

const wait = (ms = 140) => new Promise((done) => setTimeout(done, ms));

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const fieldErrors: Record<string, string[]> = {};
  parsed.error.issues.forEach((issue) => { const key = issue.path.join(".") || "body"; (fieldErrors[key] ??= []).push(issue.message); });
  throw new ApiError("Some of this blueprint isn't valid yet. Check the highlighted fields.", 400, { code: "validation_failed", fieldErrors });
}

/** Applies a versioned mutation once; a repeated requestId replays the first answer like the server. */
async function mutate(id: string, body: { requestId: string; expectedVersion: number }, change: (stored: Stored) => void) {
  await wait();
  const replay = replays.get(body.requestId);
  if (replay) return replay;
  const stored = mustFind(id);
  if (body.expectedVersion !== stored.version) {
    throw new ApiError("This blueprint changed since you opened it.", 409, { code: "version_conflict", conflict: { currentVersion: stored.version } });
  }
  change(stored);
  stored.version++;
  stored.updatedAt = new Date().toISOString();
  const answer = detail(stored);
  replays.set(body.requestId, answer);
  return answer;
}

const starterPoints: Record<BlueprintKind, Array<[string, CheckMethod]>> = {
  list: [["People can see which item is open.", "screenshot"], ["Sorting and filtering keep the open item in view or close it.", "interaction"], ["On a phone, the list and the details each get the full screen.", "phone"]],
  page: [["The page title says what the page is for.", "screenshot"], ["Sections are in the order people need them.", "screenshot"], ["Buttons say what they do.", "wording"]],
  workspace: [["The main work area keeps most of the screen.", "screenshot"], ["Panels people hide can be brought back from one place.", "interaction"]],
  step: [["People can see which step they are on and how many are left.", "screenshot"], ["Going back keeps what they already entered.", "interaction"], ["The last button says what will happen.", "wording"]]
};
const starterSketch: Record<BlueprintKind, Extract<BlueprintExample["image"], { type: "sketch" }>["template"]> = { list: "list-side-panel", page: "settings", workspace: "workspace-split", step: "steps" };

let created = 0;
let rechecked = 0;

function mustFindCheck(checkId: string) {
  const found = checks.find((check) => check.id === checkId);
  if (!found) throw new ApiError("We couldn't find that check.", 404, { code: "not_found" });
  return found;
}
const checkAnswer = (found: StoredCheck): BlueprintCheck => { const { blueprintId: _b, ...check } = found; return { ...check, outdated: isOutdated(found) }; };

/** Runs a check action once per requestId; a repeat with the same body answers with the check as it is now. */
function checkAction(requestId: string, body: unknown, act: () => StoredCheck): BlueprintCheck {
  const hash = JSON.stringify(body), replay = checkReplays.get(requestId);
  if (replay && replay.hash !== hash) throw new ApiError("This request ID was already used for different content.", 409, { code: "request_conflict" });
  if (replay) return checkAnswer(mustFindCheck(replay.checkId));
  const result = act();
  checkReplays.set(requestId, { hash, checkId: result.id });
  return checkAnswer(result);
}
const alreadyMoved = () => new ApiError("This check was already re-checked against another blueprint. Open the new check instead.", 409, { code: "rechecked" });

/** Sample grading for a re-check: the fixtures have no Clef, so only what the sample screenshots plainly show passes. */
function sampleResults(content: ResolvedBlueprintContent, images: BlueprintCheck["images"]): BlueprintPointResult[] {
  const phone = images.some((image) => image.viewport.width <= PHONE_MAX_WIDTH);
  return content.checklist.map((entry) => {
    const base = { pointId: entry.id, pointText: entry.text, method: entry.method, required: entry.required, now: null, shouldBe: null, imageId: null, region: null };
    if (entry.method === "screenshot" || (entry.method === "phone" && phone)) return { ...base, outcome: "pass", reason: null };
    const reason = entry.method === "phone" ? `No phone-size screenshot was sent. Take one at ${PHONE_MAX_WIDTH} pixels wide or narrower and check again.`
      : entry.method === "wording" ? "The agent didn't send the screen's visible wording (button labels, headings, messages), so it couldn't be read."
        : "Bugspray needs to try this itself in the browser, and the agent didn't send that click-through.";
    return { ...base, outcome: "unverified", reason };
  });
}
const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "blueprint";

export const fixtureBlueprintClient: BlueprintClient = {
  async list(filter) {
    await wait();
    const status = filter.status ?? "active";
    const items = blueprints.filter((stored) => stored.status === status && (!filter.kind || ownContent(stored)!.kind === filter.kind)).map(summary);
    return { items, suggestionsWaiting: blueprints.filter((stored) => stored.status === "suggested").length, capabilities: { canEdit: true } };
  },
  async get(id) {
    await wait();
    return detail(mustFind(id));
  },
  async create(body) {
    await wait();
    const input = parse(createBlueprintSchema, body);
    const replay = replays.get(input.requestId);
    if (replay) return replay;
    created++;
    let content: BlueprintContent;
    let parentId: string | null = null;
    if (input.start === "scratch") {
      const name = input.name ?? `New ${blueprintKinds.includes(input.kind) ? input.kind : "list"} blueprint`;
      content = {
        name, kind: input.kind, useWhen: "Use this when…",
        examples: [sketch("example-1", "do", "A sketch of the layout. Replace it with a real screenshot when you have one.", starterSketch[input.kind])],
        checklist: starterPoints[input.kind].map(([text, method], index) => point(`point-${index + 1}`, text, method, index < 2)),
        alternatives: []
      };
    } else {
      const parent = mustFind(input.parentId);
      parentId = parent.id;
      content = { name: input.name, kind: ownContent(parent)!.kind, useWhen: `Use this for ${input.name} screens.`, examples: [], checklist: [], alternatives: [] };
    }
    const stored: Stored = { id: `bp_${slug(content.name)}-${created}${Date.now().toString(36).slice(-4)}`, status: "active", parentId, version: 1, revisions: [], archivedRedirect: null, updatedAt: new Date().toISOString(), draft: { content, origin: "person", proposal: null, updatedAt: new Date().toISOString(), updatedBy: "You" } };
    blueprints.push(stored);
    const answer = detail(stored);
    replays.set(input.requestId, answer);
    return answer;
  },
  async saveDraft(id, body) {
    const input = parse(saveDraftSchema, body);
    return mutate(id, input, (stored) => {
      stored.draft = { origin: stored.draft?.origin ?? "person", proposal: stored.draft?.proposal ?? null, content: input.content, updatedAt: new Date().toISOString(), updatedBy: "You" };
    });
  },
  async discardDraft(id, body) {
    const input = parse(discardDraftSchema, body);
    return mutate(id, input, (stored) => {
      // Like the server: a never-published blueprint's draft is all there is, so it is archived, not discarded.
      if (!stored.revisions.length) throw new ApiError("This blueprint has never been published, so its draft is all there is. Archive it instead.", 409, { code: "never_published" });
      stored.draft = null;
    });
  },
  async publish(id, body) {
    const input = parse(publishBlueprintSchema, body);
    return mutate(id, input, (stored) => {
      if (!stored.draft) throw new ApiError("There's nothing to publish: this blueprint has no draft.", 409, { code: "no_draft" });
      const changes = diff(latestRevision(stored)?.content ?? null, stored.draft.content);
      stored.revisions.push(revision(sequenceOf(stored) + 1, stored.draft.content, 0, input.note ?? null, changes));
      stored.revisions.at(-1)!.publishedAt = new Date().toISOString();
      stored.revisions.at(-1)!.publishedBy = "You";
      stored.draft = null;
      stored.status = "active";
    });
  },
  async archive(id, body) {
    const input = parse(archiveBlueprintSchema, body);
    return mutate(id, input, (stored) => {
      if (input.redirectTo === id) throw new ApiError("Point agents at a different blueprint.", 400, { code: "validation_failed", fieldErrors: { redirectTo: ["Pick a different blueprint."] } });
      stored.status = "archived";
      stored.archivedRedirect = input.redirectTo ?? null;
      blueprints.filter((child) => child.parentId === id).forEach((child) => { child.status = "archived"; child.version++; });
    });
  },
  async restore(id, body) {
    const input = parse(restoreBlueprintSchema, body);
    return mutate(id, input, (stored) => { stored.status = "active"; stored.archivedRedirect = null; });
  },
  async revisions(id) {
    await wait();
    return mustFind(id).revisions.map(({ content: _c, ...entry }) => entry).reverse();
  },
  async screens(id) {
    await wait();
    mustFind(id);
    return latestScreens(id);
  },
  async checks(id, query) {
    await wait();
    const all = checks.filter((check) => check.blueprintId === id && (!query.route || check.screen.route === query.route)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const start = Number(query.cursor ?? 0), limit = query.limit ?? 25;
    const items = all.slice(start, start + limit).map((check) => ({ ...summarize(check), outdated: isOutdated(check) }));
    return { items, nextCursor: start + limit < all.length ? String(start + limit) : null };
  },
  async failedChecks(id, days) {
    await wait();
    const since = Date.now() - days * 86_400_000;
    return checks.filter((check) => check.blueprintId === id && check.counts.fail > 0 && Date.parse(check.createdAt) >= since)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((check) => ({ ...summarize(check), outdated: isOutdated(check) }));
  },
  async check(checkId) {
    await wait();
    const found = checks.find((check) => check.id === checkId);
    if (!found) throw new ApiError("We couldn't find that check.", 404, { code: "not_found" });
    return checkAnswer(found);
  },
  async returnCheck(checkId, body) {
    await wait();
    const input = parse(returnBlueprintCheckSchema, body);
    return checkAction(input.requestId, { checkId, input }, () => {
      const found = mustFindCheck(checkId);
      if (found.movedTo) throw alreadyMoved();
      found.returned = { note: input.note, by: "You", at: new Date().toISOString() };
      return found;
    });
  },
  async recheck(checkId, body) {
    await wait(400);
    const input = parse(recheckBlueprintCheckSchema, body);
    return checkAction(input.requestId, { checkId, input }, () => {
      const found = mustFindCheck(checkId);
      if (found.movedTo) throw alreadyMoved();
      const target = find(input.blueprintId);
      const wrong = (message: string) => new ApiError(message, 400, { code: "validation_failed", fieldErrors: { blueprintId: [message] } });
      if (!target) throw wrong("No blueprint has this ID.");
      if (target.id === found.blueprintId) throw wrong("This screen was already checked against this blueprint. Choose a different one.");
      const revision = latestRevision(target);
      if (target.status !== "active" || !revision) throw wrong("Choose an active, published blueprint.");
      const results = sampleResults(resolve(target, revision.content), found.images);
      rechecked++;
      const next: StoredCheck = {
        id: `bpc_recheck-${rechecked}${Date.now().toString(36).slice(-4)}`, blueprintId: target.id, blueprint: ref(target), revisionSequence: revision.sequence, outdated: false,
        screen: found.screen, counts: counts(results), createdAt: new Date().toISOString(), source: found.source, returned: null, movedTo: null,
        images: found.images, results, handoffReady: results.every((r) => !r.required || r.outcome === "pass")
      };
      checks.push(next);
      found.movedTo = { checkId: next.id, blueprint: ref(target) };
      return next;
    });
  },
  async uploadAsset(image) {
    await wait(300);
    if (!(ASSET_TYPES as readonly string[]).includes(image.type)) throw new ApiError("Upload a PNG, JPEG or WebP image.", 415, { code: "unsupported_media_type" });
    if (image.size > MAX_ASSET_BYTES) throw new ApiError("The image is larger than 2 MB. Use a smaller screenshot.", 413, { code: "payload_too_large" });
    const assetId = `bpa_upload-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    assets.set(assetId, URL.createObjectURL(image));
    return { assetId };
  },
  assetUrl
};

/** Development hooks: `bugsprayBlueprintFixtures.bumpVersion(id)` simulates another editor; `reset()` restores the seed. */
export const fixtureControls = {
  reset,
  bumpVersion(id: string) { const stored = mustFind(id); stored.version++; return stored.version; }
};
if (typeof window !== "undefined") (window as unknown as Record<string, unknown>).bugsprayBlueprintFixtures = fixtureControls;
