# Deploying bugspray

bugspray's deployable shape is a private, single-team service. The web UI uses one administrator password, agents use one service token, and SQLite plus artifacts live on one persistent volume. It is not a multi-tenant SaaS boundary.

## Runtime contract

The host must provide:

- one container replica;
- a persistent volume mounted at `/data`;
- HTTPS at the public edge;
- at least 1 GB of shared memory for Chromium;
- outbound HTTPS for target applications, GitHub, and Linear; and
- proxy upload limits that allow bugspray's largest accepted artifact (500 MB).

Do not run multiple replicas against the same volume. SQLite, local artifacts, and in-process repro coordination make this a single-instance service until those responsibilities move to shared services.

Production startup fails closed unless these variables are set:

- `QA_SUITE_PUBLIC_URL`: the HTTPS origin, such as `https://www.bugspray.io`.
- `QA_SUITE_TOKEN`: at least 32 random characters. MCP clients send this as a bearer token to `/mcp`; it is separate from the administrator password.
- `BUGSPRAY_ADMIN_PASSWORD`: at least 12 characters. Humans use it on the web sign-in screen.

The container sets `NODE_ENV=production`, `HOST=0.0.0.0`, `PORT=3737`, and `QA_SUITE_DATA_DIR=/data`. A platform may override `PORT`.

Generate independent secrets rather than reusing a personal password:

```bash
openssl rand -hex 32
openssl rand -base64 32
```

## Container smoke deployment

Copy the example environment and replace every placeholder:

```bash
cp .env.production.example .env.production
docker compose --env-file .env.production up -d --build
curl http://127.0.0.1:3737/api/health
```

The Compose file is a production-shape smoke environment, not the TLS edge. Put the container behind the hosting platform's HTTPS proxy and keep the raw container port private.

For `www.bugspray.io`, create the service first, then point the `www` DNS record to the hostname supplied by that service. Redirect the apex domain to `https://www.bugspray.io` and verify the issued certificate before allowing agent submissions.

## Cloudflare Container compatibility

`wrangler.jsonc` routes every request through one `standard-1` Cloudflare Container running the same production image. Cloudflare Containers require a Workers Paid account, and local builds require Docker. Validate the Worker bundle and image without creating cloud resources:

```bash
pnpm cloudflare:check
```

For local Worker-to-Container testing:

```bash
pnpm exec wrangler dev \
  --var BUGSPRAY_ADMIN_PASSWORD:local-cloudflare-password \
  --var QA_SUITE_TOKEN:local-cloudflare-token-at-least-32-characters
```

An authenticated Cloudflare account can deploy the compatibility build after storing its secrets:

```bash
pnpm exec wrangler login
pnpm exec wrangler secret put BUGSPRAY_ADMIN_PASSWORD
pnpm exec wrangler secret put QA_SUITE_TOKEN
pnpm exec wrangler deploy
```

Cloudflare Container disks are ephemeral. This compatibility build is only for runtime validation; do not use it for durable findings until SQLite and local artifacts have been replaced by D1 and R2.

## Access control

Only `/api/health` and the session endpoints are unauthenticated API routes; the public SPA shell contains no finding data. The UI receives an HTTP-only, secure, same-site session cookie after password sign-in. The Streamable HTTP MCP endpoint is `https://www.bugspray.io/mcp`. Agents authenticate with:

```http
Authorization: Bearer <QA_SUITE_TOKEN>
```

The hosted MCP accepts only this service token, not the UI session or administrator password. It can read findings and profile metadata and submit findings. Hosted artifacts are base64-encoded in the tool call and limited to 25 MB each and 40 MB for the complete encoded request; use the local stdio MCP or multipart API for larger files. The local MCP adds the bearer header when `QA_SUITE_TOKEN` is present and can also upload a user-approved authentication state. Settings changes, triage mutations, issue creation, and repro execution require the administrator's browser session. If the site is also behind Cloudflare Access, set `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` in the local MCP environment; it sends both service-token headers in addition to the bugspray bearer token.

The built-in password is deliberately a small single-team boundary. Put an identity-aware proxy such as Cloudflare Access in front when per-person login, revocation, or access logs matter.

## Authentication profiles on a hosted server

Hosted containers do not have an interactive desktop, and Google OAuth should not be replayed in a headless login script. Production therefore disables the web server's **Authenticate** browser action by default.

Use this flow instead:

1. Create the profile in bugspray Settings.
2. Run the bugspray MCP server on a trusted local workstation with `BUGSPRAY_URL`, `QA_SUITE_TOKEN`, and a visible Chrome installation.
3. With the user present, call `authenticate_profile` for that profile.
4. Complete sign-in in the visible local Chrome window and close it.
5. The MCP process uploads the Playwright storage state over the protected API; the server validates it in a fresh browser context before replacing the saved state.

The temporary local state is deleted after upload. The server state remains under `/data/auth-profiles` and must be treated like a credential.

## Repro execution

Production disables uploaded Playwright execution unless `BUGSPRAY_ENABLE_REPRO_EXECUTION=1`. An administrator must also enable **Trusted repro execution** in Settings, so enabling it requires two deliberate actions.

Uploaded scripts are not sandboxed. They execute as the bugspray container user and can read data available to that user even though deployment secrets are removed from the child process environment. Enable the runner only when every submitter and script is trusted. Before accepting public or tenant-controlled scripts, move execution to disposable isolated workers with restricted network, filesystem, credentials, CPU, memory, and time.

`BUGSPRAY_ENABLE_LOCAL_AUTH_BROWSER=1` restores the server-side visible-browser action, but only use it on a workstation with an attached desktop. It is not a hosted OAuth solution.

## Persistence and backups

The complete persistent state is under `/data`:

- `qa.sqlite`, `qa.sqlite-wal`, and `qa.sqlite-shm`;
- finding and repro artifacts; and
- authentication profile storage state.

Use atomic volume snapshots or stop the service before copying the whole directory. Back up artifacts and the database together, encrypt backups, and test restoration. Never mount the same writable directory into a second running instance.

## Release verification

After each release, verify:

```bash
curl -fsS https://www.bugspray.io/api/health
curl -fsS -H "Authorization: Bearer $QA_SUITE_TOKEN" \
  https://www.bugspray.io/api/findings/schema
```

Then sign in through the UI, submit a small finding through MCP, confirm its artifact loads, and validate one ready authentication profile. Run an uploaded repro only if trusted execution is intentionally enabled.
