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

Linear requests issue creation/write access. Slack needs `chat:write`, `channels:read` and `groups:read`. Basic GitHub issue linking uses Issues read/write; linked PR status needs Pull requests read. The optional PR gate additionally needs Checks read/write, Pull requests read/write and Contents read. Grant only the capabilities your installation uses. Reconnection may be needed when permissions change.

`LINEAR_API_URL`, `LINEAR_OAUTH_URL`, `SLACK_API_URL` and `GITHUB_API_URL` are endpoint overrides for controlled development/provider tests; use the built-in provider defaults for ordinary use. Never direct real tokens at an untrusted override.

Suite discovery can use `BUGSPRAY_TENANT_ID` (local default `local`), `BUGSPRAY_SUITE_PRODUCT_ID` and `BUGSPRAY_SUITE_MANIFEST_PATH` as deployment defaults until an administrator saves discovery settings. `BUGSPRAY_SUITE_PLANNING_POLICY` controls experimental planning policy; it does not authorize execution. See [registry](suite-registry.md) and [planning](suite-planning.md) for contracts.

## Local client configuration

`BUGSPRAY_URL` selects the stdio MCP bridge's Bugspray origin (default `http://127.0.0.1:3737`); `QA_SUITE_URL` selects the helper CLI's full submission endpoint (default `http://localhost:3737/api/findings`). A protected REST/bridge connection also needs its securely injected `QA_SUITE_TOKEN`. These variables configure the client process, not the server's bind address. See [API and MCP examples](api.md).

## Operator-only configuration

Hosted deployments also require explicit tenant bindings, Access issuer/audience and owner identity, encryption keys, broker signing/trust configuration and runner credentials. Keep these in reviewed private manifests and managed secret storage; do not copy a tenant's values from tracked examples. `BUGSPRAY_OPERATIONS_DIR` is required by normal tenant/broker commands and selects an existing absolute private directory outside the repository with `tenants/<id>.json` and `broker/manifest.json`. An explicitly selected store must not fall back to repository manifests. See [deployment](deployment.md) for the workflow.

`BUGSPRAY_TENANT_SECRETS_DIR` selects the absolute private recovery-bundle directory. `CLOUDFLARE_API_TOKEN` is an operator credential, and `BUGSPRAY_BACKUP_KEY` protects deployment backups. None is needed for local use. Keep backups, signing keys and recovery bundles outside the source tree and out of logs.
