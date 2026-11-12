import fs from "node:fs";
import path from "node:path";
import { Router } from "express";
import type { Settings } from "../../shared/types.js";

/** Local display fixtures, never provider credentials or an alternate production backend. */
export function createUiPreviewRouter(dataDir: string, getSettings: () => Settings) {
  if (process.env.NODE_ENV === "production") throw new Error("UI preview fixtures cannot run in production.");
  const responses = JSON.parse(fs.readFileSync(path.join(dataDir, "ui-preview.json"), "utf8")) as Record<string, unknown>;
  const router = Router();
  router.use((req, res, next) => {
    const response = responses[req.path];
    if (req.method === "GET" && response) {
      res.setHeader("X-Bugspray-Preview", "1");
      return res.json(req.path === "/api/settings" ? { ...getSettings(), ...response as object } : response);
    }
    if (req.path === "/api/settings" || req.path.startsWith("/api/integrations/") ||
        /^\/api\/auth-profiles\/[^/]+\/(authenticate|storage-state|validate)$/.test(req.path) ||
        (req.method !== "GET" && /^\/api\/findings\/[^/]+\/fix$/.test(req.path)) ||
        /^\/api\/findings\/[^/]+\/(github|linear|repro|repro-validation|repro-script)$/.test(req.path)) {
      return res.status(409).json({ error: "Demo connections and execution are read-only in this UI preview. Findings and comments remain editable." });
    }
    next();
  });
  return router;
}
