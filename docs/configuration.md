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

Linear requests issue creation/write access. Slack needs `chat:write`, `files:write`, `channels:read`, `groups:read`, `users:read`, and `users:read.email`. Reconnect existing installations to grant the user permissions required by finding actions. Basic GitHub issue linking uses Issues read/write; linked PR status needs Pull requests read. The optional PR gate additionally needs Checks read/write, Pull requests read/write and Contents read. Personal finding merges need Contents write in the GitHub App user authorization and the connected person’s repository permissions. Updating a linked PR branch also needs Pull requests write; fork branches must be updated on GitHub. Readiness uses GitHub’s aggregate merge and review decisions. Manual merges confirm the current GitHub head; they do not require the finding’s linked verification commit to match. Automatic merges keep their existing verification and protection policy. Grant only the capabilities your installation uses.

### Reconnect an existing GitHub installation

Disconnecting in Settings clears the workspace selection and automatic issue creation. The GitHub App stays installed. On hosted deployments a workspace administrator can select **Reconnect** beside a previously linked account in Settings, then select a repository. Re-enable automatic issue creation only if desired. To connect a different account, use the GitHub installer. Reconnection uses the installation and works without personal OAuth.

Deploy the integration broker before updating tenant Workers. Reconnection requires an existing broker mapping for the workspace and a matching active installation on GitHub.

### Tenant-owned internal Slack apps

A hosted tenant may use an app created in its own Slack workspace while keeping the shared integration broker. This changes the Slack app registration and credentials; Bugspray still runs on the operator's Cloudflare deployment. The workspace administrator must approve that external service and the requested scopes.

1. Create a separate app named `Bugspray` in the customer's workspace using [Slack's app dashboard](https://api.slack.com/apps). Keep public distribution disabled. The customer should retain an app collaborator who can manage the registration.
2. Add the six bot scopes listed above, with no user-token scopes or event subscriptions. Set the OAuth redirect URL to `https://<broker-host>/oauth/slack/callback` and enable Interactivity with Request URL `https://<broker-host>/api/integrations/slack/actions`.
3. Have the workspace administrator review and approve installation. Creating the registration does not grant the bot workspace access.
4. After deploying broker support, securely configure one broker Worker secret named `BUGSPRAY_SLACK_APP_<TENANT>`; uppercase the tenant slug and replace hyphens with underscores. For tenant `example-corp`, use `BUGSPRAY_SLACK_APP_EXAMPLE_CORP`. Its JSON value contains that app's credentials:

   ```json
   { "clientId": "<client ID>", "clientSecret": "<client secret>", "signingSecret": "<signing secret>" }
   ```

   Use the operator's secret manager or Wrangler's secure `secret put` prompt with the exact broker configuration. Never put these values in Git, command arguments, shared app secrets, or the tenant's public manifest. Each tenant has an independent secret entry, so configuring one app does not overwrite another tenant's credentials.
5. Immediately reconnect Slack from that tenant's Settings, choose the approved channel and invite its bot. Verify a fresh finding, video upload and authorized button action. Check that a tenant using the shared app still works.

Coordinate step 4 with reconnection: the broker immediately selects the tenant-owned app for OAuth and signature checks, while the saved bot token changes only on successful reconnection. Earlier messages from the shared app will no longer authenticate actions for that tenant. Tenants without their own secret continue using the shared app; a malformed tenant secret fails closed with `tenant_slack_app_config_invalid` and does not affect other tenants. This setup requires no new tenant schema or Access bypass.

### Slack mentions and QA agent

See [Slack agent setup](slack-agent.md) for the opt-in AgentFlow-backed mention integration. It reuses the existing Slack app, tenant membership, and reporting gates. The optional private tenant-manifest field is `slackAgentEventsUrl`; direct deployments use `BUGSPRAY_SLACK_AGENT_EVENTS_URL`. Enabling it adds `app_mentions:read` on Slack reconnect; existing tenants remain disabled until configured and authorized.

### Slack finding actions and cloud fixes

Enable Interactivity in the Slack app and set its Request URL to `https://<broker-host>/api/integrations/slack/actions` for hosted tenants, or `https://<server-host>/api/integrations/slack/actions` for a direct deployment. Store the app's `BUGSPRAY_SLACK_SIGNING_SECRET` in that broker/server's secret configuration. The hosted broker authenticates Slack and routes by its saved workspace-to-tenant mapping; the receiving tenant verifies the broker's signed assertion. No additional public tenant Access bypass is needed: the broker uses its existing Access service token.

New finding cards have `Fix`, `False positive`, and `Assign to me` actions. The clicking person's Slack email must match an existing Bug Spray owner, admin, or reviewer membership. Membership is checked again when queued work executes; a Slack installation alone does not grant product access. A mismatch is reported privately and requires the owner to correct membership or the person's account email. False positives require a reason. Existing historical Slack posts are not rewritten to add buttons.

Configure the fix provider per tenant deployment. Cursor Cloud is the first supported provider:

| Setting | Value |
| --- | --- |
| `BUGSPRAY_FIX_AGENT` | `cursor` |
| `BUGSPRAY_FIX_REPOSITORY` | Full HTTPS repository URL connected to that tenant's Cursor account |
| `BUGSPRAY_FIX_BASE_BRANCH` | Base branch; defaults to `main` |
| `BUGSPRAY_CURSOR_API_KEY` | Secret API key for that tenant's Cursor account |

For managed tenants, set the non-secret manifest field `fixAgent` to `{ "provider": "cursor", "repository": "https://github.com/example/product", "baseBranch": "main" }`. The tenant configuration generator emits the three non-secret runtime settings. Provision `BUGSPRAY_CURSOR_API_KEY` separately as a tenant Worker secret; never place it in the manifest, repository, or broker. Omitting `fixAgent` leaves fixes unconfigured and the bot explains the missing setup when someone clicks `Fix`.

The [Cursor v1 agent API](https://cursor.com/docs/cloud-agent/api/endpoints) starts a new branch, opens a PR, and skips automatic reviewer requests. Ownership stays with the assigned human. Queued actions and active runs are durable; concurrent clicks reuse the existing run. If a launch response is lost, the run stays `unknown` and blocks another launch until an operator has checked Cursor and reconciled the saved run. Do not clear an unknown run merely to retry: a paid agent may already be running.

Cursor run/PR updates appear in the finding thread; the card follows current finding status and ownership. Local reconciliation runs every 30 seconds; hosted reconciliation uses the tenant's existing five-minute maintenance schedule. A completed agent run or an open PR does not mark a finding fixed; use the existing fix-verification flow. Apply migration `0051_slack_finding_actions.sql` before deploying the tenant code, then deploy the broker and refresh the Slack installation's scopes. Keep live Slack/Cursor verification separate from tests using simulated providers.

`LINEAR_API_URL`, `LINEAR_OAUTH_URL`, `SLACK_API_URL`, `CURSOR_API_URL` and `GITHUB_API_URL` are endpoint overrides for controlled development/provider tests; use the built-in provider defaults for ordinary use. Never direct real tokens at an untrusted override.

Suite discovery can use `BUGSPRAY_TENANT_ID` (local default `local`), `BUGSPRAY_SUITE_PRODUCT_ID` and `BUGSPRAY_SUITE_MANIFEST_PATH` as deployment defaults until an administrator saves discovery settings. `BUGSPRAY_SUITE_PLANNING_POLICY` controls experimental planning policy; it does not authorize execution. See [registry](suite-registry.md) and [planning](suite-planning.md) for contracts.

## Local client configuration

`BUGSPRAY_URL` selects the stdio MCP bridge's Bugspray origin (default `http://127.0.0.1:3737`); `QA_SUITE_URL` selects the helper CLI's full submission endpoint (default `http://localhost:3737/api/findings`). A protected REST/bridge connection also needs its securely injected `QA_SUITE_TOKEN`. These variables configure the client process, not the server's bind address. See [API and MCP examples](api.md).

## Operator-only configuration

### Draft recovery before discovery

The optional tenant manifest boolean `draftRecoveryBlocksDiscovery` defaults to `true` and renders
`BUGSPRAY_DRAFT_RECOVERY_BLOCKS_DISCOVERY` as `1` or `0`. Set it to `false` through the reviewed
canary-first release path to allow unrelated discovery while an inherited validation draft is blocked.
The live reporting guide exposes the policy and continues returning unresolved drafts. Retain blocked
draft IDs, blockers and next actions; repair matching drafts instead of submitting duplicates.
This setting never changes validation before publication, retained-video requirements or the finding bar.
Normal and fallback guides, MCP resources/prompts and tool descriptions follow the same policy.

### Credentials and private operations

Hosted deployments also require explicit tenant bindings, Access issuer/audience and owner identity, encryption keys, broker signing/trust configuration and runner credentials. Keep these in reviewed private manifests and managed secret storage; do not copy a tenant's values from tracked examples. `BUGSPRAY_OPERATIONS_DIR` is required by normal tenant/broker commands and selects an existing absolute private directory outside the repository with `tenants/<id>.json` and `broker/manifest.json`. An explicitly selected store must not fall back to repository manifests. See [deployment](deployment.md) for the workflow.

`pnpm broker:secrets` writes the broker's signing key and prompts for each broker provider/Access secret. When an external secret manager is the single writer for some of those Worker secrets, pass them as externally managed so the command never prompts for or writes them: `pnpm broker:secrets -- --externally-managed BUGSPRAY_SLACK_CLIENT_ID,BUGSPRAY_SLACK_CLIENT_SECRET`. The list accepts only names the command writes; an unknown, empty or repeated name fails before anything is written. Without the option every name is written as before. The command never deletes a Worker secret, so dropping the option later returns those names to manual setup.

`BUGSPRAY_TENANT_SECRETS_DIR` selects the absolute private recovery-bundle directory. `CLOUDFLARE_API_TOKEN` is an operator credential, and `BUGSPRAY_BACKUP_KEY` protects deployment backups. None is needed for local use. Keep backups, signing keys and recovery bundles outside the source tree and out of logs.


### GitHub permissions for linked pull requests

| Capability | Identity used on GitHub | Access required |
| --- | --- | --- |
| View PR status and checks | App installation | Read access to the linked repository, PR and checks. Available to read-only members. |
| Automated QA, check publication and merge risk | App installation | Repository access and Checks write for publishing. Workflow dispatch also needs Actions write. |
| Automatic merging | App installation | Separately enabled merge policy, Contents write and Pull requests write. |
| Comment, approve, request changes, close, reopen, mark draft or ready | Connected GitHub user | Bugspray reviewer, admin or owner, Pull requests write for the App and personal access to perform that action. |
| Manual merge | Connected GitHub user | Same Bugspray roles, Contents write for the App and personal merge permission under repository rules. |

Personal OAuth and automatic merging are independently optional. Manual actions never fall back to the installation. If a status change prompts you to connect, repeat the action after returning. Use GitHub to update a branch.

### Personal GitHub reviews and merges

To enable `Connect GitHub` for manual PR actions, configure the GitHub App's user-authorization client ID and client secret as `BUGSPRAY_GITHUB_USER_CLIENT_ID` and `BUGSPRAY_GITHUB_USER_CLIENT_SECRET`. On broker-backed deployments these values belong to the broker. Run `pnpm broker:secrets -- --personal-github-only` to configure just these two secrets. The default broker setup skips them. Standalone deployments configure them on the application.

- **Hosted broker** — Keep the GitHub App **Setup URL** at `https://integrations.bugspray.io/oauth/github/callback` and confirm that this exact URL is also listed under **Callback URL** for user authorization. Substitute the configured broker origin for other deployments. Preserve existing URLs during rollout. Deploy the broker first, then update tenant Workers. New hosted sign-ins share this URL across tenants.
- **Standalone** — Keep the application origin plus `/api/integrations/github/callback` as the Setup URL. Register that origin plus `/api/github-review/callback` for user authorization.

The broker verifies the signed flow type before handling an installation or personal login. For a personal login it redirects to the registered workspace with an encrypted, single-use handoff valid for at most two minutes. The workspace checks the original browser session and user before redeeming it. The tenant return path is internal to Bugspray and needs no separate GitHub registration for hosted sign-ins.

The App needs Pull requests write permission for reviews and Contents write permission for personal merges. Installation access is checked separately; a personal token never substitutes for the tenant's connected installation.

Set `BUGSPRAY_DATA_KEY` to a private base64url-encoded 32-byte key on the tenant application, including standalone Node deployments. The application encrypts personal credentials into host-only HttpOnly SameSite=Lax cookies bound to the Bugspray actor. HTTPS origins use Secure cookies. PKCE and a short-lived state cookie protect authorization callbacks. The browser connection expires after at most one hour and requires reconnecting; refresh tokens are not retained. Users can revoke the App authorization through GitHub. No user token is stored in shared integration settings or returned as frontend JSON.

`Review PR` opens a confirmation with the reviewer, PR and current commit. Choose `Comment` (the default), `Approve`, or `Request changes`. A comment is required for Comment and Request changes; approval comments are optional. Review comments are limited to 8,000 characters. Authors can comment on their own PR, but cannot approve it or request changes. GitHub remains authoritative about eligibility and required reviews; changed heads, closed PRs and drafts are refused. Submitting a review does not merge the PR or mark the finding fixed.

Both finding views refresh linked PR status every 30 seconds while the tab is visible and when you return to it. Review, status and merge actions trigger an immediate refresh, followed by checks every five seconds for up to one minute. Refresh pauses while a review or confirmation is open so it cannot replace the commit being confirmed or discard a draft. Failed reads back off up to five minutes and show `Retry`; merge and status actions remain disabled until a status read succeeds. Closed and merged PRs stop periodic polling, but returning to the tab rechecks them so reopened PRs are detected. GitHub remains authoritative when an action executes.

The confirmation identifies the GitHub login and current commit, offers only repository-enabled merge methods, and optionally exposes `Override branch requirements` when GitHub reports bypass permission. Overrides are never selected automatically. GitHub validates every merge using the personal token; Bugspray does not require administrator status, configured required checks, or a matching historical verification SHA. A push after confirmation is still rejected. GitHub’s asynchronous merge API supports merge queues; queued and pending results are shown separately from completed merges, and failed requests retain GitHub’s explanation.
