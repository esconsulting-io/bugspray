import type express from "express";
import { createCursorFixes } from "./cursor-fixes.js";
import type { CatalogStore } from "./catalog-store.js";
import type { FixAgentConfig } from "./fix-agent.js";
import { HttpError } from "./validation.js";

/** Register the same permissions and service on the SQLite and D1 HTTP adapters. */
export function registerCursorFixRoutes(app: express.Express, store: CatalogStore, provider: FixAgentConfig | null) {
  const fixes = createCursorFixes(store, provider);
  app.all(["/api/cursor-fixes/settings", "/api/cursor-fixes/models", "/api/cursor-fixes/runs", "/api/cursor-fixes/runs/:runId/cancel"], async (req, res, next) => {
    const identity = res.locals.bugsprayIdentity;
    const canManage = identity ? identity.id === "password-admin" || ["owner", "admin"].includes(identity.role) :
      !res.locals.bugsprayServiceToken && res.locals.bugsprayActor !== "bootstrap-service-token";
    try {
      if (!["GET", "HEAD"].includes(req.method) && !canManage) throw new HttpError(403, "Only workspace admins can manage Cursor fixes.");
      if (req.path === "/api/cursor-fixes/settings") {
        if (!["GET", "HEAD", "PUT"].includes(req.method)) throw new HttpError(405, "Use GET or PUT for Cursor settings.");
        const settings = req.method === "PUT" ? await fixes.save(req.body) : await fixes.settings();
        return res.json({ settings, available: Boolean(provider), canManage });
      }
      if (["GET", "HEAD"].includes(req.method) && req.path === "/api/cursor-fixes/models") return res.json({ items: await fixes.models() });
      if (["GET", "HEAD"].includes(req.method) && req.path === "/api/cursor-fixes/runs") return res.json({ items: await fixes.runs() });
      if (req.method === "POST" && req.path.endsWith("/cancel")) {
        await fixes.cancel(String(req.params.runId));
        return res.json({ ok: true });
      }
      throw new HttpError(405, "Unsupported Cursor fix operation.");
    } catch (error) { next(error); }
  });
}
