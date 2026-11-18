import express from "express";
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
