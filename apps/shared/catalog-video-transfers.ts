import { z } from "zod";
import { attachWorkflowVideoSchema } from "./catalog-videos.js";
export const CATALOG_VIDEO_STAGED_MAX_BYTES = 500 * 1024 * 1024;
export const CATALOG_VIDEO_PART_BYTES = 20 * 1024 * 1024;
export const initializeWorkflowVideoUploadSchema = z.object({
  requestId: z.string().min(1).max(128), filename: attachWorkflowVideoSchema.shape.video.shape.filename,
  mimeType: z.string().max(100), sizeBytes: z.number().int().positive()
}).strict();
export const attachStagedWorkflowVideoSchema = attachWorkflowVideoSchema.omit({ video: true }).extend({ uploadId: z.string().min(1).max(200) }).strict();
export type CatalogVideoUploadPart = { partNumber: number; sizeBytes: number; contentHash: string };
export type CatalogVideoUploadStatus = {
  id: string; workflowId: string; filename: string; mimeType: string; sizeBytes: number;
  state: "pending" | "completed" | "consumed"; initialized: boolean; partSize: number; expiresAt: string; parts: CatalogVideoUploadPart[];
};
