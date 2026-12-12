export type SlackAgentSurface = "events" | "interactivity";

export function isSlackDirectMessageChannel(channelId: string) {
  return /^D[A-Z0-9]+$/.test(channelId);
}

const callbackPath = /^\/api\/v1\/slack\/tenants\/[a-zA-Z0-9_-]+\/events$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Pins delivery to one operator-configured AgentFlow tenant/bot; requests cannot select a destination. */
export function slackAgentCallbackUrl(value: string | undefined, surface: SlackAgentSurface = "events") {
  if (!value?.trim())
    return null;
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.port || !callbackPath.test(url.pathname) ||
    [...url.searchParams.keys()].some(key => key !== "bot_id") || url.searchParams.getAll("bot_id").length !== 1 ||
    !uuid.test(url.searchParams.get("bot_id") || "")) {
    throw new Error("Configure a credential-free HTTPS AgentFlow tenant events URL with exactly one bot_id.");
  }
  if (surface === "interactivity")
    url.pathname = url.pathname.replace(/\/events$/, "/interactivity");
  return url.href;
}
