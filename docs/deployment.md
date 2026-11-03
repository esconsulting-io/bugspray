# Operating tenant-isolated bugspray

bugspray uses one data-plane deployment per tenant. Syncly, ABC Corp, and Acme each receive a dedicated Worker hostname, D1 database, private R2 bucket, Queue, Container namespace, encryption key, service credentials, and Cloudflare Access application. A request cannot choose a tenant or database; the deployment bindings are the tenant boundary.

The shared integration broker owns the Bugspray Linear and Slack client secrets and GitHub App private key. Tenant administrators still connect their own Linear workspace, Slack workspace, and GitHub installation from Settings. The resulting installations, selected team/channel/repository, OAuth tokens, findings, and artifacts remain in that tenant's data plane.

The accepted architecture and threat model are in [tenant-isolation-plan.md](tenant-isolation-plan.md).

Syncly's tenant origin is `https://syncly.bugspray.io`. Until the marketing site launches, a
Cloudflare zone-level temporary redirect sends browser requests for `bugspray.io` and
`www.bugspray.io` to the same path and query on that tenant origin. Interactive MCP clients use
`https://mcp.bugspray.io/mcp`; API clients and tenant service tokens still use the tenant origin
directly. The marketing redirect is not an authentication compatibility layer.

## Responsibility split

Bugspray engineering performs the one-time platform setup and provisions each tenant. A tenant owner then uses the normal Settings UI to:

- add or remove reviewers and read-only members;
- issue scoped, expiring agent tokens;
- connect that tenant's Linear workspace and choose a team;
- connect that tenant's Slack workspace and choose a channel;
- install the GitHub App and choose a repository; and
- configure authentication profiles and other tenant-local settings.

Customers do not receive Cloudflare, database, provider-app, or encryption-key access.

## Prerequisites

- Node.js 22.12+, pnpm, Docker, and Wrangler authentication for the intended Cloudflare account.
- A Bugspray DNS zone in that account.
- Workers Paid when hosted Playwright repros or authentication validation are enabled.
- An account-scoped `CLOUDFLARE_API_TOKEN` with the Wrangler resource permissions plus **Access: Apps and Policies Write**, **Access: Service Tokens Write**, and **Access: Organizations, Identity Providers, and Groups Write**.
- Managed encrypted storage for platform, tenant, backup, and recovery keys.

Confirm the account before creating anything:

```bash
pnpm exec wrangler whoami
```

### Email-code sign-in

Load a Cloudflare token with **Access: Organizations, Identity Providers, and Groups Write** from
managed secret storage, then configure the account-wide one-time PIN provider:

```bash
pnpm access:email-code
```

The command reads `CLOUDFLARE_API_TOKEN`. It creates the Cloudflare email-code provider when missing,
preserves the single existing provider unchanged, and refuses to guess if the account has multiple
one-time PIN providers. It does not need a Google or Microsoft OAuth application or client secret.
Google Workspace, Microsoft 365, Outlook.com, and other users all authenticate by receiving a
short-lived code in their existing mailbox.

Tenant isolation does not depend on the mailbox provider. Each tenant Access policy allows only its
bootstrap owner, explicit `--allow-email` entries, and explicit `--allow-domain` entries. For example,
an Acme tenant configured with `--allow-domain acme.com` does not send a usable code to
`john@lumon.com` unless that exact address is separately allowlisted. After Cloudflare authenticates
the address, Bugspray also requires a matching membership in that tenant's own database before
granting application access.

Test email-code delivery through the non-customer canary before changing a production tenant from
password mode.

Provisioning commands create external resources and must run intentionally from an operations branch. Non-secret manifest changes are reviewed and merged normally. Production releases run only from a clean `main` at the fetched `origin/main` commit.

Configure the tenant recovery location once on each trusted operator machine. It must be an absolute directory outside the repository, backed by encrypted managed storage, and accessible only to the operator:

```bash
install -d -m 700 /secure/bugspray-tenant-secrets
export BUGSPRAY_TENANT_SECRETS_DIR=/secure/bugspray-tenant-secrets
```

Load `CLOUDFLARE_API_TOKEN` from the operator secret manager rather than placing it in shell history. Each tenant receives a mode-`0600` recovery bundle under this directory. The command never prints its data key, bootstrap agent token, or Access service-token secret.

## One-time integration broker setup

The broker has its own Worker, D1 database, signing key, provider credentials, audit log, and three public surfaces: the integration hostname, universal MCP hostname, and `bugspray.io` workspace portal. It stores tenant broker-token hashes and provider-workspace ownership, but no findings, artifacts, Linear or Slack tokens, tenant memberships, or tenant encryption keys. The portal uses only the active tenant registry and a browser routing hint; it never decides whether a user may enter a tenant.

1. Set the account, Worker name, integration-broker hostname, universal MCP hostname, workspace-portal hostname, and D1 name in `broker/manifest.json`. Tenant Workers currently use a Cloudflare service binding, so they must be provisioned in this same account. These hostnames are custom domains on the same reviewed Worker; the broker and MCP surfaces remain distinct OAuth issuers, while the portal exposes no OAuth or integration routes.
2. Generate the ES256 signing key and back up the ignored private key in managed secret storage:

   ```bash
   pnpm broker:keygen
   ```

   Key generation refuses to overwrite an existing key. Rotation requires a separate reviewed overlap procedure so in-flight signed callbacks remain verifiable.

3. Provision the broker D1 database:

   ```bash
   pnpm broker:provision
   ```

4. Review and merge the resulting non-secret `broker/manifest.json` changes.
5. Create one distributed Slack app with redirect URL `https://integrations.bugspray.io/oauth/slack/callback`, bot scopes `chat:write`, `channels:read`, and `groups:read`, and no event subscriptions or incoming webhooks.
6. Create one distributed Linear OAuth app with redirect URL `https://integrations.bugspray.io/oauth/linear/callback`. Bugspray requests `issues:create,write` with `actor=app` so it can create issues and keep their assignees aligned with findings; do not enable agent scopes or webhooks. Existing creation-only installations must reconnect once to grant `write`.
7. Create one GitHub App with setup URL `https://integrations.bugspray.io/oauth/github/callback`, repository permission **Issues: read and write**, and optional **Pull requests: read-only** permission to show linked PR status. Leave webhooks disabled unless the tenant runs the pull request quality gate; that gate needs the webhook URL set to `https://<tenant-public-url>/api/integrations/github/webhook`, a webhook secret stored as the tenant's `BUGSPRAY_GITHUB_WEBHOOK_SECRET`, and subscriptions to the **Pull request** and **Issue comment** events. Bugspray rejects every unsigned or mismatched delivery and logs it to `github_webhook_events`. The gate also needs **Checks: read and write**, **Pull requests: read and write**, and **Contents: read** on the App: it publishes its verdict as a check run, keeps one advisory comment, and reads the changed files and the repository tree at the head commit so it can work out which routes a pull request touches by itself, which is why no CI integration is required on the customer side. An installation token can only carry permissions the App itself holds. Each call still mints its own token scoped to a single repository and the single permission that call needs, so a check run never carries issue write access and reading the tree never carries write access at all.
8. Create one platform Cloudflare Access service token for signed broker callbacks and record its non-secret token ID in the broker manifest:

   ```bash
   pnpm broker:access -- <cloudflare-service-token-id>
   ```

   Review and merge this non-secret manifest update before onboarding a tenant. Every tenant Access service policy includes this broker token plus a tenant-specific runner token. Do not use the broker token for tenant agents or human access.

9. Store the broker signing key, provider credentials, and Access credential pair through Wrangler's secure prompts, then run the dry check:

   ```bash
   pnpm broker:secrets
   pnpm broker:check
   ```

10. From clean, fetched `main`, load `BUGSPRAY_BACKUP_KEY` and deploy. The command encrypts a broker D1 export before applying migrations and verifies the exact release SHA. It is safe to deploy while the existing apex redirect remains enabled because Cloudflare Single Redirects run before Worker routing:

   ```bash
   pnpm broker:deploy -- /secure/bugspray-backups
   ```

11. After the Worker deployment is healthy, disable the existing Cloudflare Single Redirect that sends `bugspray.io` directly to `syncly.bugspray.io`. Then verify all of the following immediately:

    - a browser without the routing cookie receives the workspace form at `https://bugspray.io/`;
    - entering `syncly` redirects to `https://syncly.bugspray.io/` and Cloudflare Access still enforces the tenant policy;
    - after the tenant serves its authenticated application HTML, revisiting `https://bugspray.io/` redirects back to Syncly;
    - `https://bugspray.io/choose` always shows the chooser, even when a remembered workspace exists;
    - an unknown or suspended workspace never redirects.

    If cutover validation fails, re-enable the old apex redirect first. The portal Worker route and browser hint can then be rolled back without changing tenant data or authentication.

`workers.dev` and version preview URLs are disabled. Only the configured integration-broker, universal MCP, apex portal, and `www` alias hostnames are public routes. The `www` alias permanently preserves the path and query while redirecting to the apex. Integration OAuth state is signed, expires after ten minutes, is bound to the tenant and initiating actor, and is single-use.

## Provision a tenant

### Operator configuration

Install and authenticate the GitHub CLI with write access to this repository. Create `~/.config/bugspray/operator.json` once, containing only absolute paths to existing protected operator storage:

```json
{
  "envFile": "/secure/bugspray/operator.env",
  "tenantSecretsDir": "/secure/bugspray-tenant-secrets",
  "backupKeyFile": "/secure/bugspray/backup-key",
  "backupDir": "/secure/bugspray-backups"
}
```

Keep this file private (`0600`). The env file must contain `CLOUDFLARE_API_TOKEN` or `CF_API_TOKEN`; other values are not loaded. The backup-key file contains the existing base64url-encoded 32-byte `BUGSPRAY_BACKUP_KEY`. Both credential files must be owner-only (`0600`). Preserve the recovery directory and its existing canary bundle. Keep recovery and backup storage outside repository checkouts, in managed encrypted storage. `XDG_CONFIG_HOME` and `XDG_DATA_HOME` are respected.

### Run onboarding

From an existing repository checkout, run the command with an immutable lowercase tenant ID, the bootstrap owner's exact email, and any explicitly approved email addresses or domains:

```bash
pnpm tenant:onboard -- abccorp "ABC Corp" abccorp.bugspray.io \
  --owner owner@abccorp.com \
  --allow-domain abccorp.com
```

`--allow-email` and `--allow-domain` may be repeated. The owner email is always allowed exactly; omitting the broader flags does not automatically trust the owner's whole email domain.

The command creates and claims the tenant's Cloudflare Access application, human allow policy, tenant-specific runner service token, and service policy. It also creates four narrowly scoped, more-specific Access applications with `Bypass` policies for `/.well-known/*`, `/oauth/register`, `/oauth/token`, and `/mcp`. Those protocol endpoints must be reachable before an MCP client has either a Bugspray or Cloudflare Access session. The `/mcp` namespace also serves MCP-issued artifact downloads under `/mcp/artifacts/*`; the Worker accepts only artifact-bound signatures that expire after five minutes. The Worker still authenticates `/mcp`, throttles registration, and validates every OAuth grant. `/oauth/authorize`, `/oauth/authorization-request`, the consent UI, and the rest of Bugspray remain behind human Access policy enforcement.

It then discovers the account's Access team domain and application audience, creates or verifies the isolated D1 database, private R2 bucket, Queue, and undeployed Worker service, generates the tenant secrets, writes their recovery bundle to the configured directory, configures broker metadata, registers the tenant with the integration broker, applies migrations, and runs the build and deployment dry check. Existing Cloudflare Access tenants must rerun onboarding with the full tenant arguments once to claim these MCP protocol applications before deploying an OAuth-capable release. Tenant configuration fail-closes when any of those application or policy claims is missing.

Resuming an incomplete provisioning stage reapplies the human policy and continues from the claimed resource IDs without replacing the data key. It refuses to adopt an existing same-hostname Access app, same-name service token, D1 database, R2 bucket, or Queue that is not already claimed by the manifests.

Create the non-customer canary once with a final `canary` argument:

```bash
pnpm tenant:onboard -- canary "Bugspray Canary" canary.bugspray.io canary \
  --owner bugspray-ops@example.com
```

The command creates an operations worktree from fetched `origin/main`, installs locked dependencies, and records resource ownership in `tenants/<id>.json`. It commits only that generated manifest, opens its PR, prints the review URL and waits. Review and merge the PR yourself; the command never merges it or requests a reviewer.

After merge, it checks that the approved manifest matches the provisioned configuration, prepares a separate clean `main` checkout and continues deployment. For production tenants it deploys the canary at the exact release commit, pauses for your smoke-check confirmation, then deploys the customer through the existing canary verification gate. On success it prints the tenant URL. No second terminal command, manual credential export or checkout switch is required.

Operations and release checkouts are retained under `~/.local/share/bugspray/onboarding/<owner>--<repo>/<tenant>/`, alongside a private `request.json` containing the original normalized arguments. Your original checkout is left unchanged. If interrupted or a stage fails, rerun the same command from the original checkout: partial resource claims remain available, and an existing PR resumes without repeating provisioning. Changed owner/access options stop resumption for review. A closed, unmerged PR stops deployment; reopen it before resuming. Unrelated local changes or changes to the PR head/base or approved resource claims also stop the operation.

The lower-level `tenant:*`, `broker:register-tenant`, and explicit `tenant:onboard -- <id> --deploy --backup-dir <path> --canary canary` recovery paths remain available. Explicit deployment still requires clean, fetched `main`; it reads the same operator configuration. Automated releases should keep using the staged `release:tenants` commands.

Each stage receives only its required credentials. Deployment loads distinct Access verification credentials from the canary and target recovery bundles. The data key encrypts Linear and Slack OAuth tokens and browser authentication state; preserve the recovery directory separately from database and artifact backups. Never reuse a database, bucket, Queue, data key, agent token, tenant runner service token, or Access audience between tenants.

## First owner and tenant-managed setup

After deployment, the bootstrap owner visits the tenant hostname and authenticates through Cloudflare Access. The application independently validates the Access JWT issuer, audience, signature, and lifetime, then creates the first owner only when the membership table is empty and the email exactly matches the bootstrap value.

Successful tenant HTML responses set a 180-day, HTTP-only browser hint containing only the tenant ID. The apex validates that ID against the active broker registry before redirecting. Clearing browser data, using private browsing, or switching devices removes the convenience but does not change membership; Cloudflare Access and the tenant membership table remain authoritative.

The owner opens Settings to add people as `reviewer` or `read_only`. The product API rejects every attempt to create, promote, demote, or remove an `owner` or `admin`; elevated access has no self-service product path.

Bugspray engineering assigns or revokes elevated roles directly in the exact tenant's D1 backend after reviewing the tenant ID and email. Use the Cloudflare D1 console for that tenant, upsert the normalized lowercase email in `tenant_memberships`, and write a matching `SET_ELEVATED_MEMBER_ROLE` row to `audit_events` in the same reviewed change. Set `role` to `admin` or `owner` to grant elevated access, or to `reviewer`/`read_only` to revoke it. The database prevents removal or demotion of the final owner. Do not add an HTTP or UI shortcut for this operation.

Interactive MCP clients connect to `https://mcp.bugspray.io/mcp`. The universal OAuth server discovers and dynamically registers the client, asks the user to choose a registered tenant, and locks the authorization request to that tenant before sign-in. The tenant then requires the signed-in member to approve an S256 PKCE request. One-hour access tokens and rotating 30-day refresh tokens are stored only as hashes in the broker control database and each token records exactly one tenant. The gateway ignores caller-supplied tenant headers, derives the tenant from the grant, and signs a short-lived assertion for only that tenant's origin. The tenant verifies that assertion and re-checks the member's current role on every MCP request, so removing membership immediately stops access and the member's role still limits all MCP-backed API operations.

Unattended agents cannot complete an interactive OAuth flow. For those agents, the owner should create a named service token with only the `mcp` scope and rotate away from `QA_SUITE_TOKEN`. Managed tokens are shown once, stored only as SHA-256 hashes, expire after 90 days by default, and can be revoked without affecting other tenants. `QA_SUITE_TOKEN` remains a tenant-unique bootstrap and internal bridge credential, not the normal remote MCP credential.

To connect Slack, the owner selects **Connect Slack**, approves the distributed app for the tenant's workspace, invites the bot to the intended channel, and selects that channel in Settings. Every accepted finding then posts to that tenant's chosen channel unless its metadata sets `notifySlack` to `false`. The customer never handles a Slack client secret.

The broker assigns each Slack workspace and GitHub installation to exactly one Bugspray tenant. A concurrent or later attempt to attach the same provider installation to another tenant is rejected before any credential is delivered.

To run the pull request quality gate, the owner installs the GitHub App on the repository, selects that repository in Settings, and sets **Pull request preview URL** to the template their previews are published at, for example `https://pr-{number}.next.syncly-dev.net`. `{number}` is replaced with the pull request number. That is the whole customer-side setup: bugspray reads the changed files and the repository tree itself through the installation, so no CI integration, service token, or checkout of bugspray is required. Until the template is set the gate still runs and still reports, but concludes neutral, because it has no preview deployment to replay a regression against and a gate that verified nothing must not report a pass.

`POST /api/pr-runs/:id/replays` remains available for a customer who would rather supply their own impact analysis or preview URL than use the one the gate derives. Nothing in the gate depends on it being called.

## Releases

The release command builds one commit, renders every requested tenant config, and dry-runs every Worker before any remote mutation. A batch is limited to ten tenants and stops on the first failure.

Plan a release without changing remote state:

```bash
pnpm release:tenants -- syncly abccorp
```

For a production release, load `BUGSPRAY_BACKUP_KEY` and `CLOUDFLARE_API_TOKEN` from managed secret storage. The backup key must be a separate base64url-encoded 32-byte key. Keep `BUGSPRAY_TENANT_SECRETS_DIR` configured so the release command can select the correct, isolated Access verification credential for the canary and each tenant. Before any deployment mutation, managed tenants must have a matching recovery bundle and their runner service-token expiration is renewed through Cloudflare. Legacy deployments without managed Access resource IDs may still provide one verification `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` pair explicitly.

First deploy only the non-customer canary from a clean, up-to-date `main`:

```bash
pnpm release:tenants -- --deploy --backup-dir /secure/bugspray-backups canary
```

Run the canary smoke suite and observe it for the release window. Then deploy production tenants in bounded batches. `--canary` verifies that the already observed canary is healthy on the exact same commit before any production backup or migration begins:

```bash
pnpm release:tenants -- --deploy --backup-dir /secure/bugspray-backups --canary canary syncly abccorp
```

Before each tenant migration, the command exports D1 and immediately wraps the export with authenticated AES-256-GCM encryption. It deploys the exact Git commit SHA, verifies the tenant response header, tenant ID, database health, hostname, and release SHA, then continues. Release records are written under ignored `.wrangler/releases/` for operator evidence. Cloudflare's D1 migration table and Worker deployment history remain the remote sources of truth.

Artifact backup is a separate required control: copy each private R2 bucket to tenant-specific protected backup storage using the organization's approved backup system. A D1 export alone is not a complete Bugspray backup.

## Backup and restore drills

Create an on-demand encrypted D1 export outside the repository:

```bash
pnpm tenant:backup -- abccorp /secure/bugspray-backups
```

The command refuses repository-local destinations and never writes the backup key or tenant data key into the backup metadata. To inspect or restore an export, load the same backup key and decrypt to a protected temporary path:

```bash
pnpm tenant:decrypt-backup -- /secure/bugspray-backups/abccorp/TIMESTAMP/d1.sql.enc /secure/restore/abccorp.sql
```

Restore drills must target a newly provisioned non-production tenant and hostname. Render its config, import the SQL into that empty D1 database, restore the matching R2 objects into its private bucket, supply the original tenant data key only through secret storage, and test through a restricted Access policy. Never point a restore drill at a production manifest or resource ID.

Use D1 Time Travel for short-window recovery in addition to encrypted exports. Test both D1 and R2 recovery before treating the backup as usable.

## Suspension and offboarding

Suspend a tenant without deleting data:

```bash
pnpm tenant:suspend -- abccorp
```

The command fail-closes the tenant Worker and deactivates the tenant at the integration broker. UI, API, MCP, broker callbacks, scheduled cleanup, and new repro execution stop; data and encryption keys remain. Also change the Cloudflare Access policy to deny customer users when suspension is administrative rather than technical.

Resume only after the reason for suspension is resolved:

```bash
pnpm tenant:resume -- abccorp
```

Deletion is deliberately not automated. Offboarding requires reviewed authorization, verified exports, the contractual retention period, credential revocation, key destruction, and then explicit deletion of only the resource IDs recorded in that tenant's manifest.

## Syncly migration

`tenants/syncly.json` binds the existing Bugspray Worker, D1 database, R2 bucket, and Queue, so the first release does not copy or replace Syncly findings. The initial manifest keeps the existing password and direct provider credentials as a migration bridge.

It also temporarily accepts runner queue messages and callbacks created by the pre-tenant release, which did not carry a tenant header. After the old 15-minute runner-token window has elapsed and no pre-release jobs remain, set `acceptLegacyRunnerCallbacks` to `false`, remove the matching root Wrangler variable, and deploy that cleanup. New external tenants never enable this compatibility flag.

After the isolated-deployment release is stable:

1. create the Syncly Cloudflare Access application and bootstrap owner;
2. change the manifest to Access mode with `tenant:access`;
3. change it to broker mode with `tenant:broker`;
4. register Syncly with the broker and deploy through the release workflow;
5. confirm Linear, Slack, and GitHub in Settings; and
6. rotate the legacy password, bootstrap agent token, provider client secrets, and GitHub private key out of the tenant Worker.

The existing data key must not change during this migration.

## Local development

`pnpm dev` remains a local single-instance SQLite application using `data/`. It is not a tenant security boundary and must never share a writable database or artifact directory with another checkout.

For a disposable Cloudflare-local runtime, use a unique persistence directory:

```bash
pnpm cloudflare:migrate:local --persist-to /tmp/bugspray-worker
pnpm exec wrangler dev --persist-to /tmp/bugspray-worker \
  --var BUGSPRAY_ENFORCE_PUBLIC_ORIGIN:0 \
  --var BUGSPRAY_ADMIN_PASSWORD:local-cloudflare-password \
  --var QA_SUITE_TOKEN:local-cloudflare-token-at-least-32-characters \
  --var BUGSPRAY_DATA_KEY:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
```

Never use the fixed local values in a hosted deployment.

## Repro boundary

Each tenant has its own Queue and Container/Durable Object namespace. Queue messages and runner callbacks carry the immutable tenant ID and are rejected on mismatch. Containers receive only the job ID, tenant callback origin, single-use callback token, and optional Access service-token headers; application, integration, encryption, and broker secrets are not forwarded.

## Authentication profiles

Google and other OAuth providers often block scripted headless login. Hosted bugspray therefore never tries to collect credentials or perform OAuth inside the Container.

Use this flow:

1. Create an authentication profile in bugspray Settings with its login and protected verification URLs.
2. Run the local stdio MCP bridge on a trusted workstation, pointing `BUGSPRAY_URL` at the tenant's HTTPS origin and supplying a tenant service token.
3. With the user present, call `authenticate_profile`.
4. Complete sign-in in the visible local Chrome window, then close it.
5. The bridge uploads the Playwright storage state over the protected API. A disposable Container verifies it against the profile's verification URL before it becomes ready.

The uploaded state is encrypted with `BUGSPRAY_DATA_KEY` before R2 storage and is never returned by UI, finding, artifact, or MCP read APIs. Use dedicated low-privilege test accounts and re-authenticate when sessions expire. Login-page findings should remain explicitly logged out.

Hosted agents can use a ready profile without receiving its storage state. `start_authenticated_discovery` queues a disposable browser Container and immediately returns a session ID; the agent polls `get_discovery_session` until it is ready, then uses the hosted `browser_*` tools through the same bugspray MCP connection. Each browser is isolated, limited to top-level navigation on the profile verification origin, expires after 15 idle minutes or two hours total, and is destroyed without writing changes back to the profile. Screenshot and recording tools create one-hour staged uploads that `submit_finding` consumes by ID.

Apply `migrations/0006_authenticated_discovery.sql` before deploying this capability. The deployment allows at most three active discovery sessions within the existing five-Container platform ceiling.

## Repro execution

Attached repro scripts run automatically. Each request is written to D1, sent through the Queue, and assigned its own disposable Container. The runner:

- receives a single-use, 15-minute callback token;
- downloads only its job bundle and selected encrypted authentication state;
- runs the submitted script as an unprivileged user with deployment secrets removed;
- limits execution to 600 seconds, each retained artifact to 90 MiB, and total retained output to 500 MiB; and
- uploads outputs through authenticated callbacks before exiting.

Uploaded scripts still have outbound internet access and are trusted tenant code. Customers that require hostile-code isolation need a separate egress-controlled runner tier.
