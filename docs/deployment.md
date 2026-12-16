# Deploying Bugspray

Start with the [local quickstart](../README.md#local-quickstart) and [configuration reference](configuration.md). Local use requires no hosted infrastructure. This guide describes operator-owned deployments; it does not provision access to the existing Bugspray service or establish a support commitment.

| Target | Runtime / storage | Required preparation |
| --- | --- | --- |
| Development workstation | Node 22.19, pnpm 11.1.2; SQLite and local artifacts | macOS exercised; isolated writable data directory; optional Chromium/ffmpeg |
| Self-hosted Node / Compose | Node server or Linux Node 22 container; private persistent storage | Node path needs explicit HTTPS origin/access credentials; Compose needs the vendor-input fix and image validation, plus TLS proxy and recovery |
| Hosted tenant | Cloudflare Worker, D1, private R2, Queue and Container | Intended account/DNS, Docker, Wrangler access, paid runner capacity, Access policies, per-tenant keys, broker and canary |

Linux container execution and Windows native development are not established by the macOS local quickstart. Validate container builds and the exact target platform before declaring support. A Worker-only dry-run does not build or exercise the runner image.

## Self-hosted Node / Compose

Build the application with `pnpm install --frozen-lockfile` and `pnpm build`. Production startup (`NODE_ENV=production pnpm start`) requires an explicit HTTPS `QA_SUITE_PUBLIC_URL`, `BUGSPRAY_ADMIN_PASSWORD` of at least 12 characters and `QA_SUITE_TOKEN` of at least 32 characters. Supply fresh credentials using secret storage. Set a private persistent `QA_SUITE_DATA_DIR`, disable repros unless explicitly approved and put an HTTPS reverse proxy in front of the server. Review Host/origin forwarding against the configured public URL.

The current main Dockerfile runs dependency installation before copying the required `vendor/*.tgz` archives. Resolve that packaging prerequisite and validate the resulting image before using Compose; these instructions do not claim the current image builds successfully. After that, start from `.env.production.example`, supply all required values in an untracked private file, and review the resolved target before running:

```sh
docker compose --env-file /absolute/private/bugspray.env config --quiet
docker compose --env-file /absolute/private/bugspray.env build
docker compose --env-file /absolute/private/bugspray.env up -d
```

These commands build/start local containers and may download images. They do not configure DNS, TLS, external providers or backups. The default published port is loopback-only; configure your own HTTPS proxy. Preserve the named data volume through upgrades. Do not use `down -v` as an upgrade step. Container/package publication still requires the separate rights decisions in the [release checklist](releases.md).

## Local Worker development

The root `wrangler.jsonc` is a generic local template with local bindings, no customer account or route, and no production deployment target. `pnpm cloudflare:migrate:local` applies migrations only to Wrangler's local D1. `pnpm cloudflare:dev` runs local Wrangler simulation; it is an advanced adapter development path that needs local-only secret/Access metadata and Docker when containers are enabled. It is not the credential-free Node quickstart. A health smoke with containers disabled does not establish authenticated Worker UI or runner support.

`pnpm cloudflare:migrate` deliberately refuses the old implicit remote shortcut. Use reviewed release orchestration for upgrades. The low-level `pnpm tenant:migrate -- <tenant-id>` remains an intentional provisioning operation against an explicitly reviewed private manifest, without release backup/canary safeguards; do not use it as an upgrade shortcut.

## Hosted operator preparation

For a GitHub App whose registered installation belongs to one configured tenant, the private broker manifest may declare `githubWebhook: { tenantId, installationId, serviceName }`. This binds `GITHUB_WEBHOOK_TENANT` to that existing Worker. Point the App webhook to the broker's `/api/integrations/github/webhook`. The broker admits only the configured active installation/tenant mapping, forwards bounded unchanged bytes and GitHub signature headers over the service binding, and returns the existing tenant verifier's result. It does not need a secret copy or a browser-login exception; the tenant verifies its existing webhook secret. Browser Access policies and internal broker authentication remain unchanged. Each installation routes to exactly one tenant; this is not fan-out of one delivery to several tenants. When one GitHub App is installed on several organizations whose repositories belong to different tenants, declare `githubWebhooks: [{ tenantId, installationId, serviceName }, …]` instead (not both fields). Each entry gets its own `GITHUB_WEBHOOK_TENANT_<TENANT_ID>` service binding; installation IDs, tenant IDs and service names must be distinct. The broker still requires each installation to be connected to its routed tenant in that tenant's Settings. Because a GitHub App signs every delivery with its single webhook secret, every routed tenant's `BUGSPRAY_GITHUB_WEBHOOK_SECRET` must hold that App's secret. Converting an existing `githubWebhook` to a one-entry `githubWebhooks` list renames the service binding; release it through the canary like any broker change.

The broker manifest's optional `automaticPr` list authorizes automatic checks. Omit it to disable those broker routes. For each generic repository, add `{ tenantId, mode: "registered-suites", installationId, repositoryId, repository, workflow, ref? }` and pair it with the tenant's `suiteInventory.automaticPrPolicy` or a policy in `suiteInventory.repositories`. The broker defaults an omitted ref to `refs/heads/main`. See [automatic registered suites](automatic-pr-flow.md#registered-suites-for-any-repository).

### Preserve features enabled by earlier releases

Before upgrading a deployment that uses the legacy Records pilot, update its private configuration:

1. In the broker manifest, add `{ "tenantId": "<existing pilot tenant ID>", "mode": "records-pilot" }` to `automaticPr` if absent. Preserve every existing entry. The renderer emits the list in `BUGSPRAY_AUTOMATIC_PR_TENANTS`.
2. In the pilot tenant manifest, set `suiteInventory.recordsPilotEnabled` to `true`. The renderer emits `BUGSPRAY_ENABLE_RECORDS_PILOT=1`. Keep `suiteInventory.automaticPrEnabled` set to `true` if the tenant uses standing PR checks. The Records adapter still uses the existing repository, product and reviewed runner policy.
3. For a tenant that uses the Sessions MCP activity feed, set `mcpActivityEnabled` to `true` in that tenant's manifest. The renderer emits `BUGSPRAY_ENABLE_MCP_ACTIVITY=1`. On self-hosted Node or Docker Compose, set that environment variable directly to enable the feed. Collection and retention of existing activity continue independently of feed visibility.

Use the release candidate's tooling to render and inspect both configurations before rollout. Directly managed Workers use the same bindings. A directly managed Node server using the legacy manual Records adapter can preserve it with `BUGSPRAY_ENABLE_RECORDS_PILOT=1`. These settings are private deployment configuration and require no database migration.

The broker manifest may set `managePortalDomains: false` when the portal hostname and its `www` alias remain externally managed. This keeps the portal origin binding but publishes only the broker and MCP custom domains, so a broker code release does not take over the website's DNS. The default remains `true`. Review the live domain changeset before changing this field: disabling it after a portal custom domain was published removes that Worker route. It does not change keys, authentication or database bindings.

Each tenant needs a distinct Worker hostname, D1 database, private R2 bucket, runner/PR queue, Slack-action queue, Container namespace, encryption key, credentials and Access application. The broker runs separately with its own D1, signing key and provider-app credentials. Tenant Workers use a same-account service binding to that broker. See the [architecture](tenant-isolation-plan.md) and [observability runbook](observability.md).

For Syncly-operated installations, the team-owned configuration belongs in the private [Syncly infrastructure repository](https://github.com/SynclyUS/infrastructure/tree/dev/bugspray). Clone it separately and set `BUGSPRAY_OPERATIONS_DIR` to that checkout's `bugspray/` directory. Configuration changes are reviewed there; its Bugspray workflow selects the application version and calls this repository's existing release tools. Ordinary application contributors do not need infrastructure access. Credentials and recovery bundles remain in managed secret storage, outside both Git repositories. Release CI can use minimal tenant-bound Access verification credentials through `BUGSPRAY_ACCESS_VERIFICATION_DIR`; it does not need customer data keys or full onboarding recovery bundles. An explicitly configured verification directory fails closed on missing, mismatched or insecure files. A tenant may declare a separate `humanAccess.releaseVerification` service token/policy pair for CI. The release checker verifies the exact live application, audience, token-only policy, client identity and expiry without refreshing existing runner credentials. Existing operators can continue to use their recovery store when that new variable is unset. See that private repository's operating guide for initial environment setup and the Cloudflare Builds transition.

The distributable source tree does not include actual tenant/broker deployment manifests. Keep resource claims in an operator-controlled directory outside the repository. Existing deployments must select their preserved private store explicitly; new deployments start from generic templates. Select the store on every operator invocation:

```sh
export BUGSPRAY_OPERATIONS_DIR=/absolute/private/bugspray-operations
export BUGSPRAY_TENANT_SECRETS_DIR=/absolute/private/bugspray-recovery
```

For a **new** deployment store, create its private directories and copy the generic broker template (the copy refuses to overwrite an existing file):

```sh
install -d -m 700 "$BUGSPRAY_OPERATIONS_DIR/broker" "$BUGSPRAY_OPERATIONS_DIR/tenants" "$BUGSPRAY_TENANT_SECRETS_DIR"
cp -n examples/operations/broker/manifest.example.json "$BUGSPRAY_OPERATIONS_DIR/broker/manifest.json"
chmod 600 "$BUGSPRAY_OPERATIONS_DIR/broker/manifest.json"
```

Customize `accountId`, Worker/database names and all three HTTPS origins for the intended account and domains. Keep `databaseId` and `accessServiceTokenId` null until their resources are intentionally configured; keep `publicJwk` empty until a new broker's signing key is generated. The unreplaced template is deliberately invalid. `pnpm broker:keygen` generates a new local key and updates that private manifest; it is an intentional setup operation, not a recovery or rotation command. Recover an existing broker's key from managed storage instead of regenerating it. Broker provisioning, Access service-token setup, secrets, migrations and deployment require separate reviewed operator actions before tenant onboarding.

New tenant creation (`pnpm tenant:create -- <id> "<name>" <hostname> <account-id> canary`) also provisions remote resources; it is **not** a local manifest generator. Its initially unconfigured broker origin must be replaced through the reviewed broker configuration path, such as `pnpm tenant:broker -- <id> "$BUGSPRAY_OPERATIONS_DIR/broker/manifest.json"`, before deployment. Use only operator-approved identities and resource claims.

Normal tenant/broker commands require `BUGSPRAY_OPERATIONS_DIR`; unset, empty, relative or in-repository locations are rejected. The operations directory must already exist when running operator commands. It contains `tenants/<id>.json`, `broker/manifest.json`, and private broker signing material when configured there. Generated Wrangler configs stay in ignored `.wrangler/` under the checkout; treat them as private too. An explicit operations directory has no fallback to checked-in manifests. Do not copy another customer's resource IDs, domains, Access audience or identity into a new deployment. Customer/operator manifests are not public deployment templates; preserve legacy copies privately before removing any tracked source files.

When upgrading from a checkout that still contains tracked operator manifests, preserve them before moving to a manifest-free tree. Use a pre-cleanup revision that includes the preservation helper and retains those original files. To copy its operator metadata into a new private directory, `env -u BUGSPRAY_OPERATIONS_DIR pnpm operations:export -- /absolute/private/new-directory` makes a verified copy and writes `export-receipt.json`. It refuses an existing destination and removes no source files. The copied `source/wrangler.jsonc` is a configuration snapshot, not the source of truth for future tenant deployment. A verified local copy does not establish a managed backup or recovery of live keys. Verify a managed backup of that copy plus separately held keys/recovery bundles; missing local signing material must be recovered from existing managed storage, not regenerated. This metadata export is neither a public source export nor a D1/R2 data backup.

Confirm the intended Cloudflare account and permissions before any mutation. Provisioning, Access configuration, provider setup, migration, key generation, tenant suspension and deployment are separate authorized operator actions. Commands with names such as `tenant:onboard`, `tenant:create`, `tenant:provision`, `tenant:access`, `broker:provision`, `broker:secrets` and `access:email-code` can create or change remote state; they are not onboarding smoke tests.

Use secure secret prompts/storage for provider credentials, per-tenant data keys, runner service tokens and backup keys. Preserve encrypted recovery bundles with restrictive permissions outside the source tree. A general account token is never an end-user MCP token.

## Configuration, checks and release order

### Cursor fix model

New Cursor fixes use Grok 4.7 with medium reasoning effort, Fast off and standard 256k context. The shared launcher pins this selection through the [Cursor API's `model` contract](https://cursor.com/docs/cloud-agent/api/endpoints), for both Node and Workers deployments, rather than inheriting Cursor account defaults. This applies to new fix runs; existing agents retain their original model.

### Slack-action queue cutover

Slack actions use `SLACK_ACTION_QUEUE`, independently of runner/automatic-PR traffic on `REPRO_QUEUE`. Its consumer receives one Slack action per batch with a one-second batching timeout. Scheduled Slack recovery also starts independently of cleanup and PR reconciliation. These settings remove shared scheduling delays; production latency must still be verified after rollout.

Before upgrading an existing tenant, add a distinct `slackQueue` name and `resourceClaims.slackQueue: false` to its private manifest. New tenants use `bugspray-<tenant-id>-slack`. Keep all existing resource names and claims. Under the normal operator approval rules, run `pnpm tenant:provision -- <tenant-id>` from this revision: it creates the new queue, records ownership, and preserves existing resources. An existing unclaimed queue or a missing claimed queue fails closed and requires an ownership investigation.

Commit the verified manifest through the operator's configuration review before building or releasing this revision. Configuration rendering rejects a missing, unclaimed, or shared Slack queue. Provision the queue first, then release the canary, verify assignment/dismissal with PR work present, and release production. Older application revisions do not accept the new manifest fields; retain the previous manifest revision for code rollback. The broker needs no change.

Pending actions remain in D1. The existing message-kind handler continues accepting wakeups already on the runner queue, while all new Slack wakeups use the new queue. Independent scheduled recovery can claim durable pending actions even before their old wakeups arrive; claim deduplication prevents reapplying completed actions. Do not delete either queue or replay actions to perform this cutover.

Once an operator has reviewed a complete private tenant manifest, configuration rendering is local:

```sh
pnpm tenant:config -- <tenant-id>
```

This prints the generated config path. Validate release policy separately without contacting providers:

```sh
pnpm exec tsx scripts/tenant.ts release-check <tenant-id>
```

For an explicitly approved migration-only target, use `release-check <tenant-id> --migration-only`. `releasePolicy` may be `{ "status": "ready" }` or a `held`/`migration-only` status with `owner`, `reason` and `exitCriteria`. With no release policy, only compatibility-free tenants remain eligible for ordinary releases. Active password authentication, direct integrations or legacy runner callbacks exclude ordinary batches, even with a `ready` label.

A migration-only release requires exactly one target, an explicit `migration-only` policy and a current entry in `migrationReviews` for each active `passwordAuth`, `directIntegrations` or `legacyRunnerCallbacks` exception. Each review records `owner`, `reason`, UTC ISO `reviewedAt`, `expiresAt` and `exitCriteria`; it must expire within 30 days of review and still be valid at each mutation. A held tenant cannot use this bypass. Review metadata represents an actual operator decision; do not generate placeholder approvals to make a check pass. To leave an exception, gather evidence with `pnpm tenant:exit-readiness -- <tenant-id>` and follow [compatibility-exit.md](compatibility-exit.md).

After approval, `pnpm release:tenants -- <tenant-id>` plans an ordinary release; adding `--migration-only` selects the single-target exception path. Planning builds and dry-runs without deploying; a deployment additionally uses `--deploy --backup-dir <absolute-private-directory>` and, for production, `--canary <observed-canary-id>`. Deploy (and `broker:deploy`) requires a clean worktree whose `HEAD` is reachable from the freshly fetched `origin/main` (`git merge-base --is-ancestor`; a detached `HEAD` at a reviewed main commit is fine, so later merges to `main` between canary and production do not invalidate the release), an encrypted backup key and authorized provider access. The ancestry check needs enough history to reach `HEAD` from `origin/main`; an unverifiable shallow checkout fails closed. A canary must already be deployed and observed on the exact release commit. No deployment command is a routine contributor check.

### Prebuilt runner image

By default every tenant deploy rebuilds `Dockerfile.repro`. To build it once per release commit, run (with `BUGSPRAY_OPERATIONS_DIR` set, Docker running and registry-capable Cloudflare credentials):

```sh
BUGSPRAY_CONTAINER_IMAGE="$(pnpm release:image -- <tenant-id> | tail -n 1)"
export BUGSPRAY_CONTAINER_IMAGE
```

The script applies the same clean/reachable-from-`origin/main` checkout rule, reads the tenant's `accountId`, and prints `registry.cloudflare.com/<account-id>/bugspray-repro:<full HEAD SHA>` as the last stdout line (progress goes to stderr). It lists the account registry read-only and only builds (`docker build`, `linux/amd64`, repository-root context, as `wrangler deploy` does) and pushes (`wrangler containers push`) when that tag is missing, so reruns and later tenants on the same account reuse it. When `BUGSPRAY_CONTAINER_IMAGE` is set, every tenant config render (`tenant:config`, `release:tenants`, migrate/check/backup) uses it as `containers[0].image` and fails closed unless it exactly matches that tenant's account and the current `HEAD`; an empty value is an error, not "unset". A batch spanning several Cloudflare accounts therefore needs one image (and one release invocation) per account. Unset keeps the Dockerfile build. Tags are immutable by convention only: never push a different image under a release SHA.

Configuration rendering does not establish resource ownership, live Access enforcement, current policy, migration completion, or launch eligibility. `tenant:check` and release planning also invoke build/Wrangler dry-run and may require Docker or authenticated provider reads; they are not substitutes for canary execution.

### Workers Builds candidate uploads

The reviewed infrastructure checkout is the source of tenant configuration. A hosted application build cannot read an operator's private workstation directory. A dashboard manifest value is only a transitional snapshot; reconcile it with the reviewed infrastructure revision and retire it after private CI takes over. Do not use the legacy dashboard production command for promotion; complete the infrastructure workflow cutover before merging changes that trigger it. For a non-production **Version command**, configure `BUGSPRAY_BUILD_TENANT_MANIFEST` in Workers Builds' build-only variables/secrets with the approved tenant manifest JSON from the private store, then use:

```sh
pnpm cloudflare:build-upload -- <tenant-id> <worker-name>
```

Store only resource claims and public metadata in that manifest, never data keys, provider credentials or private signing keys. The helper checks the explicit tenant and Worker identities, creates a permission-restricted temporary operations directory, renders through the normal tenant schema, and invokes `wrangler versions upload`. It removes the temporary manifest on success or failure and keeps the raw JSON out of child-process environments. Runtime secrets continue to be managed separately.

This command uploads a candidate version; it does not promote traffic, run migrations, change Access policy or update Container images. Keep production promotion on the reviewed release path with its backup, canary and migration-policy checks. During a transition, older branches without this helper still need their existing version-upload command until they adopt private build configuration.

Before a release:

1. Review the exact commit, private manifest, account/resource identities, release policy and compatibility exceptions. Check release eligibility before building or contacting providers.
2. Back up D1, R2, broker data and keys; rehearse restore into isolated resources. Review migration ordering and code/schema compatibility using the [upgrade guide](upgrading.md).
3. Build and check the exact Worker and runner image; apply reviewed migrations and deploy to a restricted non-customer canary only with operator authorization.
4. Exercise identity, role/token revocation, finding/artifact flows, optional integrations and runner health. Verify the served release/image identities and alert delivery, then observe the canary before production rollout.
5. Deploy a bounded tenant batch using the reviewed release path, stop at the first failure and retain release/backup records. Keep a schema-compatible rollback or forward-repair plan ready.

Access mode in a source manifest is desired configuration, not proof of a live cutover or working mailbox sign-in. A compatibility setting is not launch approval. Held tenants must remain excluded until their recorded exit evidence is reviewed; migration-only tenants need their explicit bounded release path rather than ordinary batches. No live provider state is certified by this guide.

## Authentication and integrations

Tenant owners sign in through the configured Access policy and must also hold membership in that tenant. Hosted protocol endpoints have narrowly scoped Access reachability rules; the Worker must still enforce OAuth, MCP tokens and artifact signatures. Preserve the claimed application/policy boundaries rather than bypassing the entire hostname.

Interactive MCP clients should use Settings-generated OAuth setup. Unattended clients use a tenant-bound, expiring, revocable token with only the `mcp` scope. The bootstrap `QA_SUITE_TOKEN` is for internal/legacy REST bridging, not a shared user token.

Provider applications and callback URLs must belong to the operator's own deployment. Broker callbacks use `/oauth/linear/callback`, `/oauth/slack/callback` and `/oauth/github/callback`; direct Node callbacks are listed in [configuration](configuration.md). Complete tenant selections in Settings. No integration is required to browse a local inbox.

Keep executable repros disabled until the [trust model](trust-model.md) is accepted. Containers are not a hostile-code security guarantee. Suite inventory/planning does not activate suite dispatch; see [CI handoff](suite-ci-handoff.md).

## Discovery browser capacity

Each hosted tenant admits at most three discovery browsers within its existing four-runner pool.
Additional discovery requests remain queued (up to 100 live requests); clients keep their returned
session ID and poll within their task deadline. Required PR replays retain priority on their profile.

Profiles with automatic sign-in create independent browser sessions. A fenced per-profile lease
serializes sign-in and context reopening, while each discovery owns its encrypted mutable state.
Runner callback tokens expire at the discovery's fixed hard deadline; idle/terminal owners cannot initialize contexts.
Discoveries never replace the profile's canonical saved session. Profiles with only a saved session
remain exclusive because Bugspray cannot establish independent logins for them. Providers that allow
only one active login per account still require separate test accounts.

Migration `0073_discovery_auth_contexts.sql`, the Worker callbacks and the runner image form one
protocol change. Drain active discovery browsers before promoting the matching Worker and image;
do not mix old runners with the new state-ownership contract. Terminal private state is deleted on
stop/expiry, with scheduled orphan cleanup for interrupted deletions.
