# Tenant isolation architecture

Status: accepted

Owner: bugspray engineering

Last updated: 2026-07-15

Repository implementation: the core repository support for phases 1 through 4 is implemented. The launch checkpoints still require disposable and production infrastructure validation. Cloudflare Access policies, provider app registrations, broker resources, canary resources, tenant resources, secrets, R2 backup storage, and restore drills require intentional operator provisioning; this change does not mutate production.

## Goal

Run bugspray for Syncly, ABC Corp, Acme, and future customers without allowing one tenant's users, agents, findings, artifacts, authentication state, repro jobs, or integration credentials to reach another tenant.

The result must keep the customer setup simple: bugspray engineering provisions a tenant once, then the tenant's administrators connect Slack, GitHub, and other integrations from that tenant's Settings page.

## Constraints and success criteria

- Existing Syncly findings and artifacts must remain in place.
- Every tenant uses the same reviewed application build.
- A tenant is identified by deployment configuration, never by a request header or caller-supplied database key.
- Customer data and credentials are not stored in a shared application database.
- A credential issued for tenant A cannot authorize any tenant B endpoint.
- A deployment, migration, restore, suspension, or repro failure for one tenant does not affect another.
- Production has no alternate `workers.dev` or preview URL that bypasses the tenant domain or Cloudflare Access.
- Provisioning and releases are repeatable, reviewable, and fail closed.

## Architectural drivers

1. Security and recoverability are more important than minimizing the number of Cloudflare resources.
2. The first external tenants arrive before a custom SaaS control plane would repay its complexity.
3. D1 is naturally suited to database-per-tenant isolation, while the existing application already uses one D1 binding and one settings row.
4. Repro scripts are trusted tenant code, but must never receive application, integration, or control-plane secrets.
5. Provider app registrations may be shared; provider installations and selected destinations must remain tenant-local.

## Options considered

### Shared tables with `tenant_id`

One Worker and one database would be operationally compact, but every query, object key, queue message, cache key, and authorization check would become a cross-tenant security boundary. A single missing predicate could expose customer data. Rejected.

### One routing Worker with dynamically selected databases

A shared edge could route requests to tenant-specific databases. This reduces Worker count but keeps tenant routing in the request path and does not isolate queues, buckets, secrets, or deployments without more infrastructure. Reconsider only when Cloudflare Worker limits make deployment-per-tenant materially painful.

### One data-plane deployment per tenant

Each tenant receives a dedicated Worker, D1 database, private R2 bucket, Queue, Container/Durable Object namespace, secrets, and hostname. The deployment binding is the tenant boundary, so application tables do not need `tenant_id`. This matches the current application and has the smallest cross-tenant blast radius. Selected.

## Target architecture

### Control plane

The initial control plane is the reviewed `bugspray/` manifest directory in the private Syncly infrastructure repository plus the generic tenant CLI in this application repository. Operators select a separate infrastructure checkout with `BUGSPRAY_OPERATIONS_DIR`; personal folders are working/recovery copies, not the team source of truth. It stores only non-secret provisioning metadata:

- immutable tenant ID and display name;
- Cloudflare account ID and public hostname;
- Worker, D1, R2, and Queue resource names and IDs;
- Cloudflare Access issuer and audience metadata;
- release evidence recorded by the deployment workflow, with the deployed Git SHA exposed by health checks and migration state retained in each tenant D1 database.

Secrets remain in Cloudflare Worker secrets. Customer findings, artifacts, authentication profiles, integration installations, and OAuth tokens never enter the control plane.

The private infrastructure repository owns configuration review and release orchestration; credentials and recovery material remain in managed secret storage. Public application builds and contributor setup must not need private infrastructure access.

This Git-backed control plane is deliberate for the first tenants: it is auditable, has review and rollback, and avoids creating a privileged web service before it is needed. Replace it with a dedicated control-plane service when self-service tenant creation or the tenant count makes repository-managed manifests a measurable bottleneck. The manifest format remains that service's import/export contract.

### Tenant data plane

Every tenant deployment owns:

- one exact hostname, such as `syncly.bugspray.io` or `abccorp.bugspray.io`;
- one Worker with `workers.dev` and version preview URLs disabled;
- one D1 database containing findings, settings, memberships, integration installations, audit events, and repro state;
- one private R2 bucket containing findings, repro outputs, and encrypted browser authentication state;
- one Queue and one Container/Durable Object namespace for repro work;
- a unique data-encryption key, agent/service credentials, and broker credential;
- tenant-specific Cloudflare Access policy and audience, plus narrowly scoped public protocol applications for OAuth metadata, registration, token exchange, authenticated MCP transport, and signed artifact redemption within the MCP namespace.

No application table has a `tenant_id`. The Worker bindings and immutable `BUGSPRAY_TENANT_ID` define the boundary. This removes an entire class of forgotten-filter bugs.

### Human identity and authorization

Hosted deployments use Cloudflare Access backed by the customer's or bugspray's OIDC identity provider. The Worker validates the Access JWT issuer, audience, signature, and lifetime before trusting the identity. More-specific Access applications bypass the human login gate only for `/.well-known/*`, `/oauth/register`, `/oauth/token`, and `/mcp`, because an OAuth client must reach those routes before it has a human session. The `/mcp` namespace includes `/mcp/artifacts/*`, where MCP clients redeem artifact-bound signatures that expire after five minutes. The Worker independently authenticates and authorizes the MCP transport, OAuth grants, and signed artifact request; authorization and consent routes remain covered by the tenant's human Access policy.

Application roles are:

- `owner`: membership, credentials, integrations, destructive settings, and all reviewer actions;
- `admin`: integrations, settings, repro execution, and all reviewer actions;
- `reviewer`: read, triage, and external issue creation;
- `read_only`: view findings and artifacts.

The initial owner is explicitly bootstrapped during provisioning. Additional membership changes are tenant-local and audited. Password authentication remains a local-development and migration fallback only; new external tenants must not launch with a shared administrator password.

### Agent and service identity

Each tenant issues independent, named service credentials. Only a hash is stored. Credentials are revocable, can expire, and carry the minimum scopes needed by the MCP/API client. A credential is checked only inside its tenant's deployment and cannot select another tenant.

The legacy `QA_SUITE_TOKEN` remains only as a per-deployment bootstrap credential while managed service credentials are rolled out. It must be unique per tenant and rotated after bootstrap.

Interactive MCP clients use `mcp.bugspray.io` as a tenant-neutral OAuth 2.1 authorization server and transport front door. Dynamic client registrations, short-lived authorization requests and codes, hashed one-hour access tokens, and hashed rotating 30-day refresh tokens live in the broker control database, and every grant is bound to one registered tenant before tenant sign-in. Authorization requires S256 PKCE plus explicit consent from a signed-in member inside that tenant's deployment. The gateway ignores caller-selected tenant headers, resolves the destination only from the token grant, and sends a short-lived broker-signed assertion to that tenant's exact registered origin. The tenant verifies the assertion audience, tenant, and request hash, then re-resolves the member's current tenant role and applies the same API role matrix. Cross-tenant assertions and removed memberships fail closed. Unattended agents continue to use a tenant-local managed service credential with only the `mcp` scope.

### Integrations

Linear and Slack workspaces, GitHub installations, selected teams/repositories/channels, OAuth tokens, and future integrations are tenant-local records encrypted with that tenant's data key.

Global provider credentials are not copied into every tenant data plane. A minimal integration broker at `integrations.bugspray.io` owns the Linear and Slack client secrets and GitHub App private key, binds an OAuth transaction to one tenant and initiating user, rejects replay, and delivers or performs only the operation authorized for that tenant. The broker stores no findings or artifacts. Linear and Slack tokens remain encrypted for the tenant data plane; Linear refreshes and GitHub installation-token creation use the broker so global secrets never enter a tenant Worker.

Until that broker is deployed, external tenants must use tenant-specific provider app registrations. Reusing the global GitHub private key across tenant Workers is not an acceptable launch state.

### Repro execution

Each Queue and Container namespace belongs to one tenant. Queue messages and callback tokens include the immutable tenant ID and are rejected on mismatch. Callback tokens are single-use, short-lived, and limited to one job.

Containers receive only the job ID, tenant callback URL, callback token, and optional Cloudflare Access service-token headers. They receive no D1, R2, integration, encryption, or control-plane secrets. Uploaded scripts retain outbound network access and are treated as trusted tenant code until an explicit egress sandbox is introduced.

### Provisioning

`pnpm tenant:create -- <slug> <name> <hostname> <cloudflare-account-id> [canary|production]` creates a manifest and the isolated resource set. Provisioning is idempotent and resumable:

1. validate the slug, hostname, account, and absence of overlapping resources;
2. create or discover the tenant D1 database, R2 bucket, and Queue;
3. render the tenant-specific Wrangler configuration;
4. collect unique secrets without printing or committing them;
5. apply migrations and deploy the reviewed build;
6. configure the exact custom domain with alternate public URLs disabled;
7. require Cloudflare Access before activation;
8. run health, authentication, ingestion, artifact, integration, and repro smoke checks;
9. mark the tenant active only after every required check succeeds.

Partial runs preserve the manifest and can resume. Provisioning never deletes an existing resource automatically.

### Releases and migrations

- Pull requests build and test locally or against disposable non-customer resources.
- A release builds one commit, deploys it to a non-customer canary, then Syncly, then bounded tenant batches.
- The control plane records the code version and latest migration for every tenant.
- D1 migrations are forward-only, tracked, and backward compatible for the rollout window.
- Each tenant receives a recovery bookmark or export before destructive migration work.
- A failed tenant stops its rollout batch without rolling other tenants forward.

Syncly migrates in place by binding its existing D1, R2, and Queue to the Syncly manifest. No customer-data copy is required.

### Backup, restore, suspension, and deletion

- Use D1 Time Travel for the immediate recovery window plus encrypted long-retention exports.
- Configure per-tenant R2 retention/backup and test restores into non-production resource names.
- Preserve each tenant's data key with its backup set.
- Suspension fail-closes the tenant Worker and broker access without deleting data or keys; operators also deny the Cloudflare Access policy when the suspension is administrative.
- Offboarding follows an audited sequence: suspend, export if required, wait for the retention period, destroy keys, then delete tenant resources.

## Mandatory isolation tests

Before an external tenant launches, automated checks must prove:

- tenant A's Access JWT and service credentials fail against tenant B;
- finding, artifact, authentication-state, upload, and repro IDs from A return no data from B;
- OAuth state cannot be replayed or reassigned to another tenant;
- a universal MCP token cannot be redirected with a caller-supplied tenant header, and its signed assertion fails at every other tenant;
- Queue messages and runner callbacks fail on tenant mismatch;
- Linear and Slack workspaces and GitHub installations cannot be selected across tenants;
- secrets and provider tokens are absent from APIs, logs, manifests, and artifacts;
- deploying, restoring, suspending, or failing one tenant leaves the others healthy.

## Delivery phases and checkpoints

### Phase 1: isolated deployment substrate

- tenant manifests and deterministic Wrangler configuration;
- idempotent resource provisioning and per-tenant migration/deploy commands;
- immutable runtime tenant binding;
- exact-host enforcement, disabled `workers.dev`, and disabled preview URLs;
- tenant-bound Queue jobs and callbacks;
- Syncly manifest bound to existing resources.

Checkpoint: a disposable second tenant can be provisioned, receives independent D1/R2/Queue/Worker resources, and cannot read a seeded Syncly object or job.

### Phase 2: per-person and per-agent authorization

- validated Cloudflare Access identity;
- tenant-local memberships and roles;
- hashed, scoped, revocable service credentials;
- audit records for security-sensitive mutations.

Checkpoint: the cross-tenant identity matrix and role matrix pass; the shared production administrator password is disabled.

### Phase 3: shared integration broker

- brokered Slack OAuth and GitHub App operations;
- tenant/user-bound, single-use OAuth transactions;
- no global provider private key in a tenant data plane.

Checkpoint: two independent Slack workspaces and GitHub installations connect through one distributed app without either tenant observing the other's installation or destination.

### Phase 4: release and recovery automation

- canary and batched tenant deploys;
- per-tenant version/migration inventory;
- encrypted database exports, documented isolated restore drills, fail-closed suspension, and a reviewed manual deletion runbook.

Checkpoint: restore and rollback exercises affect only the selected tenant.

### Phase 5: scale trigger

Evaluate Workers for Platforms or a dedicated control-plane service before ordinary Worker, route, or operational limits become a constraint. Preserve the deployment-bound data model so this is a routing and release change, not a customer-data rewrite.

## Risks and dependencies

- Cloudflare Access applications and identity-provider policy must be configured before external launch.
- The integration broker needs its own threat model, signing/encryption keys, and recovery procedure.
- Provider distribution approval and redirect URL policy can delay Slack/GitHub rollout.
- D1 limits and Worker account limits must be monitored as tenant count and data volume grow.
- Trusted repro scripts can reach the public internet; customers requiring hostile-code isolation need a separate egress-controlled runner tier.

## References

- [Cloudflare D1 limits](https://developers.cloudflare.com/d1/platform/limits/)
- [Cloudflare D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)
- [Cloudflare Access JWT validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
- [Cloudflare Worker limits](https://developers.cloudflare.com/workers/platform/limits/)
- [Cloudflare Workers for Platforms isolation](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/reference/worker-isolation/)
- [Slack app distribution](https://api.slack.com/docs/slack-apps-mgmt)
