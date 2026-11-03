import { z } from "zod";
import { registryRepository } from "../../shared/suite-registry.js";
import { HttpError } from "./validation.js";
import type express from "express";
import type { createSuitePlanningCoordinator } from "./suite-planning-coordinator.js";
export function planningRouteInput(candidate: string, query: Record<string, unknown>) {
  const parsed = z.object({ pr: z.string().regex(/^[1-9][0-9]*$/).transform(Number), repository: registryRepository }).strict().safeParse(query);
  if (!parsed.success) throw new HttpError(400, "Supply only pr and repository query fields.");
  return { candidate, ...parsed.data };
}
export function registerSuitePlanningRoute(app: express.Express, coordinator: ReturnType<typeof createSuitePlanningCoordinator>) {
  app.get("/api/suite-planning/:candidate", async (req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      res.json(await coordinator.prepare(planningRouteInput(String(req.params.candidate), req.query)));
    } catch (error) { next(error); }
  });
}
