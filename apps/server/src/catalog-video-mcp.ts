import { catalogMcpCall as call } from "./catalog-mcp-call.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { attachWorkflowVideoSchema, updateWorkflowVideoSchema, detachWorkflowVideoSchema, workflowVideoQuerySchema, CATALOG_VIDEO_MAX_BYTES } from "../../shared/catalog-videos.js";
import { open } from "node:fs/promises";
import path from "node:path";
export function registerCatalogVideoTools(server: McpServer, api: (path: string, init?: RequestInit) => Promise<unknown>, localFiles: boolean) {
  const id = z.string().min(1).max(200), base = (workflowId: string) => `/product-workflows/${encodeURIComponent(workflowId)}/videos`;
  server.registerTool("attach_workflow_video", {
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: "Attach one optional reference video to a saved workflow. MP4/WebM only, raw file <=25 MiB, JSON <=40 MiB, at most 10 per saved version. Supply last-read expectedVersion and reuse requestId for retries. Text saves independently; this creates no finding or test result. Capture date/context are optional. Local stdio may supply videoPath instead of inline video; hosted accepts video {filename,mimeType,dataBase64} only.",
    inputSchema: attachWorkflowVideoSchema.omit({ video: true }).extend({ workflowId: id, video: attachWorkflowVideoSchema.shape.video.optional(), ...(localFiles ? { videoPath: z.string().min(1).optional() } : {}) }).strict()
  }, async input => call(async () => {
    const { workflowId, video, ...rest } = input;
    const local = rest as typeof rest & { videoPath?: string }, { videoPath, ...metadata } = local;
    if (Boolean(video) === Boolean(videoPath)) throw new Error("Supply exactly one inline video or supported local videoPath.");
    let payload = video;
    if (videoPath) {
      if (!localFiles) throw new Error("Local paths are unavailable on hosted MCP.");
      const descriptor = await open(videoPath, "r");
      let bytes: Buffer;
      try {
        const info = await descriptor.stat();
        if (!info.isFile() || info.size > CATALOG_VIDEO_MAX_BYTES) throw new Error("Supply a regular MP4/WebM file at most 25 MiB.");
        const buffer = Buffer.alloc(CATALOG_VIDEO_MAX_BYTES + 1);
        let length = 0;
        while (length < buffer.length) {
          const { bytesRead } = await descriptor.read(buffer, length, buffer.length - length, null);
          if (!bytesRead) break;
          length += bytesRead;
        }
        if (length > CATALOG_VIDEO_MAX_BYTES) throw new Error("Reference videos must be at most 25 MiB.");
        bytes = buffer.subarray(0, length);
      } finally { await descriptor.close(); }
      payload = { filename: path.basename(videoPath), mimeType: /\.mp4$/i.test(videoPath) ? "video/mp4" : "video/webm", dataBase64: bytes.toString("base64") };
    }
    return api(base(workflowId), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...metadata, video: payload }) });
  }));
  server.registerTool("update_workflow_video", {
    description: "Edit a current reference-video title, note or illustratedDefinitionId within the same workflow. Appends a saved definition; earlier metadata and bytes remain unchanged. Supply expectedVersion and retry requestId.",
    inputSchema: updateWorkflowVideoSchema.safeExtend({ workflowId: id, artifactId: id })
  }, async ({ workflowId, artifactId, ...body }) => call(() => api(`${base(workflowId)}/${encodeURIComponent(artifactId)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })));
  server.registerTool("detach_workflow_video", {
    description: "Detach one current reference-video association in a new saved definition. Retains all earlier metadata, links and media bytes. Requires expectedVersion and retry requestId; does not delete media or edit QA evidence.",
    inputSchema: detachWorkflowVideoSchema.extend({ workflowId: id, artifactId: id })
  }, async ({ workflowId, artifactId, ...body }) => call(() => api(`${base(workflowId)}/${encodeURIComponent(artifactId)}`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })));
  server.registerTool("replace_workflow_video", {
    description: "Replace exactly one current reference video with bounded inline MP4/WebM (raw <=25 MiB, JSON <=40 MiB) in a new saved definition. Earlier associations/bytes remain available. Requires expectedVersion and retry requestId. No staged-transfer endpoint is assumed.",
    inputSchema: attachWorkflowVideoSchema.extend({ workflowId: id, artifactId: id })
  }, async ({ workflowId, artifactId, ...body }) => call(() => api(`${base(workflowId)}/${encodeURIComponent(artifactId)}/replace`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })));
  const listingInput = workflowVideoQuerySchema.extend({ workflowId: id });
  const downloadInput = listingInput.extend({ artifactId: id });
  const listVideos = async ({ workflowId, definitionId }: z.infer<typeof listingInput>) => call(() => api(`${base(workflowId)}${definitionId ? `?definitionId=${encodeURIComponent(definitionId)}` : ""}`));
  const downloadVideo = async ({ workflowId, artifactId, definitionId }: z.infer<typeof downloadInput>) => call(() => api(`${base(workflowId)}/${encodeURIComponent(artifactId)}/download`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(definitionId ? { definitionId } : {}) }));
  server.registerTool("list_workflow_videos", {
    annotations: { readOnlyHint: true, openWorldHint: false },
    description: "List optional reference-video metadata for the current or exact saved definition. Includes supported limits; never includes raw storage keys or bytes. Archived saved versions remain readable.", inputSchema: listingInput
  }, listVideos);
  server.registerTool("get_workflow_video_download", {
    annotations: { readOnlyHint: true, openWorldHint: false },
    description: "Authorize an artifact belonging to this workflow and current or exact definition; return a five-minute artifact-specific signed download URL. Read-only access is sufficient. The URL is a bearer capability until expiry.", inputSchema: downloadInput
  }, downloadVideo);
}
