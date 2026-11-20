import { isCatalogBatchRead } from "../../shared/catalog-retrieval.js";
import type { CatalogVideoContext } from "./catalog-videos.js";
import { z } from "zod";
import type express from "express";
import { createCatalog, CatalogError } from "./catalog.js";
import type { CatalogStore } from "./catalog-store.js";

export function catalogErrorBody(error: CatalogError) {
  return { error: error.message, code: error.code, ...(error.fieldErrors ? { fieldErrors: error.fieldErrors } : {}), ...(error.conflict ? { conflict: error.conflict } : {}) };
}
/** Answers a CatalogError as JSON (with its Allow header when it carries one); anything else goes to the host's error handler. */
export function sendCatalogError(error: unknown, res: express.Response, next: express.NextFunction) {
  if (!(error instanceof CatalogError)) return next(error);
  const allow = (error as CatalogError & { allow?: string }).allow;
  if (allow) res.setHeader("Allow", allow);
  return res.status(error.status).json(catalogErrorBody(error));
}
export function registerCatalogRoutes(app: express.Express, store: CatalogStore, baseUrl: string, videoOptions: Pick<CatalogVideoContext, "videoStorage" | "downloadKey"> = {}) {
  app.all(["/api/product-workflows/:workflowId/video-uploads", "/api/product-workflows/:workflowId/video-uploads/:uploadId", "/api/product-workflows/:workflowId/video-uploads/:uploadId/complete", "/api/product-workflows/:workflowId/video-uploads/:uploadId/parts/:partNumber", "/api/product-workflows/:workflowId/videos", "/api/product-workflows/:workflowId/videos/:artifactId", "/api/product-workflows/:workflowId/videos/:artifactId/replace", "/api/product-workflows/:workflowId/videos/:artifactId/download", "/api/products", "/api/products/:productId", "/api/products/:productId/archive", "/api/products/:productId/restore", "/api/products/:productId/areas", "/api/product-areas/:areaId", "/api/product-areas/:areaId/archive", "/api/product-areas/:areaId/restore", "/api/product-areas/:areaId/workflows", "/api/product-workflows", "/api/product-workflows/:workflowId", "/api/product-workflows/:workflowId/move", "/api/product-workflows/:workflowId/archive", "/api/product-workflows/:workflowId/restore", "/api/product-workflows/:workflowId/definitions", "/api/product-workflows/:workflowId/definitions/:definitionId"], async (req, res, next) => {
    const identity = res.locals.bugsprayIdentity;
    const token = res.locals.bugsprayServiceToken;
    const context: CatalogVideoContext = { ...videoOptions,
      principal: identity ? `user:${identity.id}` : token ? `service:${token.id || "bootstrap"}` : res.locals.bugsprayActor === "bootstrap-service-token" ? "service:bootstrap-service-token" : "installation:local",
      canWrite: identity ? identity.role !== "read_only" : token ? Boolean(token.scopes?.includes("mcp")) : true,
      baseUrl: baseUrl || `${req.protocol}://${req.get("host")}`
    };
    const catalog = createCatalog(store, context);
    try {
      const result = await dispatchCatalog(catalog, req.method, req.path, req.query, req.body);
      return res.status(req.method === "POST" && !isCatalogBatchRead(req.method, req.path) && !req.path.includes("/videos") && !req.path.includes("/video-uploads/") && !/\/(move|archive|restore)$/.test(req.path) && !("replayed" in result && result.replayed) ? 201 : 200).json(result);
    } catch (error) {
      if (error instanceof CatalogError && error.status === 405) res.setHeader("Allow", req.path.includes("/video-uploads") ? (req.path.includes("/parts/") ? "PUT" : req.path.endsWith("/complete") || req.path.endsWith("/video-uploads") ? "POST" : "GET, HEAD") : isCatalogBatchRead("POST", req.path) ? "POST" : req.path.includes("/videos") ? (/\/(download|replace)$/.test(req.path) ? "POST" : /\/videos\/[^/]+$/.test(req.path) ? "PATCH, DELETE" : "GET, HEAD, POST") : /\/(move|archive|restore)$/.test(req.path) || req.path.endsWith("/workflows") ? "POST" : req.path.startsWith("/api/product-workflows") ? (req.path.includes("/definitions") || req.path === "/api/product-workflows" ? "GET, HEAD" : "GET, HEAD, PATCH") : req.path === "/api/products" || req.path.endsWith("/areas") ? "GET, HEAD, POST" : "GET, HEAD, PATCH");
      return sendCatalogError(error, res, next);
    }
  });
}

export const catalogRoutePattern = /^\/api\/(?:products(?:\/[^/]+(?:\/(?:areas|archive|restore))?)?|product-areas\/[^/]+(?:\/(?:workflows|archive|restore))?|product-workflows(?:\/[^/]+(?:\/(?:move|archive|restore|video-uploads(?:\/[^/]+(?:\/(?:complete|parts\/[^/]+))?)?|videos(?:\/[^/]+(?:\/(?:download|replace))?)?|definitions(?:\/[^/]+)?))?)?)$/;
export async function dispatchCatalog(catalog: ReturnType<typeof createCatalog>, method: string, path: string, query: unknown, body: unknown) {
  let parts: string[];
  try { parts = path.split("/").map(decodeURIComponent); }
  catch { throw new CatalogError(400, "validation", "Invalid catalog record ID."); }
  const id = parts[3];
  if (parts[2] === "product-workflows") {
    if (["resolve-current", "resolve-definitions"].includes(id) && !parts[4]) {
      if (method !== "POST") return unsupported();
      if (Object.keys(query as object).length) throw new CatalogError(400, "validation", "Batch lookup accepts no query fields.");
      return id === "resolve-current" ? catalog.resolveCurrentWorkflows(body) : catalog.resolveWorkflowDefinitions(body);
    }
    if (parts[4] === "video-uploads") {
      if (Object.keys(query as object).length) throw new CatalogError(400,"validation","Upload operations accept no query fields.");
      if (!parts[5]) return method === "POST" ? catalog.initializeWorkflowVideoUpload(id,body) : unsupported();
      if (parts[6] === "complete") return method === "POST" ? catalog.completeWorkflowVideoUpload(id,parts[5]) : unsupported();
      if (parts[6] === "parts") {
        if (method !== "PUT") return unsupported();
        if (!(body instanceof Uint8Array)) throw new CatalogError(415,"unsupported_media","Upload parts with application/octet-stream.");
        return catalog.putWorkflowVideoUploadPart(id,parts[5],Number(parts[7]),body);
      }
      return ["GET","HEAD"].includes(method) ? catalog.getWorkflowVideoUpload(id,parts[5]) : unsupported();
    }
    if (parts[4] === "videos") {
      if (parts[5]) {
        if (Object.keys(query as object).length) throw new CatalogError(400, "validation", "Video operations accept no query fields.");
        if (parts[6] === "download") return method === "POST" ? catalog.getWorkflowVideoDownload(id, parts[5], body) : unsupported();
        if (parts[6] === "replace") return method === "POST" ? catalog.replaceWorkflowVideo(id, parts[5], body) : unsupported();
        if (method === "PATCH") return catalog.updateWorkflowVideo(id, parts[5], body);
        if (method === "DELETE") return catalog.detachWorkflowVideo(id, parts[5], body);
        return unsupported();
      }
      if (method === "POST") return catalog.attachWorkflowVideo(id, body);
      return ["GET", "HEAD"].includes(method) ? catalog.listWorkflowVideos(id, query) : unsupported();
    }
    if (["move", "archive", "restore"].includes(parts[4])) {
      if (method !== "POST") return unsupported();
      return parts[4] === "move" ? catalog.moveWorkflow(id, body) : parts[4] === "archive" ? catalog.archiveWorkflow(id, body) : catalog.restoreWorkflow(id, body);
    }
    if (method === "PATCH" && id && !parts[4]) return catalog.updateWorkflow(id, body);
    if (!["GET", "HEAD"].includes(method)) return unsupported();
    if (parts[4] === "definitions") {
      if (!parts[5]) return catalog.listWorkflowDefinitions(id, query);
      if (Object.keys(query as object).length) throw new CatalogError(400, "validation", "Saved-version lookup accepts no query fields.");
      return catalog.getWorkflowDefinition(id, parts[5]);
    }
    if (!id) return catalog.listWorkflows(query);
    const parsed = hierarchyQuery.safeParse(query);
    if (!parsed.success) throw new CatalogError(400, "validation", "Supply only an optional productId for workflow detail.");
    return catalog.getWorkflow(id, parsed.data.productId);
  }
  if (parts[2] === "product-areas" && parts[4] === "workflows") return method === "POST" ? catalog.createWorkflow(id, body) : unsupported();
  const detail = parts[2] === "product-areas", areas = parts[4] === "areas";
  if (["archive", "restore"].includes(parts[4])) {
    if (method !== "POST") return unsupported();
    return detail ? parts[4] === "archive" ? catalog.archiveArea(id, body) : catalog.restoreArea(id, body)
      : parts[4] === "archive" ? catalog.archive(id, body) : catalog.restore(id, body);
  }
  if (["GET", "HEAD"].includes(method)) {
    if (detail) {
      const parsed = hierarchyQuery.safeParse(query);
      if (!parsed.success) throw new CatalogError(400, "validation", "Supply only an optional productId for area detail.");
      return catalog.getArea(id, parsed.data.productId);
    }
    return areas ? catalog.listAreas(id, query) : id ? catalog.get(id) : catalog.list(query);
  }
  if (method === "POST" && !detail) return areas ? catalog.createArea(id, body) : !id ? catalog.create(body) : unsupported();
  if (method === "PATCH" && id && !areas) return detail ? catalog.updateArea(id, body) : catalog.update(id, body);
  return unsupported();
}
const hierarchyQuery = z.object({ productId: z.string().min(1).optional() }).strict();
function unsupported(): never { throw new CatalogError(405, "method_not_allowed", "This catalog operation is not supported."); }
