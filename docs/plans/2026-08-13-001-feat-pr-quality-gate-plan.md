---
title: Bugspray PR Quality Gate - Plan
type: feat
date: 2026-08-13
topic: pr-quality-gate
artifact_contract: ctx-unified-plan/v1
artifact_readiness: execution-ready
execution: code
repositories: [bugspray, snc-spa, infrastructure]
---

# Bugspray PR Quality Gate - Plan

## Goal Capsule

- **Objective:** Let an engineer trigger bugspray from a pull request, have it exercise the
  application paths the diff puts at risk, and report back to the PR with a deterministic
  pass/fail gate plus an advisory exploratory sweep.
- **Trigger:** A `bugspray` label or an `@bugspray` comment on the PR. Not every push.
- **Open blockers:** One, and it is cross-repo. Previews are unusable until W15 lands in the `api`
  repo — see
  [the API guard](#resolved-tenant-identity-and-the-api-guard-that-blocks-previews-anyway). The three
  Phase 0 spikes are resolved and none require infrastructure changes — see
  [Phase 0](#phase-0--verification-spikes-resolved).
- **Delivery status:** the work items below were built and reviewed, not merged. See
  [Post-Build Review](#post-build-review) before treating this plan as a description of working software.

---

## Architecture Decision: Two Tiers

The single most important decision in this plan. Exploratory agent QA is nondeterministic by
construction — the same sweep over the same commit finds different things on different runs. A
blocking gate built on that signal gets muted by the team within weeks, and once muted it is
worth nothing.

So the gate is split, and only one half can block:

| | **Blocking tier** | **Advisory tier** |
|---|---|---|
| What runs | Canonical repro scripts of existing findings whose route intersects the PR | Exploratory discovery sweep scoped to impacted routes |
| Determinism | Deterministic replay | Nondeterministic exploration |
| Output | GitHub Check Run: pass / fail | PR comment: video link + new findings |
| Can block merge | Yes (repo admin decides if required) | Never |

The blocking tier is the existing fix-verification path
([`startWorkerFixVerification`](../../apps/server/src/worker-app.ts#L3771)) widened from one
finding to a route set. It already accepts `pullRequestUrl`, `commitSha`, and `targetUrl` and
runs a Playwright script against that target in a disposable container. A `reproduced` outcome
on a finding that was previously `fixed` is a regression, and that is a defensible reason to
fail a check.

Report through a **Check Run**, not a bot PR review. A check gives a summary, annotations, and
a required/optional status the repo admin controls. A bot approval is noisier and cannot be
configured as a required gate.

---

## Evidence Delivery (Videos)

**GitHub cannot play a video posted through the API.** Inline `<video>` rendering only works
for assets on `github.com/user-attachments/`, and that upload path is browser-only — there is
no REST endpoint for it. This is a hard platform constraint, not a bugspray gap.

Compounding it, bugspray artifact URLs are HMAC-signed with a 5-minute TTL
([`ARTIFACT_DOWNLOAD_TTL_MS`](../../apps/server/src/access.ts#L10)) and the deployment sits
behind Cloudflare Access. A pasted artifact link would expire almost immediately, and GitHub's
Camo image proxy — which fetches server-side and unauthenticated — could never retrieve a
thumbnail either.

**Decision:** advisory comments link to the bugspray run and finding pages. Every reviewer is
already in the Cloudflare Access policy, so the link works today with zero new work. Inline
animated previews are explicitly deferred to W14.

---

## Phase 0 — Verification Spikes (Resolved)

All three unknowns were resolved by direct inspection of the running AWS environment on
2026-08-13. **None of them require an infrastructure change.** Phase 1 shrinks accordingly.

### W1. Smart-routing Lambda@Edge — RESOLVED, no change needed

Source lives at **`github.com/SynclyUS/smart-routing`** (a separate repo, deployed with the
Serverless Framework). It is Lambda@Edge, so it takes no environment variables — the environment
is baked into `dist/env.txt`, currently `dev-next`.

The routing rule, read from the deployed `v6` bundle:

1. Extract the subdomain from the `Host` header. `pr-1234.next.syncly-dev.net` yields
   `pr-1234.next`.
2. Because the env ends in `-next`, strip a trailing `.next` — leaving `pr-1234`.
3. Fetch `s3://syncly-dev-next-smart-routing/routing.json`, an array of
   `{"source","destination"}` objects, and find the entry whose `source` equals the subdomain.
4. **No match: pass the request through unchanged.** Verified live —
   `https://pr-9999.next.syncly-dev.net/` returns `403` today, while
   `https://syncly.next.syncly-dev.net/` returns `200`. An unregistered host fails closed rather
   than serving another tenant's app.
5. On a match, rewrite `request.uri` to `/${destination}${pathSuffix}`, where `pathSuffix` is the
   original URI, or `/index.html` when the URI contains no `.`. SPA deep links therefore resolve
   to the tenant's shell, which is exactly the behavior a preview needs.

**Consequence: registering a preview host is a data change, not a code or Terraform change.**
Appending one `{"source":"pr-1234","destination":"pr-1234"}` entry to `routing.json` is
sufficient. This removes the Lambda redeploy and its global replication wait from the plan
entirely.

### W2. Auth0 — RESOLVED, no change needed

[`getRuntimeRedirectUri`](../../../snc-spa/src/utils/authRedirects.js#L72-L79) rewrites the
configured redirect URI onto `window.location.origin`, keeping only the callback path. The
hardcoded `https://app.next.syncly-dev.net/callback` in `src/auth_config.dev-next.json` is
therefore *not* what gets sent — a preview host sends
`https://pr-1234.next.syncly-dev.net/callback`. Auth0 must accept it.

It already does. Probing the dev-next Auth0 application's `/authorize` endpoint:

| `redirect_uri` host | Result |
|---|---|
| `syncly.next.syncly-dev.net` | → `/u/login` (accepted) |
| `pr-9999.next.syncly-dev.net` | → `/u/login` (**accepted**) |
| `evil.example.com` | → `/error?error=unauthorized_client` (rejected) |

An existing `*.next.syncly-dev.net` wildcard covers preview hosts. The negative control confirms
the probe discriminates rather than always succeeding. This had to already be true — every
tenant onboarding mints a new subdomain, and none of them touch Auth0.

Note that `getConfiguredOnboardingOrigin` bounces a "no account found" user to a hardcoded
onboarding host. Irrelevant for a QA account that exists, but it means a preview cannot be used
to test the onboarding flow.

### W3. Wildcard DNS — RESOLVED, no change needed

`syncly-dev.net` is served by **Cloudflare** (`ursula.ns.cloudflare.com`), not by the Route53
hosted zone in the AWS account — that zone holds only its `NS` and `SOA` records and is
vestigial. Do not add preview DNS records there.

A wildcard already resolves arbitrary hosts:
`randomtest-abc123.next.syncly-dev.net` → `d2jyh84o853dse.cloudfront.net`, which is distribution
`E3QWH57ENCRPUL`, the `*.next.syncly-dev.net` SPA distribution. No DNS work is needed for
preview hosts.

---

## Phase 1 — Per-PR Preview Environment

There is currently nothing for a browser to point at.
[`snc-spa/.github/workflows/pr-build-main.yml`](../../../snc-spa/.github/workflows/pr-build-main.yml)
builds each PR and discards the artifact.
[`deploy-next.yml`](../../../snc-spa/.github/workflows/deploy-next.yml) hard-refuses any ref
that is not `main`. This phase is the largest piece of work in the plan and it is mostly not in
bugspray.

**The shape of the SPA makes this much cheaper than it looks.** Per
`devnotes/spa-stale-build-after-deploy.md`, the built SPA is three layers: a tiny `index.html`
shell, a content-hashed entry bundle, and content-hashed lazy chunks. Assets live in a
*separate* bucket and distribution (`syncly-dev-next-spa-assets`) and are addressed by content
hash — so PR assets cannot collide with `next` assets and can simply be added alongside them.
Only the shell needs to be per-PR. The shell is also already built per tenant
(`dist/${tenant}_index.html` → `s3://.../<tenant>/index.html`), so a preview shell is built for
one designated QA tenant and served from a per-PR key.

Phase 0 collapsed this phase. With DNS, TLS, Auth0, and the routing Lambda all already
accepting arbitrary preview hosts, a preview is four ordinary S3 operations. **No Terraform, no
Lambda redeploy, no DNS record, no Auth0 change.**

### Resolved: tenant identity, and the API guard that blocks previews anyway

**Tenant comes from user identity, not the hostname.** `snc-spa/src/state/modules/auth.js` reads
the Auth0 claim `https://syncly.us/tenant`; the API resolves it from `/userinfo` and caches it in
DynamoDB `user-tenants-next`. GraphQL is a single shared endpoint. No hostname-to-tenant
resolution exists anywhere. The `{{TENANT}}` substitution in `deploy-next.yml` is confirmed a
no-op — no such placeholder exists in the SPA — so every tenant's shell is byte-identical and a
preview needs no per-tenant build.

That should make previews work. **It doesn't**, because of a gate the original Phase 0 never
probed: `isTenantOriginMismatch` in `api/src/utils/requestGuards.ts`.

`TENANT_ORIGIN_PATTERN` is `^([a-z0-9-]+)(?:\.next)?\.(domains)$`, so
`pr-1234.next.syncly-dev.net` yields the slug `pr-1234`. That slug is not in
`SHARED_ORIGIN_SUBDOMAINS` (`app`, `syncly`, `auth`, `api`, `www`), so it is returned and then
compared against the token's tenant. They disagree, and **every authenticated request is
rejected**. The failure is worse than a plain error: the SPA routes the resulting
`NO_ACCOUNT_FOUND` to the onboarding origin, so a preview loads, logs in, then ejects the user.

**W15 (new, `api` repo): exempt `pr-<digits>` subdomains from the tenant/origin veto**, exactly
as shared app hosts are already exempt. This is a security control, so the match must be narrow
(digits only — a real tenant could be named `pr-something`), must be scoped away from production
domains, and must be scoped to the `.next` subdomain where previews actually deploy. Previews are
blocked until this ships. Open as `api` PR #5268; this is the plan's one open blocker.

Alternatives were considered and are worse. Naming the preview host after a real QA tenant
serializes previews to one at a time, because the routing Lambda maps subdomain to S3 prefix. A
nested host such as `pr-1234.syncly.next.syncly-dev.net` is not covered by the
`*.next.syncly-dev.net` wildcard certificate.

### W4. PR preview deploy workflow — `snc-spa`

New workflow, triggered by the `bugspray` label or an `@bugspray` comment (not on every push).

1. Build the SPA for the designated QA tenant.
2. Upload content-hashed assets to `syncly-dev-next-spa-assets`. They cannot collide with `next`
   assets because the filenames are content-derived.
3. Upload the shell to `s3://syncly-dev-next-spa/pr-<number>/index.html`.
4. Register the host by adding `{"source":"pr-<number>","destination":"pr-<number>"}` to
   `s3://syncly-dev-next-smart-routing/routing.json` — see W5 for how to do this safely.
5. Emit the preview URL and head commit SHA as workflow outputs.

Do **not** relax the `main`-only guard in `deploy-next.yml`. This is a separate workflow with its
own narrower permissions and its own AWS role, scoped to the `pr-*` prefix and `routing.json`.

- **Acceptance:** a labelled PR produces a reachable preview URL serving that PR's code, and an
  Auth0 login completes on it.

### W5. Safe concurrent registration of `routing.json` — `snc-spa` / `infrastructure`

**This is the one genuinely delicate piece of Phase 1**, and the live file proves the risk is
real rather than theoretical. `routing.json` is currently 78 entries in which `abccorp` appears
about 25 times and dozens of orphaned `integrationtest<epoch>` entries have accumulated. That is
the signature of an unsynchronized read-modify-write with no dedup, run once per tenant
onboarding. The Lambda takes the first match, so duplicates are functionally harmless — the file
just grows without bound.

Two consequences for this plan:

- **Concurrency.** Two PRs registering previews at the same time will clobber each other under
  the existing pattern. The workflow needs an atomic update — S3 conditional writes on ETag with
  retry, or a small dedicated writer — rather than copying the current append-and-hope approach.
- **Cost and latency.** The Lambda fetches `routing.json` from S3 on *every viewer request* with
  no memoization. An unbounded file makes every request to every tenant slower. Registering a
  preview per PR accelerates growth, so W6 cleanup is not optional hygiene — it is load-bearing.

Deduplicating the existing file and adding cleanup for orphaned `integrationtest*` entries is
adjacent work this plan does not own, but it should be raised with whoever owns tenant
onboarding. It is the same orphaned-test-tenant problem that affects the tenants table.

- **Acceptance:** two preview registrations racing in CI both survive; a preview registration
  never drops an existing tenant entry.

### W6. Preview lifecycle and cleanup — `snc-spa`

On PR close or merge, delete the `pr-<number>/` prefix from the SPA bucket **and** remove the
entry from `routing.json` using the same atomic update path as W5.

- **Acceptance:** closing a PR removes its preview objects and its routing entry; the host
  returns to serving `403`.

### Scope note: backend changes

A PR touching `api/` needs a backend, which this phase does not provide. Phase 1 covers
frontend-only PRs. The gate must **detect** a PR that touches backend code and report a neutral
"not covered" check rather than a false pass — that detection is W10.

Pointing a preview frontend at the shared `next` backend also means state-changing tests mutate
an environment other people are using. The exploratory sweep's existing restore-state discipline
([`docs/cloud-agent-instructions.md`](../cloud-agent-instructions.md)) applies unchanged and must
be carried into the PR sweep prompt.

---

## Phase 2 — Bugspray PR Gate Service

All work in `bugspray`.

### W7. GitHub webhook receiver

Bugspray's GitHub integration is currently outbound-only — there is no webhook endpoint
anywhere in the codebase, and PR state is read by polling
([`getGitHubPullRequestStatus`](../../apps/server/src/github-app.ts#L114)).

- Add a signature-verified webhook endpoint for `pull_request` (labeled), `issue_comment`
  (created), and `pull_request.closed`.
- Reject unverified payloads; log every attempt the way ingestion events are logged.
- **Acceptance:** labelling a PR reaches bugspray with a verified payload.

### W8. Check Run creation

`createInstallationToken` currently requests `permissions: { issues: "write" }`
([`github-app.ts:145`](../../apps/server/src/github-app.ts#L145)).

- Add `checks: write` and request it only for the gate's token, not the issue-creation path.
- Create a check run on trigger, update it to in-progress, and complete it with a conclusion and
  a summary.
- **Acceptance:** a labelled PR shows a bugspray check that transitions through its states.

### W9. PR run record and migration

New `pr_runs` table (migration `0019_pr_runs.sql`, following the existing numbering) linking a
PR number, head SHA, preview URL, check run ID, impacted routes, and the repro runs and findings
produced.

- **Acceptance:** a triggered run is queryable and visible in the bugspray UI.

---

## Phase 3 — Impact Analysis

### W10. Diff to impacted routes — `bugspray`

[`snc-spa/src/router/routes.ts`](../../../snc-spa/src/router/routes.ts) declares 76 lazy routes
as `path` + `component: () => import(...)` pairs. That makes static mapping tractable and
deterministic:

- Parse `routes.ts` for path-to-component-file pairs.
- Build a reverse import graph from the PR's changed files up to those component entrypoints.
- Weight the resulting routes by finding history — bugspray already stores each finding's `url`,
  so a touched route with prior findings deserves more of the sweep budget.
- Detect changed files that are **not** reachable from any route (backend, build config) and
  mark the run "not covered" rather than passing it.
- **Acceptance:** given a known PR diff, the tool returns a justified route list; a backend-only
  diff returns "not covered".

Feed this list to the agent as grounding. Do not ask an agent to infer impacted routes from the
raw diff alone.

### W11. Regression replay selection — `bugspray`

Select findings whose `url` intersects the impacted routes and that have a canonical repro
script, then run each against the preview URL through the existing fix-verification machinery.

- A previously `fixed` finding returning `reproduced` fails the check.
- A finding with no canonical script is reported as uncovered, never as a pass.
- **Acceptance:** a PR that reintroduces a known bug fails its check with the finding linked.

---

## Phase 4 — Advisory Exploratory Sweep

### W12. PR-scoped sweep prompt — `bugspray`

Adapt [`docs/cloud-agent-instructions.md`](../cloud-agent-instructions.md) into a PR-scoped
variant: same evidence and verification discipline, but coverage is directed by the W10 route
list instead of rotating areas, and the sweep is time-boxed harder because a reviewer is waiting.

- New findings are tagged with the PR number and land in the normal inbox.
- **Acceptance:** a sweep produces findings scoped to impacted routes.

### W13. Advisory PR comment — `bugspray`

One comment, updated in place on re-trigger rather than appended.

- Impacted routes, what was replayed, what was explored.
- Links to the bugspray run page and any new findings — see
  [Evidence Delivery](#evidence-delivery-videos) for why these are links and not embeds.
- **Acceptance:** re-triggering updates the existing comment.

### Auth profile origin — `bugspray` (resolved)

Discovery restricts exploration to the auth profile's application origin, so the existing
"Syncly next test user" profile does not match a `pr-<number>` host. **This was easy to miss and
blocks every authenticated sweep.**

Resolved by a per-session origin override that the authentication profile allowlists, rather than
by a permanently widened profile or a per-run profile — both of which were considered and rejected.
Built in PR #206; the allowlist grammar is still being tightened after review. Rationale, the
enforcement points it has to stay consistent with, and current status are in
`docs/pr-gate-auth-profile-origin.md`, which lands with W12 — referenced by path rather than by
link, since it arrives on a different branch.

The gate must pass the preview URL as `applicationUrl` when it starts the sweep's discovery session.
Omitting it is not an error — the session falls back to the profile's own origin and sweeps the
shared tenant build.

### Queue capacity

`wrangler.jsonc` sets `max_concurrency: 1` on the repro queue against `max_instances: 5`
containers, and discovery sessions are capped independently. Per-push triggering would jam this
immediately — which is the real reason the trigger is a label rather than a push. Confirm
capacity before enabling the gate on more than one repository.

---

## Post-Build Review

The work items above were built as PRs #204–#207 and reviewed adversarially before any of them
merged. The review confirmed more than 40 defects across them. That is recorded here so a later
reader does not mistake a tidy plan for a tidy delivery: the plan was executable, and executing it
still produced a lot of wrong code.

The class that mattered was **a blocking check that could be turned green by re-running it.** A gate
whose red state does not survive a re-run is not a gate. The cheapest response to a failure becomes
pressing the button again, and the signal disappears without anyone deciding to discard it. The
[architecture decision](#architecture-decision-two-tiers) above argues at length that a
nondeterministic signal must never block; what it did not anticipate is that a deterministic signal
can be made nondeterministic by its own retry path.

Consequences for anyone extending this plan:

- **Re-run semantics belong in the acceptance criteria.** Every work item that produces a pass/fail
  verdict needs to state what a second run against the same commit must produce, and what happens to
  the previous verdict. None of the acceptance criteria above say this.
- **Documentation drifted the same way the code did.** Several documents stated planned behavior in
  the present tense and kept stating it after the behavior shipped, changed, or moved — including
  this plan, which claimed no open blockers while two other sections named one. A claim about what
  the system does needs a branch or a date attached, or it quietly becomes false.

## Non-Goals

- Blocking on exploratory findings. Deliberate, permanent — see the architecture decision.
- Backend PR coverage. Detected and reported as uncovered, not silently passed.
- Inline video playback in PR comments. Blocked by GitHub, not by bugspray.
- Per-push triggering.
- Repositories other than `snc-spa` in the first iteration.

## Deferred

### W14. Public artifact share tokens — `bugspray`

Long-lived, unguessable, revocable artifact URLs that bypass Cloudflare Access, enabling an
inline GIF thumbnail fetched by GitHub's Camo proxy. Only worth doing if the team finds the
link-out genuinely insufficient. Note this deliberately puts QA evidence on a public URL, which
needs its own security review.

## Risks

- **Previews are blocked until W15 ships in the `api` repo** (PR #5268, open). Understood and
  scoped, but it is a genuine cross-repo dependency on a security-sensitive guard, and it is the
  critical path for the whole advisory tier. It is also coupled in a way neither repo tests: the
  preview workflow reads its domain from a repository variable while the API guard hardcodes its
  domain list, so changing the variable silently stops the exemption applying.
- **CI holds administrative AWS credentials.** The `github-role` assumed by GitHub Actions has
  `AdministratorAccess` on account 248119505362, and its trust policy accepts
  `repo:SynclyUS/*:environment:*` — any repository in the organisation. This is pre-existing and
  not caused by this work, but the preview workflow executes pull-request head code in a job that
  can assume it, which materially widens the blast radius. The preview PR guards itself (fork PRs
  refused, triggering user must have write access, SHA pinned); a role scoped to the preview
  prefixes is the durable fix and is proposed separately.
- **The preview S3 bucket has versioning disabled**, so a bad `routing.json` write is not
  recoverable. This raises the stakes on the atomic-write requirement in W5 from "correctness" to
  "no undo".
- **`routing.json` is a shared mutable file with a demonstrated history of unsafe writes.** This
  is now the largest technical risk in Phase 1. A careless preview registration can break SPA
  routing for every dev-next tenant at once. Treat the atomic-write requirement in W5 as
  mandatory, and test the failure path before enabling the workflow.
- **Cross-repo ownership.** The routing Lambda lives in `github.com/SynclyUS/smart-routing`,
  outside this workspace. Phase 1 as written needs no change there, but anything that later does
  requires a Serverless deploy and Lambda@Edge global replication.
- **Shared backend state.** Preview frontends talk to the shared `next` backend; sweep discipline
  is the only thing preventing test runs from disturbing other users.
- **Onboarding flow is untestable on a preview.** `getConfiguredOnboardingOrigin` bounces
  accountless users to a hardcoded host, so previews cannot cover that path.
- **Signal trust.** If the advisory tier is noisy, engineers will stop reading it. Track the
  false-positive rate on PR-tagged findings from the first week and tighten the sweep prompt
  before widening the rollout.
