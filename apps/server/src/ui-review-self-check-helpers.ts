import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import { getPlatformProxy } from "wrangler";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createBugsprayMcpServer } from "./mcp.js";
import { listenSelfCheckApp } from "./mcp-gateway-self-check-helpers.js";
import type { HostedUiReview } from "./ui-review-hosted.js";

/** Serve the real MCP handler with only the UI review tools wired, for self-checks. */
export async function serveUiReviewMcp(review: HostedUiReview) {
  const mcp = express();
  mcp.use(express.json({ limit: "8mb" }));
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
  return { url: new URL("/mcp", endpoint.baseUrl), close: () => new Promise<void>(resolve => endpoint.server.close(() => resolve())) };
}

/** Live Workers AI through a local Wrangler proxy, for checks that call the real Clef. */
export async function connectLiveAi(accountId: string) {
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
