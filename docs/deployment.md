# Deploying bugspray to Cloudflare

bugspray is a private, single-team service. The web UI uses one administrator password and agents use one service token. It is not a multi-tenant SaaS boundary.

## Runtime architecture

The hosted application uses Cloudflare-native storage for all durable state:

- a Worker serves the React application, Express API, and Streamable HTTP MCP endpoint;
- D1 stores findings, settings, authentication-profile metadata, ingestion events, and repro job state;
- a private R2 bucket stores finding artifacts and encrypted authentication state;
- a Queue starts one disposable Container for each authentication validation or Playwright repro; and
- the Container exits after the job and never owns durable state.

Normal UI, API, and MCP traffic does not start a Container. Containers are retained only because Chromium and untrusted-in-process Playwright execution do not fit the Worker runtime. The Worker can otherwise run on the Cloudflare free tier, but running repro Containers requires the Workers Paid plan.

Local development remains intentionally separate: `pnpm dev` runs the Express/SQLite application and uses `data/`. A Cloudflare deployment starts with an empty D1 database and does not modify or import local beta data.

## Prerequisites

- Node.js 22.12+, pnpm, Docker, and Wrangler authentication for the correct Cloudflare account.
- `bugspray.io` active in that account's Cloudflare DNS.
- Workers Paid enabled if hosted Playwright repros or server-side authentication validation will be used.

Confirm the account before creating resources:

```bash
pnpm exec wrangler whoami
```

## Provision resources once

Create the D1 database and copy the returned database ID into `wrangler.jsonc`, replacing the all-zero placeholder:

```bash
pnpm exec wrangler d1 create bugspray
```

Create the private R2 bucket and Queue using the names already referenced by `wrangler.jsonc`:

```bash
pnpm exec wrangler r2 bucket create bugspray-artifacts
pnpm exec wrangler queues create bugspray-repro
```

Do not make the R2 bucket public. Artifacts are read through authenticated application routes.

Store three independent Worker secrets:

```bash
pnpm exec wrangler secret put BUGSPRAY_ADMIN_PASSWORD
pnpm exec wrangler secret put QA_SUITE_TOKEN
pnpm exec wrangler secret put BUGSPRAY_DATA_KEY
```

Requirements:

- `BUGSPRAY_ADMIN_PASSWORD`: at least 12 characters; humans use it on the web sign-in page.
- `QA_SUITE_TOKEN`: at least 32 random characters; MCP and API clients send it as a bearer token.
- `BUGSPRAY_DATA_KEY`: exactly 32 random bytes encoded as unpadded base64url. It encrypts integration tokens and authentication state.

Generate suitable token and data-key values without printing them into shell history:

```bash
openssl rand -hex 32
openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'
```

Keep `BUGSPRAY_DATA_KEY` in a password manager. Losing or changing it makes encrypted integration credentials and authentication state unreadable.

## GitHub App

To enable GitHub issue creation, register a GitHub App with:

- Homepage URL: `https://www.bugspray.io`
- Setup URL: `https://www.bugspray.io/api/integrations/github/callback`
- Repository permission: **Issues — Read and write**
- Webhooks: disabled

Generate a private key for the app. GitHub downloads a PKCS#1 key; convert it to the PKCS#8 format accepted by the Worker runtime:

```bash
openssl pkcs8 -topk8 -nocrypt -in downloaded-github-app.pem -out bugspray-github-app.pkcs8.pem
```

Store the app ID, URL slug, and converted private key as Worker secrets:

```bash
pnpm exec wrangler secret put BUGSPRAY_GITHUB_APP_ID
pnpm exec wrangler secret put BUGSPRAY_GITHUB_APP_SLUG
pnpm exec wrangler secret put BUGSPRAY_GITHUB_APP_PRIVATE_KEY < bugspray-github-app.pkcs8.pem
```

After deployment, sign in to Bugspray, open **Settings**, select **Connect GitHub**, install the app on the intended repositories, and select the issue target. Bugspray stores only the installation and repository IDs. Issue creation uses a short-lived installation token scoped to that repository.

## Slack App

Create a Slack app for the team workspace with:

- OAuth redirect URL: `https://www.bugspray.io/api/integrations/slack/callback`
- Bot token scopes: `chat:write`, `channels:read`, and `groups:read`
- Event subscriptions and webhooks: disabled
- Token rotation: disabled

Store its client ID and client secret as Worker secrets:

```bash
pnpm exec wrangler secret put BUGSPRAY_SLACK_CLIENT_ID
pnpm exec wrangler secret put BUGSPRAY_SLACK_CLIENT_SECRET
```

After deployment, sign in to Bugspray, open **Settings**, select **Connect Slack**, and choose a notification channel. Bugspray lists public and private channels where its bot is a member; invite the app to the intended channel first. The hosted access token is encrypted with `BUGSPRAY_DATA_KEY`, is never returned by the settings API, and is cleared when Slack is disconnected.

Apply the schema before the first deployment:

```bash
pnpm cloudflare:migrate
```

## Validate and deploy

Build the web application, type-check both runtimes, build the repro image, and produce a dry-run Worker bundle:

```bash
pnpm cloudflare:check
```

Deploy the Worker, assets, and Container image:

```bash
pnpm exec wrangler deploy
```

`wrangler.jsonc` attaches the Worker to `www.bugspray.io` as a custom domain. In Cloudflare DNS, leave `www` managed by the Worker custom domain. Configure a redirect from the apex `bugspray.io` to `https://www.bugspray.io` separately if both names should work.

## Test the Cloudflare runtime locally

Cloudflare-local testing does not use `data/qa.sqlite`. Give Wrangler a disposable persistence directory so it cannot overlap another checkout:

```bash
pnpm cloudflare:migrate:local --persist-to /tmp/bugspray-worker
pnpm exec wrangler dev --persist-to /tmp/bugspray-worker \
  --var BUGSPRAY_ADMIN_PASSWORD:local-cloudflare-password \
  --var QA_SUITE_TOKEN:local-cloudflare-token-at-least-32-characters \
  --var BUGSPRAY_DATA_KEY:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
```

Wrangler requires Docker because the repro Container is part of the deployment. The fixed local data key above is only for disposable local testing.

## Access control

Only `/api/health` and the session endpoints are unauthenticated API routes. The SPA shell contains no finding data. Humans receive an HTTP-only, secure, same-site cookie after password sign-in. Agents authenticate to `/mcp` and permitted ingestion/read routes with:

```http
Authorization: Bearer <QA_SUITE_TOKEN>
```

The service token cannot change settings, triage findings, create external issues, or start repros. Those actions require the administrator's browser session. The hosted MCP accepts inline artifacts up to 25 MB each and 40 MB for the encoded request. The local stdio MCP automatically uses staged R2 multipart uploads when it points at the hosted origin, so it supports larger artifacts without routing them through one Worker request.

The built-in password is a small single-team boundary. Put Cloudflare Access in front of the application when per-person identity, revocation, or access logs matter. If Access also protects agent and runner traffic, create an Access service token and store both values as Worker secrets:

```bash
pnpm exec wrangler secret put CF_ACCESS_CLIENT_ID
pnpm exec wrangler secret put CF_ACCESS_CLIENT_SECRET
```

Configure the same values in the local MCP environment. Both the bridge and disposable runner send the Access headers in addition to their scoped bugspray bearer tokens.

## Authentication profiles

Google and other OAuth providers often block scripted headless login. Hosted bugspray therefore never tries to collect credentials or perform OAuth inside the Container.

Use this flow:

1. Create an authentication profile in bugspray Settings with its login and protected verification URLs.
2. Run the local stdio MCP bridge on a trusted workstation, pointing `BUGSPRAY_URL` at `https://www.bugspray.io` and supplying `QA_SUITE_TOKEN`.
3. With the user present, call `authenticate_profile`.
4. Complete sign-in in the visible local Chrome window, then close it.
5. The bridge uploads the Playwright storage state over the protected API. A disposable Container verifies it against the profile's verification URL before it becomes ready.

The uploaded state is encrypted with `BUGSPRAY_DATA_KEY` before R2 storage and is never returned by UI, finding, artifact, or MCP read APIs. Use dedicated low-privilege test accounts and re-authenticate when sessions expire. Login-page findings should remain explicitly logged out.

Hosted agents can use a ready profile without receiving its storage state. `start_authenticated_discovery` queues a disposable browser Container and immediately returns a session ID; the agent polls `get_discovery_session` until it is ready, then uses the hosted `browser_*` tools through the same bugspray MCP connection. Each browser is isolated, limited to top-level navigation on the profile verification origin, expires after 15 idle minutes or two hours total, and is destroyed without writing changes back to the profile. Screenshot and recording tools create one-hour staged uploads that `submit_finding` consumes by ID.

Apply `migrations/0006_authenticated_discovery.sql` before deploying this capability. The deployment allows at most three active discovery sessions within the existing five-Container platform ceiling.

## Repro execution

An administrator must enable **Trusted repro execution** in Settings before an attached script can run. Each request is written to D1, sent through the Queue, and assigned its own disposable Container. The runner:

- receives a single-use, 15-minute callback token;
- downloads only its job bundle and selected encrypted authentication state;
- runs the submitted script as an unprivileged user with deployment secrets removed;
- limits execution to 600 seconds, each retained artifact to 90 MiB, and total retained output to 500 MiB; and
- uploads outputs through authenticated callbacks before exiting.

Uploaded scripts still have outbound internet access and should be treated as trusted team code. The isolation is substantially narrower than running them in the core application, but it is not a hostile multi-tenant sandbox.

## Persistence and recovery

D1 and R2 are the complete hosted source of truth. Container disks are disposable and should never be backed up.

- Use D1 Time Travel and periodic exports according to the recovery window the team needs.
- Protect R2 with the desired object-retention or backup policy; keep the bucket private.
- Preserve `BUGSPRAY_DATA_KEY` with the backups.
- Test restoring D1 and R2 into non-production resource names before depending on the procedure.

Local `data/qa.sqlite` and `data/artifacts/` remain local beta data. They are neither deployed nor deleted by this migration.

## Release verification

After each deployment:

```bash
curl -fsS https://www.bugspray.io/api/health
curl -fsS -H "Authorization: Bearer $QA_SUITE_TOKEN" \
  https://www.bugspray.io/api/findings/schema
```

Then sign in through the UI, submit one small finding through MCP, confirm its R2-backed artifact loads, and inspect D1 ingestion stats. When repro execution is intentionally enabled, run one harmless test script and verify its Queue job, Container callback, and output artifacts. Validate one ready authentication profile separately.
