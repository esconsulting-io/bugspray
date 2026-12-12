import { z } from "zod";
import type { CatalogStore } from "./catalog-store.js";
import { requireSlackReviewer } from "./slack-finding-actions.js";
import { slackCall } from "./slack.js";
import { HttpError } from "./validation.js";
import { isSlackDirectMessageChannel, slackAgentCallbackUrl, type SlackAgentSurface } from "../../shared/slack-agent.js";
import { readBoundedRequestBody } from "../../shared/http-body.js";
import { rememberSlackRetestOrigin } from "./slack-retests.js";

export type SlackAgentDelivery = {
  body: string;
  timestamp: string;
  signature: string;
};
const id = z.string().min(1).max(200);

/** Relays authenticated Slack bytes after checking this tenant's current membership and channel. */
export function createSlackAgentRelay(deps: {
  store: CatalogStore;
  eventsUrl?: string;
  apiUrl: string;
  token: () => Promise<string>;
}) {
  const eventsUrl = slackAgentCallbackUrl(deps.eventsUrl);
  return {
    async accept(delivery: SlackAgentDelivery, surface: SlackAgentSurface = "events") {
      try {
        return await relay(delivery, surface);
      } catch (error) {
        if (error instanceof z.ZodError || error instanceof SyntaxError)
          throw new HttpError(400, "Invalid Slack agent event or interaction.");
        throw error;
      }
    }
  };

  async function relay(delivery: SlackAgentDelivery, surface: SlackAgentSurface) {
    z.object({ body: z.string(), timestamp: id, signature: id }).parse(delivery);
    z.enum(["events", "interactivity"]).parse(surface);
    if (new TextEncoder().encode(delivery.body).byteLength > 64 * 1024)
      throw new HttpError(413, "Slack agent event exceeds 64 KiB.");
    const payload = surface === "events" ? JSON.parse(delivery.body)
      : JSON.parse(new URLSearchParams(delivery.body).get("payload") || "");
    const envelope = z.object({ type: id }).passthrough().parse(payload);
    if (surface === "events" && envelope.type === "url_verification") {
      z.object({ challenge: z.string().min(1).max(1000) }).parse(payload);
      return { challenge: String(payload.challenge) };
    }
    // Disabling a tenant is intentional: acknowledge without work so Slack does not retry it.
    if (!eventsUrl) return { ok: true };
    const deadline = AbortSignal.timeout(2000);
    if (surface === "events") {
      if (envelope.type !== "event_callback")
        return { ok: true };
      const event = z.object({ type: id, bot_id: z.string().optional(), subtype: z.string().optional() }).passthrough().parse(payload.event);
      const directMessage = event.type === "message" && event.channel_type === "im" &&
        typeof event.channel === "string" && isSlackDirectMessageChannel(event.channel);
      if ((event.type !== "app_mention" && !directMessage) || event.bot_id || event.subtype)
        return { ok: true };
    }
    let teamId: string, channelId: string, userId: string;
    if (surface === "events") {
      const event = z.object({ user: id, channel: id, text: z.string().max(40000), ts: id }).parse(payload.event);
      teamId = id.parse(payload.team_id);
      channelId = event.channel;
      userId = event.user;
      id.parse(payload.event_id);
    }
    else {
      const interaction = z.object({ type: z.literal("block_actions"), team: z.object({ id }), user: z.object({ id }),
        channel: z.object({ id }), actions: z.array(z.object({ action_id: z.literal("slack_regenerate") })).length(1) }).parse(payload);
      teamId = interaction.team.id;
      channelId = interaction.channel.id;
      userId = interaction.user.id;
    }
    const settings = await installation();
    if (settings?.slack_team_id !== teamId)
      throw new HttpError(403, "This Slack workspace is not connected to this Bugspray tenant.");
    const directMessage = isSlackDirectMessageChannel(channelId);
    if (settings?.slack_channel_id !== channelId && !directMessage) return { ok: true };
    const token = await deps.token();
    try {
      await requireSlackReviewer({ store: deps.store, userId,
        lookupUser: user => slackCall(deps.apiUrl, token, "users.info", new URLSearchParams({ user }), { signal: deadline }) });
    }
    catch (error) {
      if (!(error instanceof HttpError) || error.status !== 403)
        throw error;
      // Permission denials are handled privately; acknowledge them so Slack does not retry the turn.
      try {
        await slackCall(deps.apiUrl, token, directMessage ? "chat.postMessage" : "chat.postEphemeral",
          { channel: channelId, ...(!directMessage ? { user: userId } : {}), text: error.message }, { signal: deadline });
      }
      catch {
        console.warn("Slack agent membership notice could not be delivered.");
      }
      return { ok: true };
    }
    // Identity lookup yields to network I/O; a disconnect/reconnect or channel change must win.
    const current = await installation();
    if (current?.slack_team_id !== settings.slack_team_id || current?.slack_channel_id !== settings.slack_channel_id ||
      current?.slack_access_token !== settings.slack_access_token) {
      throw new HttpError(409, "The Slack connection changed. Send Bugspray a new message.");
    }
    if (surface === "events") {
      const event = payload.event;
      await rememberSlackRetestOrigin(deps.store, { team_id: teamId, channel_id: channelId,
        message_ts: event.ts, thread_ts: event.thread_ts ?? event.ts, user_id: userId });
    }
    const response = await fetch(slackAgentCallbackUrl(eventsUrl, surface)!, {
      method: "POST", redirect: "manual", signal: deadline,
      headers: { "Content-Type": surface === "events" ? "application/json" : "application/x-www-form-urlencoded",
        "X-Slack-Request-Timestamp": delivery.timestamp, "X-Slack-Signature": delivery.signature }, body: delivery.body,
    });
    if (!response.ok || !response.headers.get("content-type")?.startsWith("application/json")) {
      throw new HttpError(502, "AgentFlow could not accept the Slack request.");
    }
    const reply = await readBoundedRequestBody(response, 4096);
    if (!reply)
      throw new HttpError(502, "AgentFlow returned an oversized acknowledgement.");
    let acknowledgement: {
      ok?: unknown;
      challenge?: unknown;
    };
    try {
      acknowledgement = JSON.parse(new TextDecoder().decode(reply));
    }
    catch {
      throw new HttpError(502, "AgentFlow returned an invalid acknowledgement.");
    }
    if (!acknowledgement || acknowledgement.ok !== true) {
      throw new HttpError(502, "AgentFlow returned an invalid acknowledgement.");
    }
    return { ok: true };
  }
  async function installation() {
    const [settings] = await deps.store.all("SELECT slack_team_id, slack_channel_id, slack_access_token FROM settings WHERE id=1", []);
    return settings;
  }
}
