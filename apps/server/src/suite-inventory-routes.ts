import express from "express";
import { z } from "zod";
import { GITHUB_WEBHOOK_BODY_LIMIT, GITHUB_WEBHOOK_PATH, classifyGitHubWebhookEvent, parseGitHubWebhookPayload, readGitHubWebhookHeaders, verifyGitHubWebhookSignature } from "./github-webhook.js";
import { readGitHubWebhookSecret } from "./github-app.js";
import type { createCandidateInventoryImports } from "./suite-inventory-import.js";

type Imports = ReturnType<typeof createCandidateInventoryImports>;
/** Mount behind the deployment's ordinary API authorization middleware. */
export function registerInventoryReadRoute(app: express.Express, imports: Imports) {
  app.get("/api/suite-inventories", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await imports.list());
  });
  app.get("/api/suite-inventories/workflow-links", async (req, res, next) => {
    try { res.setHeader("Cache-Control", "no-store"); res.json(await imports.workflowLinks(req.query)); }
    catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error: "Supply productId, workflowId and an optional continuation cursor." });
      next(error);
    }
  });
  app.get("/api/suite-inventories/:candidate", async (req, res, next) => {
    try { res.setHeader("Cache-Control", "no-store"); res.json(await imports.read(String(req.params.candidate), req.query.pr, req.query.repository)); }
    catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error: "Supply a full candidate SHA and positive pr query parameter." });
      next(error);
    }
  });
}
/** Local Node has no PR gate webhook; this route imports inventory only. Mount before JSON/auth. */
export function registerLocalInventoryWebhook(app: express.Express, imports: Imports, configuredSecret?: string) {
  const secret = readGitHubWebhookSecret(configuredSecret);
  app.post(GITHUB_WEBHOOK_PATH, express.raw({ type: "application/json", limit: GITHUB_WEBHOOK_BODY_LIMIT }), async (req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      if (!secret) return res.status(409).json({ error: "GitHub webhook secret is not configured." });
      const headers = readGitHubWebhookHeaders(name => req.header(name));
      if (!Buffer.isBuffer(req.body)) return res.status(415).json({ error: "Expected application/json body." });
      if (!await verifyGitHubWebhookSignature(secret, headers.signature, req.body)) return res.status(401).json({ error: "Invalid GitHub webhook signature." });
      if (!headers.deliveryId) return res.status(400).json({ error: "Missing GitHub delivery ID." });
      const event = classifyGitHubWebhookEvent(headers.event, parseGitHubWebhookPayload(req.body));
      res.status(202).json({ inventory: event ? await imports.onEvent(event, headers.event) : { status: "not_triggered" } });
    } catch (error) { next(error); }
  });
}
