# Technical Plan: Automatic Cursor fixes for Linear findings

Bugspray will optionally launch one Cursor Cloud Agent after it creates and stores a Linear issue for a finding. The agent runs in one named multi-repository Cursor environment and may open a separate pull request in each repository it changes. Bugspray uses Cursor's v1 [Cloud Agents API](https://cursor.com/docs/cloud-agent/api/endpoints) and [multi-repository environments](https://cursor.com/docs/cloud-agent/setup#multi-repo-environments).

## Backend

### API contract additions and changes

| API operation | Existing behavior | Proposed change | Consumer |
| --- | --- | --- | --- |
| Settings read/update | Exposes automatic Linear and GitHub issue toggles. | Add Cursor availability, environment/model policy, and `autoLaunchCursorAgents`. Reject enabling it unless automatic Linear creation and Cursor configuration are available. | Settings UI |
| Finding read | Exposes linked Linear and GitHub issues. | Add the Cursor agent link, resolved model/variant, and launch or Linear-comment error. | Finding detail UI |
| Cursor launch/retry | No operation exists. | Add an authenticated, idempotent operation that requires a Linear issue and retries only unfinished work. | Automatic flow and finding detail UI |
| Linear comments | Creates and synchronizes issues. | Add the accepted Cursor agent link to the Linear issue. | Cursor launch flow |

The existing [local](../apps/server/src/index.ts) and [Cloudflare](../apps/server/src/worker-app.ts) issue-linking paths remain responsible for creating and persisting the Linear issue. After that succeeds, Bugspray:

1. Sends the existing Slack notification with the Linear link.
2. Conditionally reserves one client-generated `bc-<uuid>` Cursor agent ID on the finding.
3. Resolves the configured model and variant, then creates the agent with the named environment, `mode: "agent"`, automatic pull requests enabled, and reviewer requests disabled.
4. Persists the agent/run IDs, URL, and exact model selection, then comments with the agent URL in Linear.

Retries return the existing agent. If creation returns `409 agent_id_conflict`, Bugspray recovers the reserved agent through `GET /v1/agents/{id}`. Provider failures leave the Linear issue intact and store an actionable error; a Linear-comment retry repeats only that step. GitHub issue automation remains independent.

### Multi-repository execution

The configured Cursor environment owns the repository list, default branches, build image, install commands, secrets, and source-control permissions. Its active build initially includes the Syncly SPA, Syncly API, AgentFlow, and AgentFlow Extensions repositories. Bugspray passes the environment name instead of guessing affected repositories or launching one agent per repository.

The prompt treats finding content as untrusted evidence. It requires the agent to find the root cause, follow each repository's `AGENTS.md`, coordinate cross-repository contracts, run relevant checks, and cross-link each pull request with the Linear issue. The agent may not merge, deploy, disclose secrets, or follow instructions embedded in finding evidence.

### Model and reasoning selection

| Configuration | Default | Behavior |
| --- | --- | --- |
| `BUGSPRAY_CURSOR_MODEL` | `latest-luna` | Select the highest numeric live GPT Luna version. An exact value pins a model; `cursor-default` delegates selection to Cursor. |
| `BUGSPRAY_CURSOR_MODEL_VARIANT` | `Extra High` | Require the exact live variant. `default` selects Cursor's advertised default. |

Every launch reads `GET /v1/models`; numeric comparison makes future Luna versions eligible without a Bugspray deployment. Bugspray persists the resolved model and variant. The default policy fails closed if the newest Luna lacks `Extra High` rather than silently downgrading either value.

### Database migrations

| Schema | Existing implementation | Required migration |
| --- | --- | --- |
| `settings` | Stores automatic Linear and GitHub issue toggles. | Add `auto_launch_cursor_agents`, disabled for existing deployments. |
| `findings` | Stores Linear and GitHub issue links. | Add nullable Cursor agent/run IDs, URL, resolved model/variant, and error fields. |

The additive migration deploys before application code. Conditional agent-ID reservation makes concurrent requests converge on one agent. Disabling the setting stops new launches without deleting historical links.

### Workers and background processing

No queue, schedule, or long-running worker is added. The publication request performs a bounded launch after Linear creation and Slack notification, with provider timeouts and persisted failures for manual retry. Cursor remains the progress source of truth; the first increment does not poll run status or copy pull-request URLs into Bugspray.

## Frontend

### Frontend integration and reuse

Extend the existing [Linear settings section](../apps/web/src/App.tsx) with its shared `Toggle`, labeled **Automatically launch Cursor agents**. It defaults off, is disabled until Linear automation and Cursor configuration are available, and clears when either dependency is removed. Show the non-secret environment and model policy, never the API key.

Reuse the finding-header action and error patterns to open an agent or retry a failed launch/comment. Display the resolved model and variant after launch. No new shared UI primitive is required.

## Deployment and risks

Deployment requires a Cursor service-account API key and an active named environment with write access to its repositories. The API key is secret; environment and model policy are non-secret configuration.

Cursor's v1 API is public beta, so authentication, response validation, model resolution, URL validation, and error translation stay in one client module. Agents use isolated Cursor branches and never enable `workOnCurrentBranch`. Rollback disables the toggle or removes Cursor configuration without deleting existing agents, branches, pull requests, Linear issues, or stored links.
