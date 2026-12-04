import express from "express";
import { verifySlackSignature } from "./slack-signature.js";
import type { createSlackFindingActions } from "./slack-finding-actions.js";
import type { createSlackAgentRelay } from "./slack-agent-relay.js";

export const slackActionsPath = "/api/integrations/slack/actions";
export const slackEventsPath = "/api/integrations/slack/events";

/** This public endpoint authenticates Slack before parsing or acting on its payload. */
export function registerSlackRoutes(app: express.Express, signingSecret: string | undefined,
  actions: ReturnType<typeof createSlackFindingActions>, agent?: ReturnType<typeof createSlackAgentRelay>) {
  app.post([slackActionsPath, slackEventsPath], express.raw({ type: ["application/x-www-form-urlencoded", "application/json"], limit: "64kb" }), async (req, res) => {
    if (!Buffer.isBuffer(req.body) || !verifySlackSignature(signingSecret, req.header("x-slack-request-timestamp"), req.header("x-slack-signature"), req.body)) {
      return res.status(401).json({ error: "A valid Slack signature is required." });
    }
    const delivery = { body: req.body.toString("utf8"), timestamp: req.header("x-slack-request-timestamp")!, signature: req.header("x-slack-signature")! };
    if (req.path === slackEventsPath) {
      if (!agent) return res.status(409).json({ error: "The Slack agent is not configured." });
      return res.json(await agent.accept(delivery));
    }
    let payload: unknown;
    try { payload = JSON.parse(new URLSearchParams(req.body.toString("utf8")).get("payload") || ""); }
    catch { return res.status(400).json({ error: "Invalid Slack interaction." }); }
    if (agent && typeof payload === "object" && payload !== null && "actions" in payload && Array.isArray(payload.actions) &&
      payload.actions.length === 1 && payload.actions[0]?.action_id === "slack_regenerate") {
      return res.json(await agent.accept(delivery, "interactivity"));
    }
    res.json(await actions.accept(payload));
  });
}
