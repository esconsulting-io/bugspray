import { z } from "zod";
import type express from "express";
import { suitePlanSchema } from "../../shared/suite-planning.js";
import type { SuitePlanRuntime } from "./suite-plan-runtime.js";
import { HttpError } from "./validation.js";
export const suitePlanRoutePattern = /^\/api\/suite-plans(?:\/[^/]+(?:\/(?:current|dispatch|collect))?)?$/;
const querySchema = z.object({ pr: z.string().regex(/^[1-9][0-9]*$/).transform(Number).pipe(z.number().int().max(2147483647)) }).strict();
export async function dispatchSuitePlanRoute(runtime: SuitePlanRuntime, method: string, path: string, query: unknown, body?: unknown) {
  const resolved = await runtime();
  if (resolved.status !== "available") return resolved;
  const { bridge, scope } = resolved;
  const parts = path.split("/");
  if (method === "POST" && !parts[3]) {
    z.object({}).strict().parse(query); return bridge.save(body);
  }
  const { pr } = querySchema.parse(query);
  if (!parts[3] && ["GET", "HEAD"].includes(method)) return { status: "available", scope, ...await bridge.plans.list(pr) };
  const id = suitePlanSchema.shape.id.parse(parts[3]);
  if (["GET", "HEAD"].includes(method) && !parts[4]) {
    const record = await bridge.plans.read(id, pr);
    return record ? { status: "stored", scope, ...record } : { status: "not_found", scope, plan: null };
  }
  if (["GET", "HEAD"].includes(method) && parts[4] === "current") return bridge.freshness(id, pr);
  if (method === "POST" && parts[4] === "dispatch") { z.object({}).strict().parse(body ?? {}); return bridge.dispatch(id, pr); }
  if (method === "POST" && parts[4] === "collect") {
    const request = z.object({ requestId: suitePlanSchema.shape.id }).strict().parse(body);
    return bridge.collect(id, pr, request.requestId);
  }
  throw new HttpError(405, "Unsupported suite-plan operation.");
}
/** Mount behind ordinary API authentication/role checks. Dispatch/collect are admin operations. */
export function registerSuitePlanRoutes(app: express.Express, runtime: SuitePlanRuntime) {
  app.all(suitePlanRoutePattern, async (req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      res.json(await dispatchSuitePlanRoute(runtime, req.method, req.path, req.query, req.body));
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error: "Invalid bounded suite-plan request.", details: error.issues.slice(0, 30).map(i => `${i.path.join(".")}: ${i.message}`) });
      next(error);
    }
  });
}
