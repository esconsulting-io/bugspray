import express from "express";
import { verifySlackSignature } from "./slack-signature.js";
import type { createSlackFindingActions } from "./slack-finding-actions.js";

export const slackActionsPath = "/api/integrations/slack/actions";

/** This public endpoint authenticates Slack before parsing or acting on its payload. */
export function registerSlackActionRoute(app: express.Express, signingSecret: string | undefined,
  actions: ReturnType<typeof createSlackFindingActions>) {
  app.post(slackActionsPath, express.raw({ type: "application/x-www-form-urlencoded", limit: "64kb" }), async (req, res) => {
    if (!Buffer.isBuffer(req.body) || !verifySlackSignature(signingSecret, req.header("x-slack-request-timestamp"), req.header("x-slack-signature"), req.body)) {
      return res.status(401).json({ error: "A valid Slack signature is required." });
    }
    let payload: unknown;
    try { payload = JSON.parse(new URLSearchParams(req.body.toString("utf8")).get("payload") || ""); }
    catch { return res.status(400).json({ error: "Invalid Slack interaction." }); }
    res.json(await actions.accept(payload));
  });
}
