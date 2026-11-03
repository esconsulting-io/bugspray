import type express from "express";
import type { createSuiteDiscovery } from "./suite-discovery.js";

/** No identity is the password-free local installation or legacy admin session.
 * Service credentials never grant administrator writes. */
export function canManageSuiteDiscovery(locals: Record<string, unknown>) {
  const identity = locals.bugsprayIdentity as { id?: string; role?: string } | undefined;
  if (identity) return identity.role === "admin" || identity.role === "owner" || (identity.role === undefined && identity.id === "password-admin");
  return !locals.bugsprayServiceToken && locals.bugsprayActor !== "bootstrap-service-token";
}
export function registerSuiteDiscoveryRoutes(app: express.Express, discovery: ReturnType<typeof createSuiteDiscovery>, audit?: (res: express.Response) => Promise<void>) {
  app.get("/api/suite-discovery", async (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const settings = await discovery.read(canManageSuiteDiscovery(res.locals));
      res.json(settings);
    }
    catch (error) { next(error); }
  });
  app.patch("/api/suite-discovery", async (req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const result = await discovery.save(req.body, canManageSuiteDiscovery(res.locals));
      if (audit) await audit(res);
      res.json(result);
    } catch (error) { next(error); }
  });
}
