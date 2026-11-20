import express from "express";
import { CatalogError } from "./catalog-common.js";
import { catalogErrorBody } from "./catalog-routes.js";
import type { CatalogStore } from "./catalog-store.js";
import { MAX_BLUEPRINT_IMAGE_BYTES } from "./blueprints-assets.js";
import { createBlueprints, type BlueprintContext, type BlueprintDependencies, type Blueprints } from "./blueprints.js";
import { designRuleRequestContext } from "./design-rule-routes.js";

type Handler = (blueprints: Blueprints, params: string[], query: Record<string, unknown>, body: unknown) => Promise<unknown>;
type Route = { pattern: RegExp; methods: Partial<Record<"GET" | "POST" | "PUT" | "DELETE", Handler>>; created?: "POST" };

/** Every JSON blueprint route (the image routes are separate: they carry bytes, not JSON). */
export const blueprintRoutePattern = /^\/api\/(?:blueprints(?:\/[^/]+(?:\/(?:draft|publish|archive|restore|revisions|screens|checks|failed-checks))?)?|blueprint-checks(?:\/[^/]+(?:\/(?:return|recheck))?)?|blueprint-selection|blueprint-suggestions)\/?$/;
export const blueprintAssetRoutePattern = /^\/api\/blueprint-assets(?:\/[^/]+)?\/?$/;
/** Four 2 MiB screenshots in base64 plus text and observations. */
export const BLUEPRINT_CHECK_BODY_LIMIT = "12mb";
/** Mount before a host's app-wide JSON parser (which is smaller locally) so check submissions keep their own limit. */
export const blueprintCheckBodyParser = express.json({ limit: BLUEPRINT_CHECK_BODY_LIMIT });

const noQuery = (query: Record<string, unknown>) => {
  if (Object.keys(query).length) throw new CatalogError(400, "validation", "This blueprint operation accepts no query fields.");
};
const fixed = (operation: (b: Blueprints, params: string[]) => Promise<unknown>): Handler => (b, params, query) => { noQuery(query); return operation(b, params); };
const read = (operation: (b: Blueprints, params: string[], query: Record<string, unknown>) => Promise<unknown>): Handler => (b, params, query) => operation(b, params, query);
const write = (operation: (b: Blueprints, params: string[], body: unknown) => Promise<unknown>): Handler => (b, params, query, body) => { noQuery(query); return operation(b, params, body); };

const routes: Route[] = [
  { pattern: /^blueprints$/, created: "POST", methods: { GET: read((b, _p, query) => b.list(query)), POST: write((b, _p, body) => b.create(body)) } },
  { pattern: /^blueprints\/([^/]+)$/, methods: { GET: fixed((b, [id]) => b.get(id)) } },
  { pattern: /^blueprints\/([^/]+)\/draft$/, methods: { PUT: write((b, [id], body) => b.saveDraft(id, body)), DELETE: write((b, [id], body) => b.discardDraft(id, body)) } },
  { pattern: /^blueprints\/([^/]+)\/publish$/, methods: { POST: write((b, [id], body) => b.publish(id, body)) } },
  { pattern: /^blueprints\/([^/]+)\/archive$/, methods: { POST: write((b, [id], body) => b.archive(id, body)) } },
  { pattern: /^blueprints\/([^/]+)\/restore$/, methods: { POST: write((b, [id], body) => b.restore(id, body)) } },
  { pattern: /^blueprints\/([^/]+)\/revisions$/, methods: { GET: fixed((b, [id]) => b.revisions(id)) } },
  { pattern: /^blueprints\/([^/]+)\/screens$/, methods: { GET: fixed((b, [id]) => b.screens(id)) } },
  { pattern: /^blueprints\/([^/]+)\/checks$/, methods: { GET: read((b, [id], query) => b.checks(id, query)) } },
  { pattern: /^blueprints\/([^/]+)\/failed-checks$/, methods: { GET: read((b, [id], query) => b.failedChecks(id, query)) } },
  { pattern: /^blueprint-checks$/, created: "POST", methods: { POST: write((b, _p, body) => b.submitCheck(body)) } },
  { pattern: /^blueprint-checks\/([^/]+)$/, methods: { GET: fixed((b, [id]) => b.getCheck(id)) } },
  { pattern: /^blueprint-checks\/([^/]+)\/return$/, methods: { POST: write((b, [id], body) => b.returnCheck(id, body)) } },
  { pattern: /^blueprint-checks\/([^/]+)\/recheck$/, created: "POST", methods: { POST: write((b, [id], body) => b.recheck(id, body)) } },
  { pattern: /^blueprint-selection$/, methods: { POST: write((b, _p, body) => b.select(body)) } },
  { pattern: /^blueprint-suggestions$/, created: "POST", methods: { POST: write((b, _p, body) => b.suggest(body)) } }
];

/** Routes one JSON blueprint request. `created` tells an HTTP host to answer 201. 405s carry the Allow list. */
export async function routeBlueprints(blueprints: Blueprints, method: string, path: string, query: unknown, body: unknown) {
  const relative = path.replace(/^\/api\//, "").replace(/\/+$/, "");
  const verb = (method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase()) as keyof Route["methods"];
  for (const route of routes) {
    const match = relative.match(route.pattern);
    if (!match) continue;
    let params: string[];
    try { params = match.slice(1).map(decodeURIComponent); }
    catch { throw new CatalogError(400, "validation", "Invalid blueprint record ID."); }
    const handler = route.methods[verb];
    if (!handler) {
      const allowed = Object.keys(route.methods).flatMap(name => name === "GET" ? ["GET", "HEAD"] : [name]);
      throw Object.assign(new CatalogError(405, "method_not_allowed", "This blueprint operation is not supported."), { allow: allowed.join(", ") });
    }
    const result = await handler(blueprints, params, (query ?? {}) as Record<string, unknown>, body);
    return { result, created: route.created === verb };
  }
  throw new CatalogError(404, "not_found", "Blueprint route not found.");
}

/** The in-process form used by hosted MCP: the response body only. */
export async function dispatchBlueprints(blueprints: Blueprints, method: string, path: string, query: unknown, body: unknown) {
  return (await routeBlueprints(blueprints, method, path, query, body)).result;
}

export type BlueprintRouteOptions = { baseUrl: string; dependencies: () => BlueprintDependencies };

/**
 * Express wiring for both hosts. Register before the app-wide JSON parser so checks get their own body limit; image
 * uploads are raw bytes (validated by signature, never trusted by header) and images are served with their stored type.
 */
export function registerBlueprintRoutes(app: express.Express, store: CatalogStore, options: BlueprintRouteOptions) {
  const service = (req: express.Request, res: express.Response) =>
    createBlueprints(store, designRuleRequestContext(res, options.baseUrl || `${req.protocol}://${req.get("host")}`) as BlueprintContext, options.dependencies());
  const fail = (error: unknown, res: express.Response, next: express.NextFunction) => {
    if (!(error instanceof CatalogError)) return next(error);
    const allow = (error as CatalogError & { allow?: string }).allow;
    if (allow) res.setHeader("Allow", allow);
    return res.status(error.status).json(catalogErrorBody(error));
  };
  const tooLarge = (error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if ((error as { type?: string }).type === "entity.too.large") return res.status(413).json(catalogErrorBody(new CatalogError(413, "too_large", "This request is too large.")));
    return next(error);
  };

  app.post("/api/blueprint-assets", express.raw({ type: () => true, limit: MAX_BLUEPRINT_IMAGE_BYTES }), async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    try {
      const bytes = Buffer.isBuffer(req.body) ? new Uint8Array(req.body) : new Uint8Array();
      return res.status(201).json(await service(req, res).uploadAsset(bytes, req.get("content-type")));
    } catch (error) { return fail(error, res, next); }
  }, tooLarge);
  app.get("/api/blueprint-assets/:assetId", async (req, res, next) => {
    try {
      const { contentType, bytes } = await service(req, res).readAsset(req.params.assetId);
      res.setHeader("Content-Type", contentType);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
      res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
      return res.end(Buffer.from(bytes));
    } catch (error) { return fail(error, res, next); }
  });
  app.all(blueprintAssetRoutePattern, (_req, res) => {
    res.setHeader("Allow", "GET, HEAD, POST");
    return res.status(405).json(catalogErrorBody(new CatalogError(405, "method_not_allowed", "This blueprint image operation is not supported.")));
  });

  app.post("/api/blueprint-checks", blueprintCheckBodyParser, tooLarge);
  app.all(blueprintRoutePattern, async (req, res, next) => {
    try {
      const { result, created } = await routeBlueprints(service(req, res), req.method, req.path, req.query, req.body);
      return res.status(created ? 201 : 200).json(result);
    } catch (error) { return fail(error, res, next); }
  });
}
