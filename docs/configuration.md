# Configuration

Local startup reads environment variables from its process. It does **not** load a `.env` file automatically. Export variables in your shell or use your secret manager's process injection. Docker Compose reads a selected environment file for interpolation. Never commit a populated environment file, browser profile or key.

## Local server

| Variable | Default / use |
| --- | --- |
| `PORT` | `3737`; integer 1–65535; choose a free port per instance |
| `HOST` | `127.0.0.1` in development; `0.0.0.0` in production; remote binding requires configured authentication |
| `QA_SUITE_DATA_DIR` | Checkout's `data/`; SQLite, artifacts, temp files and authentication profiles; use a distinct absolute directory per instance |
| `QA_SUITE_PUBLIC_URL` | Unset locally; explicit origin with no path/query/credentials; required HTTPS origin in production |
| `NODE_ENV` | Production mode requires the public URL and access-control credentials; build assets with `pnpm build` first |
| `BUGSPRAY_ADMIN_PASSWORD` | Unset for ordinary loopback use; at least 12 characters when access control is enabled |
| `QA_SUITE_TOKEN` | Unset for ordinary loopback use; at least 32 characters when access control is enabled; bootstrap/internal REST and stdio bridge token, not an interactive OAuth token |
| `BUGSPRAY_ENABLE_REPRO_EXECUTION` | Disabled by default; `0` keeps evaluation safe from submitted-code execution and `1` enables trusted code execution; see [trust model](trust-model.md) |
| `BUGSPRAY_ENABLE_LOCAL_AUTH_BROWSER` | Enabled in development, disabled in production; `0`/`1`; visible local authentication needs Chromium |
| `BUGSPRAY_ENABLE_HOSTED_MCP_SETUP` | `0`; development-only `1` exposes hosted setup UI for a local preview, without provisioning hosted services |
| `BUGSPRAY_UI_PREVIEW` | Unset; development-only `1` displays read-only integration/admin fixtures and blocks provider actions/repros; not a production mode |
| `QA_SUITE_API_ONLY` | Unset; `1` skips serving the frontend, useful for isolated API checks |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` | Optional explicit Chromium path; otherwise use the installed browser |
| `QA_REPRO_USE_NATIVE_VIDEO` | Optional `1` forces native recording; requires the platform recording tools |

Use `0`/`1` for boolean runtime flags. A local public URL must agree with the browser origin you actually use. Do not bypass request-origin/Host checks to make a reverse proxy work; configure the proxy and public URL deliberately. Password-free loopback mode grants local processes access and is not multi-user isolation.

## Optional provider credentials

Leave these unset for a local inbox. Configuring credentials alone does not choose a provider workspace/team/channel/repository; complete the connection and selection in Settings. Provider callbacks must use the configured public origin. Do not reuse production app credentials in an external evaluation.

| Integration | Direct local/server configuration | Hosted broker configuration |
| --- | --- | --- |
| Linear | `BUGSPRAY_LINEAR_CLIENT_ID`, `BUGSPRAY_LINEAR_CLIENT_SECRET`; callback `/api/integrations/linear/callback` | Platform broker owns app credentials; callback `/oauth/linear/callback`; tenant connects its own workspace |
| Slack | `BUGSPRAY_SLACK_CLIENT_ID`, `BUGSPRAY_SLACK_CLIENT_SECRET`; callback `/api/integrations/slack/callback` | Platform broker owns app credentials; callback `/oauth/slack/callback`; tenant selects a channel and invites the bot |
| GitHub App | `BUGSPRAY_GITHUB_APP_ID`, `BUGSPRAY_GITHUB_APP_SLUG`, `BUGSPRAY_GITHUB_APP_PRIVATE_KEY`; setup callback `/api/integrations/github/callback` | Broker owns app credentials; setup callback `/oauth/github/callback`; tenant selects an installation/repository |
| GitHub webhook / PR gate | Optional `BUGSPRAY_GITHUB_WEBHOOK_SECRET`; signed deliveries to `/api/integrations/github/webhook`; app permissions and preview URL required | Same tenant webhook boundary; brokered repository access does not activate suite dispatch |

Linear requests issue creation/write access. Slack needs `chat:write`, `files:write`, `channels:read`, `groups:read`, `users:read`, and `users:read.email`. Reconnect existing installations to grant the user permissions required by finding actions. Basic GitHub issue linking uses Issues read/write; linked PR status needs Pull requests read. The optional PR gate additionally needs Checks read/write, Pull requests read/write and Contents read. Grant only the capabilities your installation uses.

### Slack finding actions and cloud fixes

Enable Interactivity in the Slack app and set its Request URL to `https://<broker-host>/api/integrations/slack/actions` for hosted tenants, or `https://<server-host>/api/integrations/slack/actions` for a direct deployment. Store the app's `BUGSPRAY_SLACK_SIGNING_SECRET` in that broker/server's secret configuration. The hosted broker authenticates Slack and routes by its saved workspace-to-tenant mapping; the receiving tenant verifies the broker's signed assertion. No additional public tenant Access bypass is needed: the broker uses its existing Access service token.

New finding cards have `Fix`, `False positive`, and `Assign to me` actions. The clicking person's Slack email must match an existing Bug Spray owner, admin, or reviewer membership. Membership is checked again when queued work executes; a Slack installation alone does not grant product access. A mismatch is reported privately and requires the owner to correct membership or the person's account email. False positives require a reason. Existing historical Slack posts are not rewritten to add buttons.

Owners and admins choose the workspace-wide action in **Settings → Slack Fix button**. Reviewers can use the configured action but cannot change it or its connections. Existing interactive cards read the current saved choice when their queued click is processed. Until the first save, Cursor uses these deployment defaults:

| Setting | Value |
| --- | --- |
| `BUGSPRAY_FIX_AGENT` | `cursor` |
| `BUGSPRAY_FIX_REPOSITORY` | Full HTTPS repository URL connected to that tenant's Cursor account |
| `BUGSPRAY_FIX_BASE_BRANCH` | Base branch; defaults to `main` |
| `BUGSPRAY_CURSOR_API_KEY` | Secret API key for that tenant's Cursor account |

For managed tenants, set the non-secret manifest field `fixAgent` to `{ "provider": "cursor", "repository": "https://github.com/example/product", "baseBranch": "main" }`. The tenant configuration generator emits the three non-secret runtime settings. Provision `BUGSPRAY_CURSOR_API_KEY` separately as a tenant Worker secret; never place it in the manifest, repository, or broker. Alternatively, an admin can connect Cursor in Settings. Model and parameter choices come from that account's [Cursor model catalog](https://cursor.com/docs/cloud-agent/api/endpoints). Saved settings override deployment defaults; existing runs retain their launch connection, repository and branch.

The action can also fire a [Claude Code routine API trigger](https://platform.claude.com/docs/en/api/claude-code/routines-fire). Save its official `api.anthropic.com` fire URL and per-routine token. Repository, environment and model belong to the Claude routine; runs use its owner's subscription. The experimental trigger returns a session link and provides no session-status permission or idempotency key. Bugspray labels it `Session created`, does not poll it, and blocks another cloud launch for that finding until it is closed. An uncertain response stays locked for operator investigation.

`Open in Codex`, `Open in Cursor`, `Open in Claude Code`, and `Copy prompt` send the clicking person a private link to the existing finding handoff. The page requires normal Bugspray access; opening a local app or copying the prompt requires a user click there. Additional workspace instructions apply to all actions. Codex Cloud is not offered without an authenticated runner integration.

Provider credentials entered in Settings are write-only and encrypted in the tenant store with `BUGSPRAY_DATA_KEY`. Local servers keep their encryption key in `data/slack-fix-key` (owner-only); retain this file with SQLite backups. Apply migration `0054_slack_fix_settings.sql` before deploying hosted code. Settings saves use a version check so concurrent edits cannot silently overwrite each other.

The [Cursor v1 agent API](https://cursor.com/docs/cloud-agent/api/endpoints) starts a new branch, opens a PR, and skips automatic reviewer requests. Ownership stays with the assigned human. Queued actions and active runs are durable; concurrent clicks reuse the existing run. If a launch response is lost, the run stays `unknown` and blocks another launch until an operator has checked Cursor and reconciled the saved run. Do not clear an unknown run merely to retry: a paid agent may already be running.

Cursor run/PR updates appear in the finding thread; the card follows current finding status and ownership. Local reconciliation runs every 30 seconds; hosted reconciliation uses the tenant's existing five-minute maintenance schedule. A completed agent run or an open PR does not mark a finding fixed; use the existing fix-verification flow. Apply migration `0051_slack_finding_actions.sql` before deploying the tenant code, then deploy the broker and refresh the Slack installation's scopes. Keep live Slack/Cursor verification separate from tests using simulated providers.

`LINEAR_API_URL`, `LINEAR_OAUTH_URL`, `SLACK_API_URL`, `CURSOR_API_URL` and `GITHUB_API_URL` are endpoint overrides for controlled development/provider tests; use the built-in provider defaults for ordinary use. Never direct real tokens at an untrusted override.

Suite discovery can use `BUGSPRAY_TENANT_ID` (local default `local`), `BUGSPRAY_SUITE_PRODUCT_ID` and `BUGSPRAY_SUITE_MANIFEST_PATH` as deployment defaults until an administrator saves discovery settings. `BUGSPRAY_SUITE_PLANNING_POLICY` controls experimental planning policy; it does not authorize execution. See [registry](suite-registry.md) and [planning](suite-planning.md) for contracts.

## Local client configuration

`BUGSPRAY_URL` selects the stdio MCP bridge's Bugspray origin (default `http://127.0.0.1:3737`); `QA_SUITE_URL` selects the helper CLI's full submission endpoint (default `http://localhost:3737/api/findings`). A protected REST/bridge connection also needs its securely injected `QA_SUITE_TOKEN`. These variables configure the client process, not the server's bind address. See [API and MCP examples](api.md).

## Operator-only configuration

Hosted deployments also require explicit tenant bindings, Access issuer/audience and owner identity, encryption keys, broker signing/trust configuration and runner credentials. Keep these in reviewed private manifests and managed secret storage; do not copy a tenant's values from tracked examples. `BUGSPRAY_OPERATIONS_DIR` is required by normal tenant/broker commands and selects an existing absolute private directory outside the repository with `tenants/<id>.json` and `broker/manifest.json`. An explicitly selected store must not fall back to repository manifests. See [deployment](deployment.md) for the workflow.

`pnpm broker:secrets` writes the broker's signing key and prompts for each broker provider/Access secret. When an external secret manager is the single writer for some of those Worker secrets, pass them as externally managed so the command never prompts for or writes them: `pnpm broker:secrets -- --externally-managed BUGSPRAY_SLACK_CLIENT_ID,BUGSPRAY_SLACK_CLIENT_SECRET`. The list accepts only names the command writes; an unknown, empty or repeated name fails before anything is written. Without the option every name is written as before. The command never deletes a Worker secret, so dropping the option later returns those names to manual setup.

`BUGSPRAY_TENANT_SECRETS_DIR` selects the absolute private recovery-bundle directory. `CLOUDFLARE_API_TOKEN` is an operator credential, and `BUGSPRAY_BACKUP_KEY` protects deployment backups. None is needed for local use. Keep backups, signing keys and recovery bundles outside the source tree and out of logs.
