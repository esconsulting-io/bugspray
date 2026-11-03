import { z } from "zod";
import type { CatalogMutation, Product, ProductList } from "../../shared/catalog.js";
import type express from "express";
import { createCatalog, CatalogError, type CatalogContext } from "./catalog.js";
import type { CatalogStore } from "./catalog-store.js";

export function catalogErrorBody(error: CatalogError) {
  return { error: error.message, code: error.code, ...(error.fieldErrors ? { fieldErrors: error.fieldErrors } : {}), ...(error.conflict ? { conflict: error.conflict } : {}) };
}
export function registerCatalogRoutes(app: express.Express, store: CatalogStore, baseUrl: string) {
  app.all(["/api/products", "/api/products/:productId", "/api/products/:productId/areas", "/api/product-areas/:areaId"], async (req, res, next) => {
    const identity = res.locals.bugsprayIdentity;
    const token = res.locals.bugsprayServiceToken;
    const context: CatalogContext = {
      principal: identity ? `user:${identity.id}` : token ? `service:${token.id || "bootstrap"}` : res.locals.bugsprayActor === "bootstrap-service-token" ? "service:bootstrap-service-token" : "installation:local",
      canWrite: identity ? identity.role !== "read_only" : token ? Boolean(token.scopes?.includes("mcp")) : true,
      baseUrl: baseUrl || `${req.protocol}://${req.get("host")}`
    };
    const catalog = createCatalog(store, context);
    try {
      const result = await dispatchCatalog(catalog, req.method, req.path, req.query, req.body);
      return res.status(req.method === "POST" && !("replayed" in result && result.replayed) ? 201 : 200).json(result);
    } catch (error) {
      if (error instanceof CatalogError) {
        if (error.status === 405) res.setHeader("Allow", req.path === "/api/products" || req.path.endsWith("/areas") ? "GET, HEAD, POST" : "GET, HEAD, PATCH");
        return res.status(error.status).json(catalogErrorBody(error));
      }
      next(error);
    }
  });
}

export const catalogRoutePattern = /^\/api\/(?:products(?:\/[^/]+(?:\/areas)?)?|product-areas\/[^/]+)$/;
export async function dispatchCatalog(catalog: ReturnType<typeof createCatalog>, method: string, path: string, query: unknown, body: unknown): Promise<CatalogMutation | Product | ProductList> {
  let parts: string[];
  try { parts = path.split("/").map(decodeURIComponent); }
  catch { throw new CatalogError(400, "validation", "Invalid catalog record ID."); }
  const id = parts[3];
  const detail = parts[2] === "product-areas", areas = parts[4] === "areas";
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
