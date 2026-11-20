import type express from "express";
import { CatalogError } from "./catalog-common.js";
import { sendCatalogError } from "./catalog-routes.js";

/** Shared plumbing for table-driven JSON routers (design rules, blueprints): handler shapes, matching, 405s and JSON answers. */
export type RouteQuery = Record<string, unknown>;
export type RouteHandler<S> = (service: S, params: string[], query: RouteQuery, body: unknown) => Promise<unknown>;
export type CatalogRoute<S, V extends string> = { pattern: RegExp; methods: Partial<Record<V, RouteHandler<S>>>; created?: "POST" };

/** `read` passes query fields through; `fixed` and `write` reject any, naming the `noun` (such as "blueprint"). */
export function routeHandlers<S>(noun: string) {
  const noQuery = (query: RouteQuery) => {
    if (Object.keys(query).length) throw new CatalogError(400, "validation", `This ${noun} operation accepts no query fields.`);
  };
  return {
    read: (operation: (service: S, params: string[], query: RouteQuery) => Promise<unknown>): RouteHandler<S> =>
      (service, params, query) => operation(service, params, query),
    fixed: (operation: (service: S, params: string[]) => Promise<unknown>): RouteHandler<S> =>
      (service, params, query) => { noQuery(query); return operation(service, params); },
    write: (operation: (service: S, params: string[], body: unknown) => Promise<unknown>): RouteHandler<S> =>
      (service, params, query, body) => { noQuery(query); return operation(service, params, body); }
  };
}

const capitalized = (noun: string) => noun.charAt(0).toUpperCase() + noun.slice(1);

/** The first route whose pattern matches the path under /api/, with its decoded ID segments; HEAD is answered as GET. */
export function matchRoute<S, V extends string>(routes: CatalogRoute<S, V>[], method: string, path: string, noun: string) {
  const relative = path.replace(/^\/api\//, "").replace(/\/+$/, "");
  const verb = (method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase()) as V;
  for (const route of routes) {
    const match = relative.match(route.pattern);
    if (!match) continue;
    let params: string[];
    try { params = match.slice(1).map(decodeURIComponent); }
    catch { throw new CatalogError(400, "validation", `Invalid ${noun} record ID.`); }
    return { route, params, verb };
  }
  throw new CatalogError(404, "not_found", `${capitalized(noun)} route not found.`);
}

/** A 405 carrying the route's Allow list (GET implies HEAD), plus any `extra` verbs the caller answers itself. */
export function methodNotAllowed<S, V extends string>(route: CatalogRoute<S, V>, noun: string, extra: string[] = []) {
  const allowed = Object.keys(route.methods).flatMap(name => name === "GET" ? ["GET", "HEAD"] : [name]);
  return Object.assign(new CatalogError(405, "method_not_allowed", `This ${noun} operation is not supported.`), { allow: [...allowed, ...extra].join(", ") });
}

/** An Express handler answering a table router's result as JSON: 201 when it `created` a record, CatalogErrors as JSON. */
export function catalogJsonRoute(handle: (req: express.Request, res: express.Response) => Promise<{ result: unknown; created: boolean }>) {
  return async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    try {
      const { result, created } = await handle(req, res);
      return res.status(created ? 201 : 200).json(result);
    } catch (error) { return sendCatalogError(error, res, next); }
  };
}
