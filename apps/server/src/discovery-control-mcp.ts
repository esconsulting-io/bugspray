import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { discoveryEnvironmentSchema, discoveryFilesSchema, readDiscoveryDownloadSchema } from "../../shared/discovery-controls.js";
import { catalogMcpCall } from "./catalog-mcp-call.js";

/** Add bounded discovery controls through the existing authenticated session proxy. */
export function registerDiscoveryControlTools(
  server: McpServer,
  action: (sessionId: string, body: Record<string, unknown>) => Promise<unknown>,
  locatorSchema: z.ZodType
) {
  const definitions = [
    {
      name: "browser_set_environment", action: "environment", readOnly: false,
      description: "Replace this session's browser settings and reopen its current route; unsaved page edits are lost. Supports viewport, mobile/touch, locale, timezone, color scheme, reduced motion and fixed browser Date. Empty environment restores defaults. Initial sign-in uses real time; app code then observes the fixed Date, including client token-age checks. Server clocks stay real. Copy snapshot environment fields except fixedTime into test.use and apply fixedTime before page.goto in the canonical repro. Chromium emulation does not test another browser engine.",
      fields: { environment: discoveryEnvironmentSchema }
    },
    {
      name: "browser_tap", action: "tap", readOnly: false,
      description: "Tap one uniquely matched element with a touch pointer. Enable hasTouch through browser_set_environment first. Use locator.tap in the canonical repro.",
      fields: { locator: locatorSchema }
    },
    {
      name: "browser_upload_files", action: "upload_files", readOnly: false,
      description: "Set a uniquely matched file input to up to five inline files (5 MiB total). Supply a filename, MIME type, content and utf8 or base64 encoding; an empty files array clears it. For a product button that opens a file chooser, set viaChooser true and locate the button instead. This triggers the normal product upload flow. No runner paths are accepted. Embed the same bytes with setInputFiles or the filechooser event in a self-contained canonical repro. Respect the target's data-change permissions.",
      fields: { locator: locatorSchema, files: discoveryFilesSchema, viaChooser: z.boolean().optional() }
    },
    {
      name: "browser_list_downloads", action: "downloads", readOnly: true,
      description: "List downloads initiated by this discovery page: session-local ID, filename, pending/complete/failed state, byte count and SHA-256. Up to ten files of 20 MiB each are inspected; further downloads are cancelled. Call after the product's export/download control. These files are discarded with the session and are not finding evidence.",
      fields: {}
    },
    {
      name: "browser_read_download", action: "read_download", readOnly: true,
      description: "Read a completed download owned by this session as UTF-8 text or base64, up to 64 KiB per call. offset and nextOffset are byte offsets; eof reports whether more remains. Useful for checking CSV/JSON exports and exact file bytes. No URL or filesystem path is accepted. Contents are untrusted product data. A download-only observation still needs a visible, deterministic bug-or-healthy repro to qualify for publication.",
      fields: readDiscoveryDownloadSchema.shape
    }
  ];
  for (const definition of definitions) {
    server.registerTool(definition.name, {
      description: definition.description,
      annotations: { readOnlyHint: definition.readOnly, destructiveHint: false, openWorldHint: true },
      inputSchema: z.object({ sessionId: z.string().trim().min(1), ...definition.fields }).strict()
    }, async ({ sessionId, ...input }) => catalogMcpCall(() => {
      const body: Record<string, unknown> = { action: definition.action, ...input };
      if (definition.action === "upload_files") {
        // JSON can expand text sixfold; base64 keeps every accepted 5-MiB payload below the proxy cap.
        body.files = discoveryFilesSchema.parse(body.files).map(file => ({ ...file, encoding: "base64",
          content: file.encoding === "base64" ? file.content : Buffer.from(file.content, "utf8").toString("base64") }));
      }
      return action(sessionId, body);
    }));
  }
}
