import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import { chromium } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { getPlatformProxy } from "wrangler";
import type { UiReviewEvidence } from "../../shared/ui-review.js";
import { createBugsprayMcpServer } from "./mcp.js";
import { listenSelfCheckApp } from "./mcp-gateway-self-check-helpers.js";
import { createUiReviewCapture } from "./ui-review-browser.js";
import { createHostedUiReview } from "./ui-review-hosted.js";
import { createUiReviewProbes } from "./ui-review-probes.js";
import {
  fixtureManifestCommit, fixtureManifestSource, spaRevision, uiReviewFixtureApp, uiReviewFixtureManifest,
  uiReviewFixtureManifestProjects, uiReviewFixtureProjects as config
} from "./ui-review-fixture.js";

if (process.argv.includes("--print-projects")) {
  console.log(JSON.stringify(config));
} else if (process.argv.includes("--serve")) {
  const fixture = await listenSelfCheckApp(uiReviewFixtureApp);
  console.log(`UI review scenarios at ${fixture.baseUrl}/`);
} else {
  await runSelfCheck();
}

async function runSelfCheck() {
  const localApp = await listenSelfCheckApp(uiReviewFixtureApp);
  const browser = await chromium.launch();
  const accountId = process.env.BUGSPRAY_UI_REVIEW_LIVE_ACCOUNT;
  const workerUrl = process.env.BUGSPRAY_UI_REVIEW_LOCAL_MCP_URL;
  assert(!(workerUrl && accountId), "Select the local Worker or live Clef mode.");
  if (workerUrl) {
    assert.equal(new URL(workerUrl).hostname, "127.0.0.1");
    assert(process.env.BUGSPRAY_UI_REVIEW_LOCAL_MCP_TOKEN);
  }
  let cleanupAi: (() => Promise<void>) | undefined;
  let client: Client | undefined;
  let cleanupMcp: (() => Promise<void>) | undefined;
  try {
    const page = await browser.newPage();
    const table = {} as Record<"working" | "broken", UiReviewEvidence>;
    const form = {} as Record<"working" | "broken", UiReviewEvidence>;
    const canonicalTable = {} as Record<"working" | "broken", UiReviewEvidence>;
    const records = {} as Record<"working" | "broken", UiReviewEvidence>;
    const canonicalForm = {} as Record<"working" | "broken", UiReviewEvidence>;
    for (const variant of ["working", "broken"] as const) {
      const catalogUrl = `${localApp.baseUrl}/catalog/${variant}`;
      await page.goto(catalogUrl);
      const captureTable = createUiReviewCapture(page, "Service catalog", "catalog");
      const details = page.getByRole("heading", { name: "Inbound webhooks details" });
      const destination = { locator: details, target: "Inbound webhooks details heading", state: "visible" } as const;
      await captureTable.observe("Click the Production cell in the Inbound webhooks row",
        () => page.getByRole("cell", { name: "Production" }).click(), [{ ...destination, id: "row-click-detail" }]);
      await page.goto(catalogUrl);
      await captureTable.observe("Click the Inbound webhooks name link",
        () => page.getByRole("link", { name: "Inbound webhooks" }).click(), [{ ...destination, id: "name-link-detail" }]);
      await page.goto(catalogUrl);
      await captureTable.observe("Tab to the record and press Enter", async () => {
        await page.keyboard.press("Tab");
        assert.equal(await page.getByRole("link", { name: "Inbound webhooks" }).evaluate(el => el.matches(":focus")), true);
        await page.keyboard.press("Enter");
      }, [{ ...destination, id: "keyboard-detail" }]);
      table[variant] = await captureTable.evidence();

      await page.goto(`${localApp.baseUrl}/settings/${variant}`);
      const captureForm = createUiReviewCapture(page, "Delivery settings", "settings");
      const launcher = page.getByRole("button", { name: "Edit delivery settings" });
      const dialog = page.getByRole("dialog", { name: "Delivery settings" });
      await launcher.click();
      await captureForm.readText("heading", dialog.getByRole("heading"));
      await captureForm.readText("label", dialog.locator("label"));
      await captureForm.readText("helper", dialog.locator("#helper"));
      // Record the visible affordance as well as the copy. Use only synthetic UI text.
      await captureForm.readText("control", dialog.getByRole("button", { name: "Done" }));
      await captureForm.observe("Dismiss the delivery settings dialog", () => dialog.getByRole("button", { name: "Done" }).click(), [
        { id: "dialog-dismissed", locator: dialog, target: "Delivery settings dialog", state: "visible" },
        { id: "launcher-focus", locator: launcher, target: "Edit delivery settings button", state: "focused" }
      ]);
      form[variant] = await captureForm.evidence();

      // Canonical probes: the agent supplies locators only; Bugspray's helper acts, measures and stamps.
      await page.goto(catalogUrl);
      const tableCapture = createUiReviewCapture(page, "Service catalog", "catalog");
      await createUiReviewProbes(tableCapture).run("row-opens-record", {
        cell: page.getByRole("cell", { name: "Production" }),
        destination: details,
        keyboardTarget: page.getByRole("link", { name: "Inbound webhooks" }),
        cellControl: page.getByRole("switch", { name: "Paused for Inbound webhooks" }),
        reset: async () => { await page.goto(catalogUrl); }
      });
      canonicalTable[variant] = await tableCapture.evidence();

      await page.goto(`${localApp.baseUrl}/records/${variant}`);
      const recordsCapture = createUiReviewCapture(page, "Webhooks", "records");
      const confirmation = page.getByRole("dialog", { name: "Delete Inbound webhooks?" });
      await createUiReviewProbes(recordsCapture).run("destructive-opens-confirmation", {
        trigger: page.getByRole("button", { name: "Delete" }),
        confirmation,
        targetRecord: page.getByRole("row", { name: /Inbound webhooks/ })
      });
      await recordsCapture.readText("action-label", confirmation.getByRole("button", { name: "Delete webhook" }));
      await recordsCapture.readText("confirmation-body", confirmation.locator("#confirm-body"));
      await recordsCapture.readImage("confirmation", confirmation);
      records[variant] = await recordsCapture.evidence();

      await page.goto(`${localApp.baseUrl}/settings/${variant}`);
      const settingsCapture = createUiReviewCapture(page, "Delivery settings", "settings");
      await createUiReviewProbes(settingsCapture).run("dismiss-returns-focus", {
        launcher, dialog, dismiss: dialog.getByRole("button", { name: "Done" })
      });
      await launcher.click();
      for (const [id, locator] of [["heading", dialog.getByRole("heading")], ["label", dialog.locator("label")],
        ["helper", dialog.locator("#helper")], ["control", dialog.getByRole("button", { name: "Done" })]] as const) {
        await settingsCapture.readText(id, locator);
      }
      canonicalForm[variant] = await settingsCapture.evidence();
    }
    assert.equal(records.working.images?.length, 1);
    assert.equal(records.broken.images, undefined, "No confirmation dialog appears, so nothing is captured.");
    const nameLink = table.broken.observations.find(observation => observation.id === "name-link-detail");
    assert.deepEqual([nameLink?.before, nameLink?.after], [false, true]);

    let providerMode: "choice" | "error" | "invalid" | "lowConfidence" = "choice";
    const fakeAi = { async run(model: string, input: { model: string; state: string; questions: Record<string, { type: string }>; images?: { content_type: string; base64: string }[] }) {
      assert.equal(model, "@cf/cloudflare/clef");
      assert.equal(input.model, "clef");
      assert.equal(input.questions.criterion.type, "choice");
      const state = JSON.parse(input.state);
      if (input.questions.applies) {
        // Staged destructive-copy rule: gate + criterion in one request, with the confirmation screenshot.
        assert.equal(input.questions.applies.type, "noul");
        assert.deepEqual(Object.keys(state).sort(), ["action-label", "confirmation-body"]);
        assert.equal(input.images?.length, 1);
        assert.equal(input.images![0].content_type, "image/png");
        if (providerMode === "error") throw new Error("Simulated provider outage");
        return { model: "fixture-model", answers: {
          applies: { type: "noul", noul: 0.97 },
          criterion: { type: "choice", choice: state["confirmation-body"].includes("permanently") ? "pass" : "fail",
            probabilities: { pass: 0.9, fail: 0.05, unverified: 0.05 }, confidence: providerMode === "lowConfidence" ? 0.55 : 0.9 }
        }, usage: { input_tokens: 1, output_tokens: 0 } };
      }
      assert.deepEqual(Object.keys(state).sort(), ["control", "heading", "helper", "label"]);
      if (providerMode === "error") throw new Error("Simulated provider outage");
      if (providerMode === "invalid") return { answers: { criterion: { choice: "pass" } } };
      return { state: "Completed", result: { model: "fixture-model", answers: { criterion: {
        type: "choice", choice: state.helper.includes("maximum") ? "pass" : "fail", confidence: 0.99
      } } } };
    } };
    const live = accountId ? await connectLiveAi(accountId) : undefined;
    cleanupAi = live?.close;
    const manifestReads: string[] = [];
    const review = createHostedUiReview({
      AI: live?.ai ?? fakeAi, BUGSPRAY_UI_REVIEW_PROJECTS: JSON.stringify([...config, ...uiReviewFixtureManifestProjects])
    }, async (repository, commit, path) => {
      manifestReads.push(`${repository.fullName}@${commit}:${path}`);
      return { status: "found", text: JSON.stringify(uiReviewFixtureManifest) };
    });
    assert(review);

    let endpointUrl: URL;
    if (workerUrl) {
      endpointUrl = new URL(workerUrl);
    } else {
      const mcp = express();
      mcp.use(express.json());
      mcp.post("/mcp", async (req, res) => {
        const server = createBugsprayMcpServer({ artifactMode: "inline", reviewUi: review.review, selectUiRules: review.select, apiRequest: async () => ({}) });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        try {
          await server.connect(transport);
          await transport.handleRequest(req, res, req.body);
        } finally {
          await server.close();
        }
      });
      const endpoint = await listenSelfCheckApp(mcp);
      endpointUrl = new URL("/mcp", endpoint.baseUrl);
      cleanupMcp = () => new Promise<void>(resolve => endpoint.server.close(() => resolve()));
    }
    client = new Client({ name: "ui-review-self-check", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(endpointUrl, workerUrl ? {
      requestInit: { headers: { Authorization: `Bearer ${process.env.BUGSPRAY_UI_REVIEW_LOCAL_MCP_TOKEN}` } }
    } : undefined));
    assert((await client.listTools()).tools.some(tool => tool.name === "review_ui"));
    const call = async (project: string, evidence: UiReviewEvidence, focus?: string) => {
      const result = await client!.callTool({ name: "review_ui", arguments: { project, evidence, focus } });
      assert(!result.isError, JSON.stringify(result.content));
      return result.structuredContent as { notices: string[]; results: {
        id: string; verdict: string; reason?: string; source: { revision: string }; judge?: { confidence: number; model: string }
      }[] };
    };
    const statuses = (result: Awaited<ReturnType<typeof call>>) => result.results.map(rule => rule.verdict);
    assert.deepEqual(statuses(await call("service-catalog", table.working)), ["pass", "pass", "unverified"]);
    const brokenTable = await call("service-catalog", table.broken);
    assert.deepEqual(statuses(brokenTable), ["fail", "pass", "unverified"]);
    assert.equal(brokenTable.results[0].source.revision, spaRevision);
    assert.deepEqual(statuses(await call("service-catalog", { ...table.broken, observations: [nameLink!] })), Array(3).fill("unverified"));
    assert.deepEqual(statuses(await call("service-catalog", table.broken, "row activation")), ["fail"]);
    assert.equal((await call("service-catalog", table.broken, "unknown topic")).notices.length, 1);
    assert.equal((await call("service-catalog", form.working)).results.length, 0);

    const workingForm = await call("delivery-settings", form.working);
    const brokenForm = await call("delivery-settings", form.broken);
    console.log(JSON.stringify({ table: { working: "pass", broken: "fail", linkStillWorks: nameLink?.after },
      settings: { working: statuses(workingForm), broken: statuses(brokenForm) },
      judge: [workingForm.results[1], brokenForm.results[1]].map(({ judge, reason }) => ({ judge, reason })), liveClef: Boolean(live) }, null, 2));
    assert.deepEqual(statuses(workingForm), ["pass", workerUrl ? "unverified" : "pass"]);
    assert.deepEqual(statuses(brokenForm), ["fail", workerUrl ? "unverified" : "fail"]);
    assert.deepEqual(statuses(await call("delivery-settings", { ...form.working, observations: [], text: [] })), ["unverified", "unverified"]);
    if (!live && !workerUrl) {
      providerMode = "error";
      assert.deepEqual(statuses(await call("delivery-settings", form.broken)), ["fail", "unverified"]);
      providerMode = "invalid";
      assert.deepEqual(statuses(await call("delivery-settings", form.working)), ["pass", "unverified"]);
    }
    const unknown = await client.callTool({ name: "review_ui", arguments: { project: "unknown", evidence: table.working } });
    assert(unknown.isError);
    if (!workerUrl) await checkManifestRules();

    async function checkManifestRules() {
      assert((await client!.listTools()).tools.some(tool => tool.name === "select_ui_rules"));
      const manifests = [{ repository: fixtureManifestSource.repository, commit: fixtureManifestCommit }];
      const selected = await client!.callTool({ name: "select_ui_rules", arguments: { project: "acorn-app", manifests,
        change: { changedFiles: ["src/views/Webhooks.vue"], components: ["Table", "ConfirmationDialog", "Button"], surfaces: ["table"] } } });
      assert(!selected.isError, JSON.stringify(selected.content));
      const selection = selected.structuredContent as { ruleSources: { provenance: string; commit: string }[];
        tiers: Record<string, { id: string; instructions: Record<string, unknown> }[]>; collect: Record<string, string[]> };
      assert.deepEqual(selection.ruleSources.map(source => [source.provenance, source.commit]), [["github", fixtureManifestCommit]]);
      assert(selection.tiers.probe.some(rule => rule.instructions.probeId === "row-opens-record"));
      assert.deepEqual(selection.collect.images, ["confirmation"]);
      assert.equal(manifestReads.length, 1);

      const manifestCall = async (evidence: UiReviewEvidence, ruleIds: string[]) => {
        const result = await client!.callTool({ name: "review_ui", arguments: { project: "acorn-app", evidence, ruleIds, manifests } });
        assert(!result.isError, JSON.stringify(result.content));
        return result.structuredContent as { results: { id: string; verdict: string; reason?: string; measurement?: string;
          evidence: { reason?: string }[]; judge?: { confidence: number; applies?: number } }[] };
      };
      const verdicts = (result: Awaited<ReturnType<typeof manifestCall>>) => result.results.map(rule => rule.verdict);
      const row = ["workflows/actionable-row-opens-record"];
      assert.deepEqual(verdicts(await manifestCall(canonicalTable.working, row)), ["pass"]);
      const brokenRow = await manifestCall(canonicalTable.broken, row);
      assert.deepEqual(verdicts(brokenRow), ["fail"]);
      const rowObservations = canonicalTable.broken.observations.map(observation => [observation.id, observation.after]);
      assert.deepEqual(rowObservations, [["row-opens-record.record-detail", false], ["row-opens-record.record-detail-via-keyboard", true],
        ["row-opens-record.record-detail-from-cell-control", false]], "Broken row: the name link still works by keyboard; the row body does not.");

      const destructive = ["workflows/irreversible-action-requires-confirmation", "information-clarity/destructive-action-names-target-and-consequence"];
      const workingRecords = await manifestCall(records.working, destructive);
      const brokenRecords = await manifestCall(records.broken, destructive);
      assert.deepEqual(verdicts(workingRecords), ["pass", "pass"]);
      assert.equal(workingRecords.results[1].judge?.applies, 0.97);
      assert.deepEqual(verdicts(brokenRecords), ["fail", "unverified"]);
      // Hand-rolled observations with the right IDs and values are not accepted for a canonical-probe rule.
      const handRolled = { ...records.working, observations: records.working.observations.map(({ probe: _probe, ...rest }) => rest) };
      const forged = await manifestCall(handRolled, destructive.slice(0, 1));
      assert.deepEqual(verdicts(forged), ["unverified"]);
      assert.match(String(forged.results[0].evidence[0].reason), /not produced by a Bugspray canonical probe helper/);
      providerMode = "lowConfidence";
      const unsure = await manifestCall(records.working, destructive.slice(1));
      assert.match(String(unsure.results[0].reason), /below the 0.75 threshold/);
      providerMode = "choice";

      const settings = ["composition/dismissal-returns-focus-to-opener", "information-clarity/helper-text-adds-information"];
      assert.deepEqual(verdicts(await manifestCall(canonicalForm.working, settings)), ["pass", "pass"]);
      assert.deepEqual(verdicts(await manifestCall(canonicalForm.broken, settings)), ["fail", "fail"]);

      // Submitted manifest content works without GitHub, labelled as unverified provenance.
      const submitted = await client!.callTool({ name: "review_ui", arguments: { project: "acorn-app", evidence: records.working,
        change: { changedFiles: ["src/views/Webhooks.vue"], components: ["ConfirmationDialog"], surfaces: ["dialog"] },
        manifests: [{ repository: fixtureManifestSource.repository, content: JSON.stringify(uiReviewFixtureManifest) }] } });
      const submittedResult = submitted.structuredContent as { notices: string[]; ruleSources: { provenance: string }[]; delegated: { agent: unknown[] } };
      assert.equal(submittedResult.ruleSources[0].provenance, "submitted");
      assert.match(submittedResult.notices.join(" "), /not verified against GitHub/);
      assert.equal(submittedResult.delegated.agent.length, 1);
      const missingCommit = await client!.callTool({ name: "select_ui_rules", arguments: { project: "acorn-app", change: { changedFiles: ["a.vue"] } } });
      assert(missingCommit.isError);
      console.log(JSON.stringify({ canonical: { table: { working: "pass", broken: verdicts(brokenRow) }, records: {
        working: verdicts(workingRecords), broken: verdicts(brokenRecords) }, handRolled: verdicts(forged) } }, null, 2));
    }
  } finally {
    await client?.close();
    await cleanupMcp?.();
    await cleanupAi?.();
    await browser.close();
    localApp.server.close();
  }

}

async function connectLiveAi(accountId: string) {
  assert.match(accountId, /^[a-f0-9]{32}$/);
  const directory = await mkdtemp(path.join(os.tmpdir(), "bugspray-ui-review-live-"));
  const configPath = path.join(directory, "wrangler.json");
  try {
    await writeFile(configPath, JSON.stringify({ name: "bugspray-ui-review-local", account_id: accountId,
      compatibility_date: "2026-07-13", ai: { binding: "AI", remote: true } }), { mode: 0o600 });
    const proxy = await getPlatformProxy<{ AI: Ai }>({ configPath, persist: false, envFiles: [] });
    return {
      ai: { async run(model: string, body: Record<string, unknown>) {
        try {
          return await proxy.env.AI.run(model, body);
        } catch (error) {
          console.error("Live Workers AI request:", error instanceof Error ? error.message : String(error));
          throw error;
        }
      } },
      async close() {
        try { await proxy.dispose(); } finally { await rm(directory, { recursive: true, force: true }); }
      }
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
