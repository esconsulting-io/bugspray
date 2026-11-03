import type express from "express";
import { createCatalog, CatalogError, type CatalogContext } from "./catalog.js";
import type { CatalogStore } from "./catalog-store.js";

export function catalogErrorBody(error: CatalogError) {
  return { error: error.message, code: error.code, ...(error.fieldErrors ? { fieldErrors: error.fieldErrors } : {}), ...(error.conflict ? { conflict: error.conflict } : {}) };
}
export function registerCatalogRoutes(app: express.Express, store: CatalogStore, baseUrl: string) {
  app.all(["/api/products", "/api/products/:productId"], async (req, res, next) => {
    const identity = res.locals.bugsprayIdentity;
    const token = res.locals.bugsprayServiceToken;
    const context: CatalogContext = {
      principal: identity ? `user:${identity.id}` : token ? `service:${token.id || "bootstrap"}` : res.locals.bugsprayActor === "bootstrap-service-token" ? "service:bootstrap-service-token" : "installation:local",
      canWrite: identity ? identity.role !== "read_only" : token ? Boolean(token.scopes?.includes("mcp")) : true,
      baseUrl: baseUrl || `${req.protocol}://${req.get("host")}`
    };
    const catalog = createCatalog(store, context);
    try {
      const id = typeof req.params.productId === "string" ? req.params.productId : undefined;
      if (["GET", "HEAD"].includes(req.method)) return res.json(id ? await catalog.get(id) : await catalog.list(req.query));
      if (req.method === "POST" && !id) { const result = await catalog.create(req.body); return res.status(result.replayed ? 200 : 201).json(result); }
      if (req.method === "PATCH" && id) return res.json(await catalog.update(id, req.body));
      res.setHeader("Allow", id ? "GET, HEAD, PATCH" : "GET, HEAD, POST");
      return res.status(405).json({ error: "This product operation is not supported.", code: "method_not_allowed" });
    } catch (error) {
      if (error instanceof CatalogError) return res.status(error.status).json(catalogErrorBody(error));
      next(error);
    }
  });
}
