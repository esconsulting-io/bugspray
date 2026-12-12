# Message Bugspray in Slack

`@Bugspray` can answer finding questions, retest a canonical repro, and ask an AgentFlow agent to discover a new application bug. Mention it in the tenant's configured findings channel or send the same app a direct message without a mention. Reply in the existing thread for follow-ups. Group DMs and reading unrelated channel history are outside this integration.

## Delivery and authorization

Slack sends `app_mention` and `message.im` events to the existing integration broker. The broker verifies the exact signed bytes and its workspace-to-tenant registry, then sends a short-lived signed assertion to that tenant. The tenant permits its configured findings channel and one-to-one DMs, and checks the sender's current Slack email against its owner/admin/reviewer membership before relaying the original signed event to AgentFlow. Unmapped, deleted, bot, and read-only accounts cannot start an agent turn. Membership refusals are ephemeral in the findings channel and ordinary private replies inside the sender's DM.

Slack's [signature contract](https://docs.slack.dev/authentication/verifying-requests-from-slack/) requires the original request bytes. Its [`app_mention` contract](https://docs.slack.dev/reference/events/app_mention/) requires an installed bot and `app_mentions:read`; the relay preserves those signed bytes through both hops.

The [DM event contract — https://docs.slack.dev/reference/events/message.im/](https://docs.slack.dev/reference/events/message.im/) uses a `message` event with `channel_type: im` and requires `im:history`. The relay also requires a DM channel ID, ignores bot and message-edit events, and does not subscribe to other message history.

AgentFlow owns durable agent queuing, event-ID deduplication, thread-bound conversations, model execution, and conversational replies. Bugspray owns canonical retest execution and completion delivery: it records the verified mention, queues one retest per request, and posts the exact run's terminal outcome in the original thread without requiring the model to keep polling. Automatic platform retries remain linked to that request. Existing `Fix`, `Assign to me`, and `False positive` actions retain their current handler. AgentFlow's `slack_regenerate` button is relayed through the same membership checks.

No tenant enables mentions by receiving this code update. Configuration and new access require the workspace owner's approval. Keep every tenant's AgentFlow data and MCP credentials isolated; do not connect multiple customer tenants to a shared human account.

The persisted retest request is the delivery outbox. Runner completion wakes the existing Slack queue; scheduled reconciliation recovers missed queue sends and process restarts (30 seconds on Node, the tenant's existing cron schedule on Workers). Pending runs do not produce a terminal reply. A definitive Slack rejection is retried. A lost acknowledgement or an interrupted send is recorded as `unknown` and is not automatically resent, because Slack may already have accepted it. Operators must inspect the original thread before resetting an `unknown` request; `error` and `notification_ts` in `slack_retest_requests` retain the delivery evidence. Revoked membership or a disconnected channel stops delivery.

## Configure the agent runtime

Use an AgentFlow deployment supporting tenant bot callbacks, native durable Slack jobs, workspace identity, and the Bugspray MCP protocol. For each enabled Bugspray tenant:

1. Use a dedicated matching AgentFlow tenant. Create a QA agent using [the Bugspray Slack prompt](agents/bugspray-slack.md), a configured vision-capable model, and a media-inspection tool that can review that tenant's signed finding-video URLs. Verify these capabilities rather than assuming a text-only agent can complete a hunt.
2. Connect only that tenant's Bugspray MCP endpoint using an independently revocable credential restricted to its MCP operations. Configure the connection as usable by background work. The agent needs the reporting guide, finding search/read, `retest_slack_finding`, validation-wait, auth-profile/discovery/browser (including `wait_for_discovery_session`), script-preflight, submission/retry, and video-review operations. Remove `run_finding_repro` from this Slack agent's assignments so it cannot bypass durable completion tracking. The runtime must render the current Slack `team_id`, `channel_id` and `message_ts` as per-turn `slack_context`; older runtimes that discard this namespace must be upgraded before activation. Keep integration administration and fix-launch tools unavailable. Do not borrow an operator's personal login or attach another tenant's connection.

   Configure tool approvals explicitly: unattended Slack turns cannot finish while a tool waits for web-UI approval. Preauthorize only workspace-approved reporting and retest operations on this agent; keep integration administration and fix-launch tools unassigned.

   Check the host's per-tool execution deadline before choosing wait budgets. AgentFlow defaults to 30 seconds, while Bugspray's `wait_for_discovery_session` and `wait_for_findings` default to 45 seconds. For that runtime, configure the agent instructions to pass `timeoutSeconds:20` to both tools and repeat a `timedOut` wait on the same IDs within the actual task deadline. Keep longer waits available to clients with longer execution deadlines. Verify a real startup that exceeds one wait budget returns `timedOut`, then becomes ready without an outer tool timeout or premature cancellation.
3. Register an AgentFlow Slack bot with this QA agent's `agent_id`, an empty `commands` list, and the installed bot scopes including `app_mentions:read` and `im:history`. Use `POST /api/v1/admin/slack/bots`; retain its returned `bot_id`. For an existing bot, update its scope metadata rather than creating a replacement.
4. Through the tenant-admin API, save this existing Slack app's credentials with `PUT /api/v1/admin/slack/settings?bot_id=<bot-id>`. Keep Socket Mode disabled: do not set an app token. Save the existing installation with `PUT /api/v1/admin/slack/installations/<workspace-id>?bot_id=<bot-id>`, including its current bot token, app ID, bot-user ID, and granted scopes. Never copy these secrets into source, logs, tickets, or chat. Do not use provisioning to replace the existing Slack app or change its interactivity URL.
5. Configure the bot's AgentFlow workspace identity/access policy inside this isolated runtime tenant. This does not replace Bugspray's membership gate. Preserve other bots and their access policies.
6. Read `GET /api/v1/admin/slack/health?bot_id=<bot-id>` and confirm the runtime worker consumes Slack jobs. Perform an installed-bot test before calling this ready.

The tenant callback URL returned by AgentFlow has this form:

```text
https://<agentflow-host>/api/v1/slack/tenants/<agentflow-tenant>/events?bot_id=<bot-id>
```

Store it as the optional `slackAgentEventsUrl` in the private Bugspray tenant manifest. The tenant renderer emits `BUGSPRAY_SLACK_AGENT_EVENTS_URL`. Direct Node deployments use that environment variable. Only credential-free HTTPS tenant callbacks with exactly one bot ID are accepted. The interactivity callback is derived from the same tenant/bot binding.

## Enable the existing Slack app

After the access grant is approved:

1. Subscribe the app to `app_mention` and `message.im`, and add `app_mentions:read` and `im:history` to its bot scopes. Keep the existing notification/action scopes. Under **App Home**, enable **Messages Tab** and **Allow users to send Slash commands and messages from the messages tab**. Reconnect Slack through Bugspray Settings for this enabled tenant, and synchronize AgentFlow's stored installation with that current bot token after any reconnect. Only agent-enabled Bugspray installations request the added scopes.
2. Set **Event Subscriptions → Request URL** as follows:
   - Shared distributed app: `https://<broker-host>/api/integrations/slack/events`. One registration has one event URL for all installed workspaces; the signed workspace identity selects the tenant.
   - Tenant-owned app, such as DataRobot: `https://<broker-host>/api/integrations/slack/events/<bugspray-tenant-id>`.
   - Direct Node deployment: `https://<server-host>/api/integrations/slack/events`.
3. Keep **Interactivity → Request URL** at the existing `/api/integrations/slack/actions` endpoint. Do not point Slack directly at AgentFlow: that would omit the Bugspray membership gate.
4. Invite the bot to the configured findings channel. Verify an authorized question and a normal DM without a mention, then a follow-up in the same thread. Verify a DM retest's terminal result returns to its exact DM/thread. Verify an unauthorized sender gets a private membership notice and causes no AgentFlow call. Check an existing channel mention, finding button and another tenant's existing notifications. Application hunts retain their publication and retained-video requirements.

Slack signatures and both forwarding hops have bounded request sizes and short acknowledgement deadlines. AgentFlow must accept the event quickly and queue the work. A failed acknowledgement is returned as an error so Slack can retry the same event; AgentFlow must retain its native delivery-ID deduplication. This integration does not blindly retry a new chat request or launch a second hunt.

## Rollout and verification limits

Deploy the tenant code before enabling its callback in the broker and changing the Slack app. Preserve canary checks, every tenant release hold, and existing Access protections; no new tenant Access bypass is needed. The broker uses its existing service identity. Older revisions do not understand `slackAgentEventsUrl`; remove that optional configuration through the reviewed operator path before rolling back to them.

Removing `slackAgentEventsUrl` prevents new relayed turns. Disabled tenants and out-of-scope channels acknowledge deliveries without agent work, preserving the shared Slack subscription's health. Signed URL-verification challenges are answered locally. Disable the AgentFlow bot separately if already accepted work must stop. Changes to model/provider settings and background MCP access are separate operator actions; code deployment does not grant them.

`pnpm test:slack-agent`, the broker self-check, and tenant-rendering checks cover local/hosted authorization and transport contracts using isolated SQLite and simulated providers. They do not establish that a live Slack installation, AgentFlow identity, model, MCP connection, application profile, or media tool is ready. Record the installed-bot checks separately, including those missing capabilities.
