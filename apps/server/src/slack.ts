import type { Finding, SlackChannel } from "../../shared/types.js";
import { findingSeverityScoreLabel } from "../../shared/severity.js";
import { urlWithSearchParams } from "./utils.js";

export const DEFAULT_SLACK_API_URL = "https://slack.com/api";
const SLACK_AUTHORIZE_URL = "https://slack.com/oauth/v2/authorize";
const SLACK_SCOPES = "channels:read,groups:read,chat:write,files:write,users:read,users:read.email";

export type SlackAppConfig = {
  clientId: string;
  clientSecret: string;
  apiUrl: string;
};

export type SlackFindingNotificationKind = "new" | "regression";

export function readSlackAppConfig(values: {
  clientId?: string;
  clientSecret?: string;
  apiUrl?: string;
}): SlackAppConfig | null {
  const clientId = values.clientId?.trim() || "";
  const clientSecret = values.clientSecret?.trim() || "";
  if (!clientId && !clientSecret) return null;
  if (!clientId || !clientSecret) {
    throw new Error("BUGSPRAY_SLACK_CLIENT_ID and BUGSPRAY_SLACK_CLIENT_SECRET must both be configured.");
  }
  return {
    clientId,
    clientSecret,
    apiUrl: (values.apiUrl?.trim() || DEFAULT_SLACK_API_URL).replace(/\/$/, "")
  };
}

export function slackAuthorizationUrl(config: SlackAppConfig, redirectUri: string, state: string, mentions = false) {
  return urlWithSearchParams(SLACK_AUTHORIZE_URL, {
    client_id: config.clientId,
    scope: SLACK_SCOPES + (mentions ? ",app_mentions:read,im:history" : ""),
    redirect_uri: redirectUri,
    state
  });
}

export async function exchangeSlackCode(config: SlackAppConfig, redirectUri: string, code: string) {
  const body = await slackFetch<{
    access_token?: string;
    team?: { id?: string; name?: string };
  }>(config.apiUrl, "/oauth.v2.access", {
    method: "POST",
    headers: {
      Authorization: `Basic ${btoa(`${config.clientId}:${config.clientSecret}`)}`,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({
      code,
      redirect_uri: redirectUri
    })
  });
  if (!body.access_token) throw new SlackApiError("Slack did not return an access token.");
  return {
    accessToken: body.access_token,
    teamId: body.team?.id || "",
    teamName: body.team?.name || body.team?.id || "Slack workspace"
  };
}

/** Lists the bot's joined channels without scanning unrelated workspace channels. */
export async function listSlackChannels(apiUrl: string, accessToken: string): Promise<SlackChannel[]> {
  const channels: SlackChannel[] = [];
  let cursor = "";
  const seenCursors = new Set<string>();
  do {
    const query = new URLSearchParams({
      types: "public_channel,private_channel",
      exclude_archived: "true",
      limit: "200",
      ...(cursor ? { cursor } : {})
    });
    const body = await slackFetch<{
      channels?: Array<{ id?: string; name?: string; is_archived?: boolean }>;
      response_metadata?: { next_cursor?: string };
    }>(apiUrl, `/users.conversations?${query}`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    for (const channel of body.channels || []) {
      if (channel.id && channel.name && !channel.is_archived) {
        channels.push({ id: channel.id, name: channel.name });
      }
    }
    cursor = body.response_metadata?.next_cursor?.trim() || "";
    if (cursor && seenCursors.has(cursor)) throw new SlackApiError("Slack returned a repeated channel cursor.");
    if (cursor) seenCursors.add(cursor);
  } while (cursor);
  return channels.sort((left, right) => left.name.localeCompare(right.name));
}

export async function postFindingToSlack(
  apiUrl: string,
  accessToken: string,
  channelId: string,
  finding: Pick<Finding, "title" | "severity" | "url"> & Partial<Pick<Finding, "linearIssueUrl">>,
  bugsprayUrl: string,
  video?: {
    filename: string;
    sizeBytes: number;
    mimeType: string | null;
    reproSummary?: string | null;
    body: () => BodyInit | Promise<BodyInit>;
  },
  notificationKind: SlackFindingNotificationKind = "new",
  actions?: { blocks: unknown[]; remember: (messageTs: string) => Promise<void> }
) {
  const reproSummary = video?.reproSummary?.trim();
  const text = [
    notificationKind === "regression"
      ? ":repeat: *Bugspray regression detected*"
      : ":beetle: *New Bugspray finding*",
    `*${escapeSlack(finding.title)}*`,
    `Severity: *${findingSeverityScoreLabel(finding.severity)}/10*`,
    `<${bugsprayUrl}|Open finding>`,
    finding.linearIssueUrl ? `<${finding.linearIssueUrl}|Open Linear issue>` : null,
    finding.url ? `Reported at: ${escapeSlack(finding.url)}` : null,
    reproSummary ? `Repro summary: ${escapeSlack(reproSummary)}` : null
  ].filter(Boolean).join("\n");
  const postText = () => slackCall<{ ts?: string }>(apiUrl, accessToken, "chat.postMessage", {
    channel: channelId, text, ...(actions ? { blocks: actions.blocks } : {}), unfurl_links: false, unfurl_media: false
  });
  // Keep the recorded message identity when attaching the video to the interactive card.
  const parent = actions ? await postText() : null;
  if (actions) {
    if (!parent?.ts) throw new SlackApiError("Slack did not return the finding message identity.");
    await actions.remember(parent.ts);
  }
  if (!video) {
    if (!actions) await postText();
    return;
  }

  let upload: { upload_url?: string; file_id?: string };
  try {
    upload = await slackFetch(apiUrl, "/files.getUploadURLExternal", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({
        filename: video.filename,
        length: String(video.sizeBytes)
      })
    });
    if (!upload.upload_url || !upload.file_id) throw new SlackApiError("Slack did not return a file upload URL.");
    const uploadResponse = await fetch(upload.upload_url, {
      method: "POST",
      headers: { "Content-Type": video.mimeType || "application/octet-stream" },
      body: await video.body(),
      signal: AbortSignal.timeout(5 * 60_000),
      duplex: "half"
    } as RequestInit);
    if (!uploadResponse.ok) {
      throw new SlackApiError(`Slack rejected the file upload with HTTP ${uploadResponse.status}.`);
    }
  } catch (error) {
    console.warn("Could not attach the finding video in Slack; posting the text notification instead.",
      error instanceof Error ? error.message : error);
    if (!actions) await postText();
    return;
  }
  await slackCall(apiUrl, accessToken, "files.completeUploadExternal", {
    files: [{ id: upload.file_id }],
    ...(!parent ? { channel_id: channelId, initial_comment: text } : {})
  });
  if (parent?.ts) {
    await slackCall(apiUrl, accessToken, "chat.update", {
      channel: channelId, ts: parent.ts, file_ids: [upload.file_id]
    });
  }
}

async function slackFetch<T = Record<string, unknown>>(apiUrl: string, pathname: string, init: RequestInit) {
  const response = await fetch(`${apiUrl.replace(/\/$/, "")}${pathname}`, {
    ...init,
    signal: init.signal || AbortSignal.timeout(10_000)
  });
  const body = await response.json().catch(() => null) as (T & { ok?: boolean; error?: string }) | null;
  if (!response.ok || body?.ok === false) {
    throw new SlackApiError(`Slack rejected the request${body?.error ? `: ${body.error}` : ` with HTTP ${response.status}`}.`,
      response.status === 429 || (response.status < 500 && body?.ok === false && !["fatal_error", "internal_error"].includes(body.error || "")));
  }
  if (!body) throw new SlackApiError("Slack returned an invalid response.");
  return body;
}

export function escapeSlack(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** Calls a fixed Slack Web API method without following caller-supplied response URLs. */
export async function slackCall<T = Record<string, unknown>>(apiUrl: string, accessToken: string, method: string, body: Record<string, unknown> | URLSearchParams, options: { signal?: AbortSignal } = {}) {
  const formEncoded = body instanceof URLSearchParams;
  return slackFetch<T>(apiUrl, `/${method}`, { method: "POST", redirect: "manual",
    // Modal triggers and interaction acknowledgements expire after three seconds.
    signal: options.signal || AbortSignal.timeout(method === "views.open" ? 1500 : 10_000),
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": formEncoded ? "application/x-www-form-urlencoded" : "application/json" },
    body: formEncoded ? body : JSON.stringify(body) });
}

export class SlackApiError extends Error {
  status = 502;
  /** A definitive rejection is safe to retry; transport failures can follow an accepted post. */
  constructor(message: string, readonly definitelyRejected = false) { super(message); }
}
