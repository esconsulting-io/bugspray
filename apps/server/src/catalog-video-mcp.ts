import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { attachWorkflowVideoSchema, updateWorkflowVideoSchema, detachWorkflowVideoSchema, workflowVideoQuerySchema } from "../../shared/catalog-videos.js";
import { prepareUpload, uploadStagedFiles } from "./staged-upload-client.js";
import { catalogMcpCall as call } from "./catalog-mcp-call.js";
export function registerCatalogVideoTools(server: McpServer, api: (path: string, init?: RequestInit) => Promise<unknown>, localFiles: boolean) {
  const id = z.string().min(1).max(200), base = (workflowId: string) => `/product-workflows/${encodeURIComponent(workflowId)}/videos`;
  server.registerTool("attach_workflow_video", {
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: `Attach one optional MP4/WebM reference video, at most 10 per saved version. Inline video is capped at 25 MiB/40 MiB JSON. ${localFiles ? "Local stdio videoPath streams up to 500 MiB in resumable 20-MiB parts." : "Hosted inline MCP accepts only bounded video bytes or a completed owned uploadId; large binary transfer uses the UI/stdio or authenticated REST."} Supply exactly one of video, uploadId${localFiles ? ", videoPath" : ""}, last-read expectedVersion, and a stable requestId for retry. Capture metadata is optional. Creates no finding or test outcome.`,
    inputSchema: attachWorkflowVideoSchema.omit({ video: true }).extend({ workflowId: id, uploadId: id.optional(), video: attachWorkflowVideoSchema.shape.video.optional(), ...(localFiles ? { videoPath: z.string().min(1).optional() } : {}) }).strict()
  }, async (input, extra) => call(async () => {
    const { workflowId, video, uploadId, ...rest } = input;
    const local = rest as typeof rest & { videoPath?: string }, { videoPath, ...metadata } = local;
    if ([video,uploadId,videoPath].filter(Boolean).length !== 1) throw new Error("Supply exactly one inline video, completed uploadId or supported local videoPath.");
    let staged = uploadId;
    if (videoPath) {
      if (!localFiles) throw new Error("Local paths are unavailable on hosted MCP.");
      const file = await prepareUpload("video",path.resolve(videoPath));
      const transferRequest = Buffer.from(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(`workflow-video:${metadata.requestId}`))).toString("hex");
      [staged] = await uploadStagedFiles(api,[file],{catalogBasePath:`/product-workflows/${encodeURIComponent(workflowId)}/video-uploads`,requestId:transferRequest,signal:extra.signal});
    }
    return api(base(workflowId), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...metadata, ...(staged ? { uploadId: staged } : { video }) }) });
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
