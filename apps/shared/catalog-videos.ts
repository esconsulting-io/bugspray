import { z } from "zod";
const catalogRequestId = z.string().min(1).max(128);
const catalogVersion = z.number().int().positive();

export const CATALOG_VIDEO_MAX_BYTES = 25 * 1024 * 1024;
export const CATALOG_VIDEO_ENVELOPE_BYTES = 40 * 1024 * 1024;
export const CATALOG_VIDEO_MAX_ATTACHMENTS = 10;
export const catalogVideoSchema = z.object({
  artifactId: z.string(), illustratedDefinitionId: z.string(), illustratedSequence: z.number().int().positive(),
  title: z.string(), note: z.string().nullable(), capturedAt: z.string().nullable(), captureContext: z.string().nullable(),
  author: z.string(), createdAt: z.string(), filename: z.string(), mimeType: z.enum(["video/mp4", "video/webm"]), sizeBytes: z.number().int().positive(), url: z.string()
});
export const attachWorkflowVideoSchema = z.object({
  requestId: catalogRequestId, expectedVersion: catalogVersion,
  video: z.object({ filename: z.string().min(1).max(255).refine(v => !/[\\/\x00-\x1f]/.test(v), "Supply a filename without directories or control characters."), mimeType: z.string().max(100), dataBase64: z.string() }).strict(),
  title: z.string().trim().min(1).max(200), note: z.string().max(4000).nullable().optional(),
  illustratedDefinitionId: z.string().min(1).max(200).optional(), capturedAt: z.iso.datetime({ offset: true }).nullable().optional(), captureContext: z.string().max(4000).nullable().optional()
}).strict();
export const workflowVideoQuerySchema = z.object({ definitionId: z.string().min(1).max(200).optional() }).strict();
export type WorkflowVideo = z.infer<typeof catalogVideoSchema>;

export const detachWorkflowVideoSchema = z.object({ requestId: catalogRequestId, expectedVersion: catalogVersion }).strict();
export const updateWorkflowVideoSchema = detachWorkflowVideoSchema.extend({
  title: attachWorkflowVideoSchema.shape.title.optional(), note: attachWorkflowVideoSchema.shape.note,
  illustratedDefinitionId: attachWorkflowVideoSchema.shape.illustratedDefinitionId
}).refine(v => v.title !== undefined || v.note !== undefined || v.illustratedDefinitionId !== undefined, "Change the title, note or illustrated saved version.");

export function isCatalogVideoMutation(method: string, pathname: string) {
  return (["PATCH", "DELETE"].includes(method) && /^\/api\/product-workflows\/[^/]+\/videos\/[^/]+$/.test(pathname)) ||
    (method === "POST" && /^\/api\/product-workflows\/[^/]+\/videos\/[^/]+\/replace$/.test(pathname));
}
