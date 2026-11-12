import type express from "express";
import type { createSlackFixSettings } from "./slack-fix-settings.js";
import { HttpError } from "./validation.js";
import type { Finding } from "../../shared/types.js";
import { buildAgentHandoff } from "../../shared/agent-handoff.js";

export function registerSlackFixSettingsRoutes(app: express.Express, settings: ReturnType<typeof createSlackFixSettings>) {
  app.all(["/api/slack-fix/settings", "/api/slack-fix/models"], async (req, res, next) => {
    const identity = res.locals.bugsprayIdentity;
    const canManage = identity ? identity.id === "password-admin" || ["owner", "admin"].includes(identity.role) :
      !res.locals.bugsprayServiceToken && res.locals.bugsprayActor !== "bootstrap-service-token";
    try {
      if (!canManage) throw new HttpError(403, "Only workspace owners and admins can configure Slack Fix.");
      if (req.path.endsWith("/models") && ["GET", "HEAD"].includes(req.method)) return res.json({ items: await settings.models() });
      if (req.path.endsWith("/models") && req.method === "POST") return res.json({ items: await settings.models(req.body) });
      if (req.path.endsWith("/settings")) {
        if (["GET", "HEAD"].includes(req.method)) return res.json({ ...await settings.get(), canManage });
        if (req.method === "PUT") return res.json({ ...await settings.save(req.body), canManage });
      }
      throw new HttpError(405, "Unsupported Slack Fix operation.");
    } catch (error) { next(error); }
  });
}

/** Handoff pages only read finding context; cloud work still starts through the signed Slack interaction. */
export function registerSlackFixHandoffRoute(app: express.Express, settings: ReturnType<typeof createSlackFixSettings>,
  getFinding: (id: string) => Finding | null | Promise<Finding | null>, publicUrl: string) {
  app.get("/api/slack-fix/handoff/:findingId", async (req, res, next) => {
    try {
      const finding = await getFinding(String(req.params.findingId));
      if (!finding || finding.archivedAt) throw new HttpError(404, "Finding unavailable.");
      const { settings: configuration } = await settings.get();
      if (["cursor", "claude"].includes(configuration.action)) throw new HttpError(409, "The workspace now uses a cloud fix. Click Fix in Slack to start it.");
      const repository = configuration.repository.replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "");
      res.json({ action: configuration.action, title: finding.title, findingNumber: finding.publicNumber,
        handoff: buildAgentHandoff({ findingNumber: finding.publicNumber, findingTitle: finding.title,
          bugsprayOrigin: publicUrl || `${req.protocol}://${req.get("host")}`,
          repository: configuration.repository.startsWith("https://github.com/") ? repository : "", instructions: configuration.instructions }) });
    } catch (error) { next(error); }
  });
}
