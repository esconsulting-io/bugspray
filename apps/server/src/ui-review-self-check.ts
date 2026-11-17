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
import { spaRevision, uiReviewFixtureApp, uiReviewFixtureProjects as config } from "./ui-review-fixture.js";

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
    }
    const nameLink = table.broken.observations.find(observation => observation.id === "name-link-detail");
    assert.deepEqual([nameLink?.before, nameLink?.after], [false, true]);

    let providerMode: "choice" | "error" | "invalid" = "choice";
    const fakeAi = { async run(model: string, input: { model: string; state: string; questions: { criterion: { type: string } } }) {
      assert.equal(model, "@cf/cloudflare/clef");
      assert.equal(input.model, "clef");
      assert.equal(input.questions.criterion.type, "choice");
      const state = JSON.parse(input.state);
      assert.deepEqual(Object.keys(state).sort(), ["control", "heading", "helper", "label"]);
      if (providerMode === "error") throw new Error("Simulated provider outage");
      if (providerMode === "invalid") return { answers: { criterion: { choice: "pass" } } };
      return { state: "Completed", result: { model: "fixture-model", answers: { criterion: {
        type: "choice", choice: state.helper.includes("maximum") ? "pass" : "fail", confidence: 0.99
      } } } };
    } };
    const live = accountId ? await connectLiveAi(accountId) : undefined;
    cleanupAi = live?.close;
    const review = createHostedUiReview({
      AI: live?.ai ?? fakeAi, BUGSPRAY_UI_REVIEW_PROJECTS: JSON.stringify(config)
    });

    let endpointUrl: URL;
    if (workerUrl) {
      endpointUrl = new URL(workerUrl);
    } else {
      const mcp = express();
      mcp.use(express.json());
      mcp.post("/mcp", async (req, res) => {
        const server = createBugsprayMcpServer({ artifactMode: "inline", reviewUi: review, apiRequest: async () => ({}) });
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
