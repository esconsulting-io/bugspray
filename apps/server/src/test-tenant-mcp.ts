import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { testTenantRequestSchema } from "../../shared/test-tenant-controls.js";
import { catalogMcpCall, sendJson } from "./catalog-mcp-call.js";

/** Expose the configured app adapter without exposing its endpoint, credentials, or reset commands. */
export function registerTestTenantTools(server: McpServer, api: (pathname: string, init?: RequestInit) => Promise<unknown>) {
  const descriptions = {
    capabilities: "Read available scenarios and the current disposable workspace for this discovery. Requires an operator-configured app-owned adapter for this exact auth profile and application origin, declared disposable with outbound effects contained.",
    setup: "Prepare a listed scenario in this session's isolated test workspace. Supply a stable requestId and reuse it on retries. The app adapter owns persistence and isolation. Open the returned startUrl with browser_navigate and verify the scenario through normal product UI. A hidden or impossible fixture alone does not qualify as a bug precondition. Embed supported UI setup in the canonical repro; discovery setup is not replayed automatically.",
    reset: "Restore only this session's disposable workspace to its scenario baseline. Reuse requestId on retries, then navigate to startUrl and verify persisted state. This changes application data and discards this run's edits. It does not reset any shared tenant, browser settings, or another run's workspace.",
    release: "Delete this session's disposable workspace through its app-owned adapter. Reuse requestId on retries. Allowed after discovery finishes to retry cleanup. Stop discovery also requests release; the adapter must enforce expiry cleanup if the run disconnects. A failed or ambiguous release must be reported as unverified cleanup."
  };
  for (const requestSchema of testTenantRequestSchema.options) {
    const operation = requestSchema.shape.operation.value;
    const { operation: _operation, ...requestFields } = requestSchema.shape;
    const fields: Record<string, z.ZodType> = requestFields;
    const name = operation === "capabilities" ? "get_test_tenant_capabilities" : `${operation}_test_tenant`;
    server.registerTool(name, {
      description: descriptions[operation],
      annotations: { readOnlyHint: operation === "capabilities", destructiveHint: operation === "reset" || operation === "release", idempotentHint: true, openWorldHint: true },
      inputSchema: z.object({ ...fields, sessionId: z.string().trim().min(1) }).strict()
    }, async ({ sessionId, ...body }) => catalogMcpCall(() => sendJson(api, "POST",
      `/discovery-sessions/${encodeURIComponent(sessionId)}/test-tenant/${operation}`, body)));
  }
}
