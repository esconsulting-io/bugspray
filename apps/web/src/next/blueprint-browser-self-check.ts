import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium, expect, type Locator, type Page } from "@playwright/test";
import type {
  BlueprintCheck, BlueprintDetail, BlueprintList, BlueprintPointResult, BlueprintScreen, EvaluateBlueprintCheck, ResolvedBlueprintContent, SubmitBlueprintCheck
} from "../../../shared/blueprints.js";
import { evaluateBlueprintCheck } from "../../../server/src/blueprint-check.js";
import { starterBlueprintId, starterContentFor, starterLibrary } from "../../../server/src/blueprint-starter.js";
import { withCatalogServer } from "../../../server/src/catalog-api-self-check.js";
import { createSqliteCatalogStore } from "../../../server/src/catalog-sqlite.js";
import { localBlueprintAssetStorage } from "../../../server/src/blueprints-local-assets.js";
import { createBlueprints } from "../../../server/src/blueprints.js";
import { toEditableContent } from "./blueprint-model.js";

// Setup: pnpm exec playwright install chromium
// Walks every Blueprints screen against a real local Bugspray server (isolated data directory, free port, repro
// execution off) and checks each outcome through both the UI and the HTTP API. Screenshots go to BLUEPRINTS_QA_OUTPUT.
//
// A local server has no checking model, so every real check comes back "couldn't tell". The one failing check is
// stored in-process through the domain's own submitCheck, on the server's SQLite file and asset folder, with a stub
// evaluator in place of the model. Everything else goes through the public HTTP API or the UI.
const output = process.env.BLUEPRINTS_QA_OUTPUT || path.join(tmpdir(), "bugspray-blueprints-qa");
await mkdir(output, { recursive: true });
const shot = (page: Page, name: string) => page.screenshot({ path: path.join(output, `${name}.png`), fullPage: true });

const SIDE_PANEL = starterBlueprintId("List with side panel");
const FULL_PAGE = starterBlueprintId("List that opens a full page");
/** The failing row in the seeded screenshot, in image pixels of a 1440×900 PNG. */
const FAILED_ROW = { x: 0, y: 188, width: 820, height: 56 };
const FAILED_PANEL = { x: 900, y: 120, width: 480, height: 300 };

/* ----------------------------------------------------------------------------------------------
 * HTTP helpers
 * -------------------------------------------------------------------------------------------- */

type Api = <T>(route: string, init?: RequestInit) => Promise<T>;
function apiFor(base: string): Api {
  return async <T>(route: string, init?: RequestInit) => {
    const response = await fetch(`${base}${route}`, { ...init, headers: { "Content-Type": "application/json", ...init?.headers } });
    const text = await response.text();
    assert.ok(response.ok, `${init?.method ?? "GET"} ${route} answered ${response.status}: ${text}`);
    return JSON.parse(text) as T;
  };
}

/* ----------------------------------------------------------------------------------------------
 * Seeding
 * -------------------------------------------------------------------------------------------- */

/** A real 1440×900 PNG: a list on the left, a panel on the right, and a white middle band the redaction test paints over. */
async function screenshotPng(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.setContent(`<body style="margin:0;background:#fff;font:14px sans-serif">
    <div style="height:64px;background:#e5e5e5"></div>
    ${Array.from({ length: 5 }, (_, index) => `<div style="position:absolute;left:0;top:${132 + index * 56}px;width:820px;height:48px;background:${index === 1 ? "#fecaca" : "#f4f4f5"}">Row ${index + 1}</div>`).join("")}
    <div style="position:absolute;left:900px;top:120px;width:480px;height:300px;background:#dbeafe">Panel</div>
    <div style="position:absolute;left:0;top:640px;width:1440px;height:120px;background:#d4d4d4"></div>
  </body>`);
  const png = await page.screenshot({ type: "png" });
  await page.setViewportSize({ width: 1440, height: 900 });
  return png;
}

/**
 * Stores a check through the domain's own submitCheck, on the server's SQLite file and asset folder: the same call and
 * storage as POST /api/blueprint-checks, with `evaluate` standing in for the checking model local Node doesn't have.
 */
async function seedCheck(base: string, directory: string, evaluate: EvaluateBlueprintCheck, evidence: SubmitBlueprintCheck) {
  const database = new DatabaseSync(path.join(directory, "qa.sqlite"));
  database.exec("PRAGMA busy_timeout = 5000");
  try {
    const blueprints = createBlueprints(createSqliteCatalogStore(database), { principal: "service:seed", author: "Seeded agent", canWrite: true, baseUrl: base }, {
      assets: localBlueprintAssetStorage(directory), evaluate, judge: async () => ({ decision: "pass", confidence: 1 }),
      starter: { contentFor: starterContentFor, library: starterLibrary }
    });
    return await blueprints.submitCheck(evidence);
  } finally {
    database.close();
  }
}

/** A check with real failures on the List with side panel starter; only the evaluator is a stub. */
async function seedFailingCheck(base: string, directory: string, png: Buffer) {
  const evaluate: EvaluateBlueprintCheck = async ({ content }) => {
    const screenshotPoints = content.checklist.filter((point) => point.method === "screenshot");
    const failing = new Map([[screenshotPoints[0].id, FAILED_ROW], [screenshotPoints[1].id, FAILED_PANEL]]);
    const unclear = content.checklist.find((point) => !failing.has(point.id))!.id;
    return content.checklist.map((point): BlueprintPointResult => {
      const region = failing.get(point.id) ?? null;
      const outcome = region ? "fail" : point.id === unclear ? "unverified" : "pass";
      return {
        pointId: point.id, pointText: point.text, method: point.method, required: point.required, outcome,
        now: region ? `The area at ${region.x},${region.y} doesn't follow the blueprint.` : null, shouldBe: region ? "Follow the blueprint here." : null,
        reason: outcome === "unverified" ? "No phone-size screenshot was sent." : null, imageId: region ? "desktop" : null, region
      };
    });
  };
  return seedCheck(base, directory, evaluate, {
    blueprintId: SIDE_PANEL, screen: { route: "/exceptions", repository: "acme/ops" }, source: { agent: "Seeded agent", sessionId: "seed-session-1" },
    screenshots: [{ id: "desktop", label: "Exceptions", viewport: { width: 1440, height: 900 }, contentType: "image/png", base64: png.toString("base64") }]
  });
}

/**
 * A desktop-only check graded by the real evaluator with a judge that passes every point it is asked about, and every
 * click-through counted as passed, so the only points left are the phone points it scopes out.
 */
async function seedDesktopCheck(base: string, directory: string, png: Buffer, route: string) {
  const evaluate: EvaluateBlueprintCheck = async (input, judge) => (await evaluateBlueprintCheck(input, judge))
    .map((result) => result.outcome === "unverified" ? { ...result, outcome: "pass", reason: null } : result);
  return seedCheck(base, directory, evaluate, {
    blueprintId: SIDE_PANEL, screen: { route, repository: "acme/ops" }, source: { agent: "Seeded agent", sessionId: "seed-session-2" }, widths: "desktop",
    screenshots: [{ id: "desktop", label: "Desk queue", viewport: { width: 1440, height: 900 }, contentType: "image/png", base64: png.toString("base64") }]
  });
}

/* ----------------------------------------------------------------------------------------------
 * Page helpers
 * -------------------------------------------------------------------------------------------- */

/** Chooses an option in an Acorn Select: its trigger is a combobox named by the label, its options a listbox. */
async function chooseOption(page: Page, scope: Page | Locator, label: string, option: string) {
  const combobox = scope.getByRole("combobox", { name: label, exact: true });
  await combobox.click();
  const listboxId = await combobox.getAttribute("aria-controls");
  assert.ok(listboxId, `${label} controls a listbox`);
  await page.locator(`[id="${listboxId}"]`).getByRole("option", { name: option, exact: true }).click();
  await expect(combobox).toContainText(option);
}

const saved = (page: Page) => expect(page.getByRole("status").filter({ hasText: /^Saved / })).toBeVisible({ timeout: 10_000 });

/** Waits until the saved draft satisfies `test`, then returns it. */
async function draftWhere(api: Api, id: string, test: (detail: BlueprintDetail) => boolean, message: string) {
  await expect.poll(async () => test(await api<BlueprintDetail>(`/api/blueprints/${id}`)), { message, timeout: 10_000 }).toBe(true);
  return api<BlueprintDetail>(`/api/blueprints/${id}`);
}

const blueprintIdFrom = (page: Page) => {
  const match = new URL(page.url()).pathname.match(/\/next\/blueprints\/(bp_[^/]+)/);
  assert.ok(match, `a blueprint URL: ${page.url()}`);
  return match[1];
};

/* ----------------------------------------------------------------------------------------------
 * Journeys
 * -------------------------------------------------------------------------------------------- */

async function libraryJourney(base: string, page: Page, api: Api) {
  await page.goto(`${base}/next/blueprints`);
  const navigation = page.getByRole("navigation", { name: "Bugspray" });
  await expect(navigation.getByRole("link", { name: "Blueprints", exact: true })).toHaveAttribute("aria-current", "page");

  const list = await api<BlueprintList>("/api/blueprints");
  assert.equal(list.items.length, starterLibrary().length, "the starter library seeded itself on first read");
  for (const group of ["Lists", "Pages", "Workspaces", "Step by step"]) await expect(page.getByRole("heading", { level: 2, name: group, exact: true })).toBeVisible();
  for (const item of list.items) await expect(page.locator(`section[aria-labelledby="blueprint-group-${item.kind}"] a[href="/next/blueprints/${item.id}"]`)).toContainText(item.name);
  const sidePanel = page.getByRole("link", { name: /^List with side panel/ });
  await expect(sidePanel).toContainText("1 screen");
  await expect(sidePanel).toContainText("1 needs a fix");
  await expect(page.getByRole("link", { name: /^Page with tabs/ })).toContainText("0 screens");
  await expect(page.getByRole("link", { name: /^Page with tabs/ })).toContainText("Not used yet");
  await expect(page.getByText("Need something more specific?")).toBeVisible();
  await expect(page.getByText("Sample data")).toHaveCount(0);
  await shot(page, "library");

  await page.getByRole("tab", { name: /^Pages/ }).click();
  await expect(page).toHaveURL(/kind=page/);
  await expect(page.getByRole("heading", { level: 2, name: "Lists", exact: true })).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 2, name: "Pages", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: /^Page with tabs/ })).toBeVisible();
  await page.getByRole("tab", { name: /^All/ }).click();
  await expect(page).not.toHaveURL(/kind=/);

  const search = page.getByRole("searchbox", { name: "Search blueprints" });
  await search.fill("side panel");
  await expect(page.getByRole("link", { name: /^List with side panel/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /^Page with tabs/ })).toHaveCount(0);
  await search.fill("nothing like this");
  await expect(page.getByRole("heading", { name: /No blueprints match/ })).toBeVisible();
  await page.locator("acorn-empty-state").getByRole("button", { name: "Clear search" }).click();
  await expect(search).toHaveValue("");
  await expect(page.getByRole("link", { name: /^Page with tabs/ })).toBeVisible();
}

async function explainerJourney(base: string, page: Page) {
  await page.goto(`${base}/next/blueprints`);
  await page.getByRole("button", { name: "How agents use these" }).click();
  await expect(page).toHaveURL(/\/next\/blueprints\/how-it-works$/);
  await expect(page.getByRole("heading", { level: 1, name: "A blueprint is used while an agent is building a screen" })).toBeVisible();
  await expect(page.getByRole("list", { name: "How a blueprint is used" }).getByRole("listitem")).toHaveCount(5);
  await shot(page, "explainer");
  await page.getByRole("link", { name: "Back to the blueprints library" }).click();
  await expect(page).toHaveURL(/\/next\/blueprints$/);
}

/** E1 → draft editor → every editing control, publish, history, screens and specific versions. Returns the new ID. */
async function scratchJourney(base: string, page: Page, api: Api, png: Buffer) {
  await page.goto(`${base}/next/blueprints`);
  await page.getByRole("button", { name: "New blueprint" }).click();
  const dialog = page.getByRole("dialog", { name: "New blueprint" });
  await expect(dialog.getByRole("radio", { name: /Start from scratch/ })).toBeChecked();
  await dialog.getByText("List", { exact: true }).click();
  await shot(page, "new-blueprint");
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(page).toHaveURL(/\/next\/blueprints\/bp_[^/]+\/draft$/);
  const id = blueprintIdFrom(page);
  await expect(page.getByText("This blueprint isn't published yet.")).toBeVisible();

  // A new blueprint starts with no examples, so nothing placeholder-like can be published to agents.
  let detail = await api<BlueprintDetail>(`/api/blueprints/${id}`);
  assert.equal(detail.draft?.content.examples.length, 0, "a scratch blueprint starts with no examples");
  assert.equal(detail.published, null);
  await expect(page.getByText("No examples yet.")).toBeVisible();
  const starterPoints = detail.draft!.content.checklist;
  assert.ok(starterPoints.length >= 3);

  // Rename and "Use this when…": autosave shows, and the server has both.
  await page.getByRole("textbox", { name: "Blueprint name" }).fill("Billing exceptions queue");
  await page.getByRole("textbox", { name: "Use this when…" }).fill("Finance staff work through billing exceptions one at a time.");
  await saved(page);
  detail = await draftWhere(api, id, (next) => next.draft?.content.name === "Billing exceptions queue" && next.draft.content.useWhen.startsWith("Finance staff"), "the rename and use-when saved");

  // A click-through point with a probe.
  await page.locator("#add-point").click();
  const newNumber = String(starterPoints.length + 1).padStart(2, "0");
  const text = page.getByLabel(`Point ${newNumber} — what must be true`);
  await expect(text).toBeFocused();
  await text.fill("Clicking an exception row opens it beside the list.");
  await page.getByText("Click through it", { exact: true }).click();
  await chooseOption(page, page, `Click-through for point ${newNumber}`, "Clicking a row opens it, and controls inside a row don't");
  detail = await draftWhere(api, id, (next) => next.draft!.content.checklist.some((point) => point.method === "interaction" && point.probe === "row-opens-record" && point.text.startsWith("Clicking an exception row")), "the click-through point saved with its probe");
  const added = detail.draft!.content.checklist.find((point) => point.probe === "row-opens-record")!;
  assert.equal(detail.draft!.content.checklist.at(-1)!.id, added.id);

  // Move it up one.
  await page.getByRole("button", { name: `Move point ${newNumber} up` }).click();
  const movedNumber = String(starterPoints.length).padStart(2, "0");
  await expect(page.getByLabel(`Point ${movedNumber} — what must be true`)).toHaveValue("Clicking an exception row opens it beside the list.");
  detail = await draftWhere(api, id, (next) => next.draft!.content.checklist.at(-2)?.id === added.id, "the point moved up");
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("button", { name: new RegExp(`^Edit point ${movedNumber}: Clicking an exception row`) })).toBeFocused();

  // Delete the first point.
  const first = starterPoints[0];
  await page.getByRole("button", { name: `Edit point 01: ${first.text}` }).click();
  await page.getByRole("button", { name: "Delete point" }).click();
  await expect(page.getByRole("button", { name: `Edit point 01: ${first.text}` })).toHaveCount(0);
  detail = await draftWhere(api, id, (next) => !next.draft!.content.checklist.some((point) => point.id === first.id), "the first point was deleted");

  // Toggle "Must pass" off on the (new) first point.
  const second = starterPoints[1];
  assert.equal(second.required, true);
  await page.getByRole("button", { name: `Edit point 01: ${second.text}` }).click();
  const mustPass = page.getByRole("switch", { name: "Must pass before hand-off" });
  await expect(mustPass).toBeChecked();
  await mustPass.click();
  await expect(mustPass).not.toBeChecked();
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("button", { name: `Edit point 01: ${second.text}` })).toContainText("Optional: reported, never blocks hand-off");
  detail = await draftWhere(api, id, (next) => next.draft!.content.checklist.find((point) => point.id === second.id)?.required === false, "the point became optional");

  // An alternative.
  await page.getByRole("button", { name: "+ Add one" }).click();
  await page.getByRole("textbox", { name: "When to pick a different blueprint" }).fill("Each exception needs a side panel with the full invoice.");
  await chooseOption(page, page, "Blueprint to pick instead", "List with side panel");
  detail = await draftWhere(api, id, (next) => next.draft!.content.alternatives.some((alternative) => alternative.blueprintId === SIDE_PANEL && alternative.when.startsWith("Each exception")), "the alternative saved");
  await shot(page, "editor");

  // A "Do this" example from an upload, with a private area painted over.
  await page.getByRole("button", { name: "Add a “Do this” example" }).click();
  const example = page.getByRole("dialog", { name: "Add a “Do this” example" });
  await expect(example.getByRole("radio", { name: "Upload a screenshot" })).toBeChecked();
  await example.getByLabel("Screenshot", { exact: true }).setInputFiles({ name: "billing.png", mimeType: "image/png", buffer: png });
  await expect(example.getByRole("img", { name: "The screenshot to use" })).toBeVisible();
  await example.getByText("Cover names, emails and other private details").click();
  const surface = example.getByRole("img", { name: "The screenshot to use. Drag to hide private details." });
  await expect(surface).toBeVisible();
  const box = (await surface.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.42, box.y + box.height * 0.40);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.45, { steps: 4 });
  await page.mouse.move(box.x + box.width * 0.58, box.y + box.height * 0.5, { steps: 4 });
  await page.mouse.up();
  await expect(example.getByRole("list", { name: "Hidden areas" }).getByRole("listitem")).toHaveCount(1);
  await example.getByLabel("What does this show? (agents read this)").fill("The list stays on the left while the open exception shows on the right.");
  await shot(page, "example-upload");
  await example.getByRole("button", { name: "Add example" }).click();
  await expect(example).toHaveCount(0);
  await expect(page.getByText("The list stays on the left while the open exception shows on the right.", { exact: true })).toBeVisible();
  detail = await draftWhere(api, id, (next) => next.draft!.content.examples.some((entry) => entry.verdict === "do" && entry.image.type === "asset"), "the uploaded example saved");
  const doExample = detail.draft!.content.examples.find((entry) => entry.verdict === "do")!;
  assert.equal(doExample.image.type, "asset");
  const assetId = doExample.image.type === "asset" ? doExample.image.assetId : "";
  const served = Buffer.from(await (await fetch(`${base}/api/blueprint-assets/${assetId}`)).arrayBuffer());
  assert.ok(served.length > 0 && !served.equals(png), "the uploaded image is the baked copy, not the original file");
  const pixel = (url: string, x: number, y: number) => page.evaluate(async ({ url, x, y }) => {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    return [image.naturalWidth, image.naturalHeight, ...context.getImageData(x, y, 1, 1).data.slice(0, 3)];
  }, { url, x, y });
  const [width, height, ...paint] = await pixel(`/api/blueprint-assets/${assetId}`, 720, 405);
  assert.deepEqual([width, height], [1440, 900], "baking keeps the screenshot's size");
  assert.ok(paint.every((channel) => channel < 40), `the hidden area is painted over in the stored image (got ${paint})`);
  const outside = await pixel(`/api/blueprint-assets/${assetId}`, 720, 100);
  assert.ok(outside.slice(2).every((channel) => channel > 240), "the rest of the image is untouched");

  // Preview as an agent sees it.
  await page.getByRole("button", { name: "Preview as an agent sees it" }).click();
  const preview = page.getByRole("dialog", { name: "Preview as an agent sees it" });
  await expect(preview.getByRole("heading", { name: "Billing exceptions queue" })).toBeVisible();
  await expect(preview).toContainText("Clicking an exception row opens it beside the list.");
  await expect(preview).toContainText("Do this: The list stays on the left");
  await expect(preview).toContainText("→ List with side panel");
  await shot(page, "preview");
  await preview.getByRole("button", { name: "Done" }).click();
  await expect(preview).toHaveCount(0);

  // Publish with a note.
  await page.getByRole("button", { name: /^Publish/ }).click();
  const publish = page.getByRole("dialog", { name: "Publish “Billing exceptions queue”?" });
  await expect(publish.getByRole("list", { name: "Changes in this draft" })).toContainText("First published version.");
  await publish.getByLabel("Note for the history (optional)").fill("First version from the browser check");
  await shot(page, "publish");
  await publish.getByRole("button", { name: "Publish blueprint" }).click();
  await expect(page).toHaveURL(new RegExp(`/next/blueprints/${id}$`));
  await expect(page.getByRole("heading", { level: 1, name: "Billing exceptions queue" })).toBeVisible();
  await expect(page.getByText("A draft is waiting.")).toHaveCount(0);
  await expect(page.getByRole("img", { name: /^Do this: The list stays on the left/ })).toBeVisible();
  await expect(page.getByRole("link", { name: "→ List with side panel" })).toBeVisible();
  detail = await api<BlueprintDetail>(`/api/blueprints/${id}`);
  assert.equal(detail.published?.sequence, 1); assert.equal(detail.draft, null);
  await shot(page, "published");

  await page.getByRole("tab", { name: "History" }).click();
  await expect(page.getByText("Version 1")).toBeVisible();
  await expect(page.getByText("“First version from the browser check”")).toBeVisible();
  await page.getByRole("tab", { name: /^Screens checked/ }).click();
  await expect(page.getByRole("heading", { name: "No screens checked yet" })).toBeVisible();
  await page.getByRole("tab", { name: /^Specific versions/ }).click();
  await expect(page.getByRole("heading", { name: "No specific versions" })).toBeVisible();
  return { id, points: detail.published!.content.checklist };
}

/** A specific version: inherited points are read-only, its own point publishes, and the API resolves both. */
async function specificVersionJourney(base: string, page: Page, api: Api, parent: { id: string; points: ResolvedBlueprintContent["checklist"] }) {
  await page.goto(`${base}/next/blueprints/${parent.id}`);
  await page.getByRole("button", { name: "Make a specific version" }).click();
  const dialog = page.getByRole("dialog", { name: "Make a specific version" });
  await dialog.getByLabel("Name").fill("Card exceptions");
  await dialog.getByRole("button", { name: "Create draft" }).click();
  await expect(page).toHaveURL(/\/next\/blueprints\/bp_[^/]+\/draft$/);
  const id = blueprintIdFrom(page);
  assert.notEqual(id, parent.id);

  await expect(page.getByText("Specific version of")).toBeVisible();
  for (const point of parent.points) {
    await expect(page.getByText(point.text, { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: new RegExp(`^Edit point \\d+: ${point.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) })).toHaveCount(0);
  }
  await expect(page.getByText("From Billing exceptions queue · edit it there")).toHaveCount(parent.points.length);
  const own = String(parent.points.length + 1).padStart(2, "0");
  await page.locator("#add-point").click();
  await page.getByLabel(`Point ${own} — what must be true`).fill("The card's last four digits show in each row.");
  await page.getByRole("button", { name: "Done" }).click();
  await draftWhere(api, id, (next) => next.draft!.content.checklist.some((point) => !point.inheritedFrom && point.text.startsWith("The card's last four")), "the specific version's own point saved");
  await shot(page, "specific-version");

  await page.getByRole("button", { name: /^Publish/ }).click();
  await page.getByRole("dialog", { name: "Publish “Card exceptions”?" }).getByRole("button", { name: "Publish blueprint" }).click();
  await expect(page).toHaveURL(new RegExp(`/next/blueprints/${id}$`));
  await expect(page.getByText("A specific version of")).toBeVisible();
  await expect(page.getByRole("tab", { name: /^Specific versions/ })).toHaveCount(0);

  const detail = await api<BlueprintDetail>(`/api/blueprints/${id}`);
  const checklist = detail.published!.content.checklist;
  assert.equal(detail.parent?.id, parent.id);
  assert.deepEqual(checklist.filter((point) => point.inheritedFrom).map((point) => [point.id, point.inheritedFrom!.id]), parent.points.map((point) => [point.id, parent.id]), "parent points resolve first, with inheritedFrom");
  assert.deepEqual(checklist.filter((point) => !point.inheritedFrom).map((point) => point.text), ["The card's last four digits show in each row."]);

  await page.goto(`${base}/next/blueprints/${parent.id}?tab=versions`);
  await expect(page.getByRole("link", { name: /^Card exceptions/ })).toBeVisible();
  return id;
}

/** "Not this" from the seeded failing check, on the side panel starter's draft; then a version conflict on that draft. */
async function notThisAndConflictJourney(base: string, page: Page, api: Api, seeded: BlueprintCheck, noise: { conflict: boolean }) {
  await page.goto(`${base}/next/blueprints/${SIDE_PANEL}`);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/next/blueprints/${SIDE_PANEL}/draft$`));
  const before = await api<BlueprintDetail>(`/api/blueprints/${SIDE_PANEL}`);
  const avoidBefore = before.published!.content.examples.filter((example) => example.verdict === "avoid").length;

  await page.getByRole("button", { name: "Add a “Not this” example" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a “Not this” example" });
  await expect(dialog.getByRole("radio", { name: "From a recent check" })).toBeChecked();
  const tiles = dialog.getByRole("radiogroup", { name: "Failed checks" }).getByRole("radio");
  await expect(tiles).toHaveCount(1);
  await expect(tiles.first()).toBeChecked();
  await expect(dialog.getByRole("radiogroup", { name: "Failed checks" })).toContainText("/exceptions");
  // The failed point and what the agent built fill in from the check.
  await expect(dialog.getByLabel("What's wrong here? (agents read this)")).toHaveValue(seeded.results.find((result) => result.outcome === "fail")!.now!);
  await expect(dialog.getByRole("img", { name: "The screenshot to use" })).toBeVisible();
  await dialog.getByLabel("What's wrong here? (agents read this)").fill("The open exception isn't highlighted, so you lose your place.");
  // Capture the open top-layer dialog at the actual viewport size. A full-page
  // screenshot can hide the popover when Chromium resizes a long editor.
  await page.screenshot({ path: path.join(output, "example-from-check.png") });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Add example" }).click();
  await expect(dialog).toHaveCount(0);
  const withExample = await draftWhere(api, SIDE_PANEL, (next) => next.draft?.content.examples.some((example) => example.fromCheckId === seeded.id) ?? false, "the example from the failed check saved");
  const fromCheck = withExample.draft!.content.examples.find((example) => example.fromCheckId === seeded.id)!;
  assert.equal(fromCheck.verdict, "avoid"); assert.equal(fromCheck.image.type, "asset");
  assert.equal(fromCheck.pointId, seeded.results.find((result) => result.outcome === "fail")!.pointId);
  assert.equal(withExample.draft!.content.examples.filter((example) => example.verdict === "avoid" && !example.inheritedFrom).length, avoidBefore + 1);
  await saved(page);

  // Someone else saves the draft behind the page's back; the page's next autosave is refused and offers the saved version.
  const behind = toEditableContent(withExample.draft!.content);
  await api(`/api/blueprints/${SIDE_PANEL}/draft`, { method: "PUT", body: JSON.stringify({ requestId: "behind-the-page", expectedVersion: withExample.version, content: { ...behind, name: "List with a side panel (renamed elsewhere)" } }) });
  noise.conflict = true;
  await page.getByRole("textbox", { name: "Blueprint name" }).fill("List with side panel, edited here");
  await expect(page.getByText("Someone else changed this blueprint while you were editing.")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole("status").filter({ hasText: "Not saved: someone else changed it" })).toBeVisible();
  await shot(page, "conflict");
  await page.getByRole("button", { name: "Load the saved version" }).click();
  await expect(page.getByRole("textbox", { name: "Blueprint name" })).toHaveValue("List with a side panel (renamed elsewhere)");
  await expect(page.getByText("Someone else changed this blueprint while you were editing.")).toHaveCount(0);
  noise.conflict = false;
  // Editing works again after loading the saved version.
  await page.getByRole("textbox", { name: "Blueprint name" }).fill("List with side panel");
  await saved(page);
  await draftWhere(api, SIDE_PANEL, (next) => next.draft?.content.name === "List with side panel", "edits save again after the reload");
}

/** The seeded failing check: markers, result groups, send back, earlier checks, then "Wrong blueprint?". */
async function checkJourney(base: string, page: Page, api: Api, seeded: BlueprintCheck) {
  await page.goto(`${base}/next/blueprints/${SIDE_PANEL}/checks/${seeded.id}`);
  await expect(page.getByRole("heading", { level: 1, name: "/exceptions" })).toBeVisible();
  const total = seeded.results.length;
  await expect(page.getByText(`${seeded.counts.pass} of ${total}`)).toBeVisible();
  for (const group of ["Needs a fix", "Couldn't tell", "Passing"]) await expect(page.getByRole("heading", { level: 2, name: group })).toBeVisible();
  await expect(page.getByText("No phone-size screenshot was sent.")).toBeVisible();

  const failures = seeded.results.filter((result) => result.outcome === "fail");
  const image = page.getByRole("img", { name: /^Exceptions, Desktop/ });
  await expect(image).toBeVisible();
  for (const [index, [result, region]] of [[failures[0], FAILED_ROW], [failures[1], FAILED_PANEL]].entries() as Iterable<[number, [BlueprintPointResult, typeof FAILED_ROW]]>) {
    const marker = page.getByRole("button", { name: `Problem ${index + 1}: ${result.pointText}` });
    await expect(marker).toBeVisible();
    const [imageBox, outline] = [await image.boundingBox(), await marker.locator("..").boundingBox()];
    assert.ok(imageBox && outline);
    const scale = imageBox.width / 1440;
    assert.ok(Math.abs(outline.x - imageBox.x - region.x * scale) < 3 && Math.abs(outline.y - imageBox.y - region.y * scale) < 3, `marker ${index + 1} sits on its region`);
    assert.ok(Math.abs(outline.width - region.width * scale) < 3 && Math.abs(outline.height - region.height * scale) < 3, `marker ${index + 1} outlines its region`);
  }
  await page.getByRole("button", { name: /^Problem 2:/ }).click();
  await expect(page.locator(`#result-${failures[1].pointId}`)).toBeFocused();
  await shot(page, "check");

  // Send back to the agent.
  await page.getByRole("button", { name: "Send back to the agent" }).click();
  const sendBack = page.getByRole("dialog", { name: "Send back to the agent" });
  const note = sendBack.getByLabel("What should the agent do?");
  await expect(note).toHaveValue(/Follow the blueprint here\./);
  await note.fill("Highlight the open exception and keep the panel beside the list.");
  await sendBack.getByRole("button", { name: "Send back", exact: true }).click();
  await expect(sendBack).toHaveCount(0);
  await expect(page.getByText(/^Sent back just now by /)).toBeVisible();
  await expect(page.getByRole("button", { name: "Send back again" })).toBeVisible();
  const returned = await api<BlueprintCheck>(`/api/blueprint-checks/${seeded.id}`);
  assert.equal(returned.returned?.note, "Highlight the open exception and keep the panel beside the list.");

  // Earlier checks.
  await page.getByRole("tab", { name: /^Earlier checks/ }).click();
  await expect(page).toHaveURL(/tab=earlier/);
  const table = page.getByRole("table", { name: "Checks of /exceptions" });
  await expect(table.getByRole("row")).toHaveCount(2);
  await expect(table).toContainText("(this check)");
  await expect(table).toContainText("Sent back");
  await page.getByRole("tab", { name: "This check" }).click();

  // Wrong blueprint: re-checked against another blueprint, which opens the new check.
  const screensBefore = await api<BlueprintScreen[]>(`/api/blueprints/${SIDE_PANEL}/screens`);
  assert.ok(screensBefore.some((screen) => screen.screen.route === "/exceptions"));
  await page.getByRole("button", { name: "Wrong blueprint?" }).click();
  const wrong = page.getByRole("dialog", { name: "Wrong blueprint?" });
  await chooseOption(page, wrong, "Blueprint this screen should follow", "List that opens a full page");
  await wrong.getByRole("button", { name: "Check against it" }).click();
  await expect(page).toHaveURL(new RegExp(`/next/blueprints/${FULL_PAGE}/checks/bpc_[^/?]+$`));
  const newId = new URL(page.url()).pathname.split("/").at(-1)!;
  await expect(page.getByRole("heading", { level: 1, name: "/exceptions" })).toBeVisible();
  await expect(page.getByRole("link", { name: "List that opens a full page" }).first()).toBeVisible();
  // Locally there is no checking model, so the real re-check can't pass or fail a point.
  await expect(page.getByRole("heading", { level: 2, name: "Couldn't tell" })).toBeVisible();
  const moved = await api<BlueprintCheck>(`/api/blueprint-checks/${seeded.id}`);
  assert.deepEqual(moved.movedTo, { checkId: newId, blueprint: { id: FULL_PAGE, name: "List that opens a full page", kind: "list" } });
  const fresh = await api<BlueprintCheck>(`/api/blueprint-checks/${newId}`);
  assert.equal(fresh.blueprint.id, FULL_PAGE); assert.deepEqual(fresh.screen, seeded.screen);
  assert.ok(fresh.results.every((result) => result.outcome === "unverified"));
  const screensAfter = await api<BlueprintScreen[]>(`/api/blueprints/${SIDE_PANEL}/screens`);
  assert.ok(!screensAfter.some((screen) => screen.screen.route === "/exceptions"), "the old blueprint no longer lists the moved screen");
  assert.deepEqual(await api(`/api/blueprints/${SIDE_PANEL}/failed-checks?days=30`), [], "a moved check is no longer offered as a “Not this” example");
  await shot(page, "rechecked");

  await page.goto(`${base}/next/blueprints/${SIDE_PANEL}/checks/${seeded.id}`);
  await expect(page.getByText("Re-checked against List that opens a full page")).toBeVisible();
  await expect(page.getByRole("button", { name: "Wrong blueprint?" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Use as a “Not this” example" })).toHaveCount(0);
}

/** A desktop-only check: ready to hand off, its phone points shown apart as out of scope, and a reviewer can still send it back. */
async function desktopOnlyJourney(base: string, page: Page, api: Api, directory: string, png: Buffer) {
  const route = "/desk-queue";
  const desk = await seedDesktopCheck(base, directory, png, route);
  const scoped = desk.results.filter((result) => result.outcome === "out-of-scope");
  assert.ok(scoped.length > 0 && scoped.every((result) => result.method === "phone"), "the starter's phone points are scoped out");
  assert.equal(desk.handoffReady, true); assert.equal(desk.widths, "desktop"); assert.equal(desk.counts["out-of-scope"], scoped.length);

  await page.goto(`${base}/next/blueprints/${SIDE_PANEL}/checks/${desk.id}`);
  await expect(page.getByRole("heading", { level: 1, name: route })).toBeVisible();
  const callout = page.getByRole("status").filter({ hasText: "Checked at desktop width only" });
  await expect(callout).toContainText(`Bugspray didn't check its ${scoped.length} phone-size point`);
  await expect(page.getByText(`${desk.counts.pass} of ${desk.results.length}`)).toBeVisible();
  await expect(page.getByText(`${scoped.length} out of scope`, { exact: true })).toBeVisible();
  await expect(page.getByText("Ready to hand off")).toBeVisible();
  const section = page.getByRole("region", { name: "Out of scope" });
  for (const result of scoped) await expect(section.getByRole("heading", { level: 3, name: result.pointText })).toBeVisible();
  await expect(section.getByText("The screen is built for desktop only, so phone-size points don't apply.").first()).toBeVisible();
  const passing = page.getByRole("region", { name: "Passing" });
  for (const result of scoped) await expect(passing.getByText(result.pointText, { exact: true })).toHaveCount(0);
  await shot(page, "check-desktop-only");

  // Ready to hand off, yet a reviewer who knows it's used on phones can still send it back, with a note asking for phone size.
  await page.getByRole("button", { name: "Send back to the agent" }).click();
  const sendBack = page.getByRole("dialog", { name: "Send back to the agent" });
  await expect(sendBack.getByLabel("What should the agent do?")).toHaveValue(/used on phones too.*\n\n1\. /s);
  await sendBack.getByRole("button", { name: "Cancel" }).click();
  await expect(sendBack).toHaveCount(0);

  // Lists name the scope: the screen reads as passing at desktop, and the points column counts the scoped-out points apart.
  await page.goto(`${base}/next/blueprints/${SIDE_PANEL}?tab=screens`);
  await expect(page.getByRole("row", { name: new RegExp(route) })).toContainText("Passing at desktop");
  await page.goto(`${base}/next/blueprints/${SIDE_PANEL}/checks/${desk.id}?tab=earlier`);
  const table = page.getByRole("table", { name: `Checks of ${route}` });
  await expect(table).toContainText(`${scoped.length} out of scope`);
  const listed = await api<{ items: BlueprintCheck[] }>(`/api/blueprints/${SIDE_PANEL}/checks?route=${encodeURIComponent(route)}`);
  assert.equal(listed.items[0].widths, "desktop");
}

/** A second publish: the dialog lists the draft's real changes, and the history keeps both versions. */
async function republishJourney(base: string, page: Page, api: Api) {
  await page.goto(`${base}/next/blueprints/${SIDE_PANEL}/draft`);
  await page.getByRole("button", { name: /^Publish/ }).click();
  const publish = page.getByRole("dialog", { name: "Publish “List with side panel”?" });
  const changes = publish.getByRole("list", { name: "Changes in this draft" });
  await expect(changes).toContainText("Added an example to avoid: “The open exception isn't highlighted, so you lose your place.”.");
  await publish.getByLabel("Note for the history (optional)").fill("Agents kept losing the open exception");
  await publish.getByRole("button", { name: /^Publish \d+ changes?$/ }).click();
  await expect(page).toHaveURL(new RegExp(`/next/blueprints/${SIDE_PANEL}$`));
  await expect(page.getByRole("img", { name: /^Not this: The open exception isn't highlighted/ })).toBeVisible();
  await page.getByRole("tab", { name: "History" }).click();
  await expect(page.getByText("Version 2")).toBeVisible();
  await expect(page.getByText("Version 1")).toBeVisible();
  await expect(page.getByText("“Agents kept losing the open exception”")).toBeVisible();
  const detail = await api<BlueprintDetail>(`/api/blueprints/${SIDE_PANEL}`);
  assert.equal(detail.published?.sequence, 2); assert.equal(detail.draft, null);
}

async function archiveJourney(base: string, page: Page, api: Api, blueprintId: string) {
  // Archive a published blueprint with a redirect, from the editor.
  await page.goto(`${base}/next/blueprints/${blueprintId}`);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("button", { name: "Archive this blueprint" }).click();
  const archive = page.getByRole("dialog", { name: "Archive “Billing exceptions queue”?" });
  await expect(archive).toContainText("1 specific version is built on it (“Card exceptions”)");
  await chooseOption(page, archive, "Point agents somewhere else instead (optional)", "List with side panel");
  await shot(page, "archive");
  await archive.getByRole("button", { name: "Archive blueprint" }).click();
  await expect(page).toHaveURL(new RegExp(`/next/blueprints/${blueprintId}$`));
  await expect(page.getByText("This blueprint is archived.")).toBeVisible();
  await expect(page.getByRole("link", { name: "List with side panel", exact: true })).toBeVisible();
  const archived = await api<BlueprintDetail>(`/api/blueprints/${blueprintId}`);
  assert.equal(archived.status, "archived");
  assert.equal(archived.archivedRedirect?.id, SIDE_PANEL);

  await page.goto(`${base}/next/blueprints?view=archived`);
  await expect(page.getByRole("link", { name: /^Billing exceptions queue/ })).toContainText("Archived");
  await page.getByRole("link", { name: /^Billing exceptions queue/ }).click();
  await page.getByRole("button", { name: "Restore" }).click();
  await expect(page.getByText("This blueprint is archived.")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
  assert.equal((await api<BlueprintDetail>(`/api/blueprints/${blueprintId}`)).status, "active");

  // Archive a never-published draft through its "Archive draft" button.
  await page.goto(`${base}/next/blueprints`);
  await page.getByRole("button", { name: "New blueprint" }).click();
  const dialog = page.getByRole("dialog", { name: "New blueprint" });
  await dialog.getByText("Step by step", { exact: true }).click();
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(page).toHaveURL(/\/draft$/);
  const draftId = blueprintIdFrom(page);
  await page.getByRole("button", { name: "Archive draft" }).click();
  const confirm = page.getByRole("dialog", { name: "Archive this draft?" });
  await confirm.getByRole("button", { name: "Archive draft" }).click();
  await expect(page).toHaveURL(/\/next\/blueprints$/);
  assert.equal((await api<BlueprintDetail>(`/api/blueprints/${draftId}`)).status, "archived");
  await page.getByRole("button", { name: "Archived" }).click();
  await expect(page.getByRole("link", { name: /^New step-by-step blueprint/ })).toBeVisible();
}

async function suggestionJourney(base: string, page: Page, api: Api) {
  const suggested = await api<BlueprintDetail>("/api/blueprint-suggestions", { method: "POST", body: JSON.stringify({
    requestId: "browser-suggestion", screen: { route: "/fleet-map", repository: "acme/ops" }, reason: "Nothing in the library fits a full-screen live map.",
    content: { name: "Full-screen map", kind: "workspace", useWhen: "People track vehicles on a live map.",
      checklist: [{ id: "legend", text: "A legend explains every marker colour.", method: "screenshot", required: true }], alternatives: [] }
  }) });
  assert.equal(suggested.status, "suggested");

  await page.goto(`${base}/next/blueprints`);
  await expect(page.getByRole("button", { name: /^Agent suggestions\s*1 waiting$/ })).toBeVisible();
  await page.getByRole("button", { name: "New blueprint" }).click();
  const dialog = page.getByRole("dialog", { name: "New blueprint" });
  await expect(dialog.getByRole("radio", { name: /Review an agent's suggestion/ })).toBeVisible();
  await expect(dialog).toContainText("1 waiting");
  await dialog.getByRole("radio", { name: /Review an agent's suggestion/ }).check();
  await dialog.getByRole("button", { name: "Review suggestions" }).click();
  await expect(page).toHaveURL(/view=suggested/);
  const card = page.getByRole("link", { name: /^Full-screen map/ });
  await expect(card).toContainText("Agent suggestion");
  await shot(page, "suggestions");
  await card.click();
  await expect(page).toHaveURL(new RegExp(`/next/blueprints/${suggested.id}/draft$`));
  await expect(page.getByText("An agent suggested this blueprint.")).toBeVisible();
  await expect(page.getByText(/suggested this while building \/fleet-map in acme\/ops\./)).toBeVisible();

  await page.getByRole("button", { name: "Dismiss suggestion" }).click();
  await page.getByRole("dialog", { name: "Dismiss this suggestion?" }).getByRole("button", { name: "Dismiss suggestion" }).click();
  await expect(page).toHaveURL(/\/next\/blueprints$/);
  assert.equal((await api<BlueprintDetail>(`/api/blueprints/${suggested.id}`)).status, "archived");
  await expect(page.getByRole("button", { name: /^Agent suggestions\s*1 waiting$/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Archived" }).click();
  await page.getByRole("link", { name: /^Full-screen map/ }).click();
  await expect(page).toHaveURL(new RegExp(`/next/blueprints/${suggested.id}/draft$`));
  await page.getByRole("button", { name: "Restore" }).click();
  await expect(page.getByText("An agent suggested this blueprint.")).toBeVisible();
  assert.equal((await api<BlueprintDetail>(`/api/blueprints/${suggested.id}`)).status, "suggested", "a restored suggestion waits for review again");
  await page.goto(`${base}/next/blueprints`);
  await expect(page.getByRole("button", { name: /^Agent suggestions\s*1 waiting$/ })).toBeVisible();
}

const sidewaysScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
/** The shell's content pane scrolls on its own, so too-wide page content shows up here rather than on the document. */
const paneOverflow = (page: Page) => page.locator("main.bugspray-next-content").evaluate((pane) => pane.scrollWidth - pane.clientWidth);

async function narrowJourney(base: string, page: Page, checkId: string) {
  // The shell keeps its 240px sidebar at every width, so measure a phone-width content pane (630 − 240 = 390px),
  // against the shell's own sideways scroll on a page without Blueprints content: the shell's top bar (findings search,
  // shortcut and page actions) doesn't shrink, so every page scrolls sideways a little at this width.
  await page.setViewportSize({ width: 630, height: 844 });
  await page.goto(`${base}/next/test-suites`);
  await expect(page.getByRole("navigation", { name: "Bugspray" })).toBeVisible();
  const shell = Math.max(0, await sidewaysScroll(page));
  const failures: string[] = [];
  for (const [name, route] of [["library", "/next/blueprints"], ["check", `/next/blueprints/${SIDE_PANEL}/checks/${checkId}`]]) {
    await page.goto(`${base}${route}`);
    await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
    if (route.includes("/checks/")) await expect(page.getByRole("img", { name: /^Exceptions, Desktop/ })).toBeVisible();
    await shot(page, `narrow-${name}`);
    const extra = await sidewaysScroll(page);
    if (extra > shell) failures.push(`${route} scrolls the page sideways by ${extra}px; the shell alone scrolls ${shell}px`);
    const pane = await paneOverflow(page);
    if (pane > 1) failures.push(`${route} is ${pane}px wider than the content pane`);
  }
  assert.deepEqual(failures, [], `sideways overflow in a 390px content pane:\n${failures.join("\n")}`);
  await page.setViewportSize({ width: 1440, height: 900 });
}

/* ----------------------------------------------------------------------------------------------
 * Run
 * -------------------------------------------------------------------------------------------- */

/**
 * Console noise that isn't the app's error:
 * - Vite's HMR websocket, which fails when another dev server holds its port: the "WebSocket closed without opened" page
 *   error, and WebSocket console errors logged from /@vite/client.
 * - Chromium's "Failed to load resource … 409" line, only while the version-conflict step provokes that 409.
 */
const viteSocketNoise = (text: string, url = "") => /WebSocket closed without opened/.test(text) || (/\/@vite\/client$/.test(url) && /WebSocket|websocket/.test(text));

await withCatalogServer(async (base, directory) => {
  const browser = await chromium.launch();
  const watchdog = setTimeout(() => { console.error("blueprints browser self-check timed out"); process.exit(1); }, 420_000);
  try {
    const api = apiFor(base);
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce", permissions: ["clipboard-read", "clipboard-write"] });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const errors: string[] = [];
    const noise = { conflict: false };
    page.on("pageerror", (error) => { if (!viteSocketNoise(error.message)) errors.push(`pageerror: ${error.message}`); });
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      const text = message.text();
      if (viteSocketNoise(text, message.location().url)) return;
      if (noise.conflict && /status of 409/.test(text) && /\/draft$/.test(message.location().url)) return;
      errors.push(`console: ${text} (${message.location().url})`);
    });

    const png = await screenshotPng(page);
    await api<BlueprintList>("/api/blueprints");
    const seeded = await seedFailingCheck(base, directory, png);
    assert.equal(seeded.counts.fail, 2); assert.equal(seeded.counts.unverified, 1); assert.equal(seeded.handoffReady, false);

    await libraryJourney(base, page, api);
    await explainerJourney(base, page);
    const scratch = await scratchJourney(base, page, api, png);
    await specificVersionJourney(base, page, api, scratch);
    await notThisAndConflictJourney(base, page, api, seeded, noise);
    await narrowJourney(base, page, seeded.id);
    await checkJourney(base, page, api, seeded);
    await desktopOnlyJourney(base, page, api, directory, png);
    await republishJourney(base, page, api);
    await archiveJourney(base, page, api, scratch.id);
    await suggestionJourney(base, page, api);
    assert.deepEqual(errors, [], "no page or console errors");
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
    throw error;
  } finally {
    clearTimeout(watchdog);
    await browser.close();
  }
}, false, true);
console.log(`blueprints browser self-check passed; screenshots in ${output}`);
