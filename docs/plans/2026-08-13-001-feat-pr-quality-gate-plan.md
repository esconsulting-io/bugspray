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
- **Open blockers:** Three infrastructure unknowns, resolved in Phase 0 before any preview work
  is designed. See [Phase 0](#phase-0--verification-spikes).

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

## Phase 0 — Verification Spikes

These three unknowns block accurate design of Phase 1. None involve writing product code. Run
them first, in parallel, and record findings in this document before Phase 1 begins.

### W1. Locate and read the smart-routing Lambda@Edge — `infrastructure`

`infrastructure/dev-next/cloudfront.tf:39` attaches
`smart-routing-dev-next-routing:6` as a `viewer-request` handler on the `*.next.syncly-dev.net`
distribution. **Its source is not in any repository in this workspace** —
[`devnotes/spa-stale-build-after-deploy.md:384-391`](../../../devnotes/spa-stale-build-after-deploy.md)
records a previous attempt to confirm its behavior that had to ship around the unknown.

- Find where the function is authored and deployed (check AWS Lambda console, other AWS accounts,
  or a repo outside this workspace).
- Determine exactly how it maps hostname to S3 key prefix, and what it does with a hostname that
  is not a known tenant. The devnote suggests an allowlist with a fall-through to bucket root.
- **Acceptance:** this document is updated with the function's source location and its
  host-to-prefix rule, stated as fact rather than inference.

### W2. Confirm Auth0 and API will accept a new hostname — `api` / Auth0 tenant

A preview host such as `pr-1234.next.syncly-dev.net` is a new origin. Authenticated QA is the
entire point of the gate, so if Auth0 rejects the callback the preview is useless.

- Check whether the Auth0 dev-next application's allowed callback URLs, logout URLs, and web
  origins accept a wildcard subdomain, or whether each host must be enumerated.
- Check whether the dev-next API's CORS configuration would accept the new origin.
- **Acceptance:** a written yes/no on each, and if wildcards are unsupported, the concrete
  mechanism for registering preview hosts.

### W3. Confirm wildcard DNS — `infrastructure`

`aliases = ["*.next.syncly-dev.net"]` and the wildcard ACM cert
(`infrastructure/dev-next/certificates.tf:2`) are both in place, but confirm a wildcard Route53
record actually resolves arbitrary new subdomains to the distribution.

- **Acceptance:** confirmed record, or the DNS change required.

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

### W4. PR preview deploy workflow — `snc-spa`

New workflow, triggered by the `bugspray` label or an `@bugspray` comment (not on every push).

- Build the SPA for the designated QA tenant.
- Upload content-hashed assets to the existing assets bucket.
- Upload the shell to `s3://syncly-dev-next-spa/pr-<number>/index.html`.
- Emit the preview URL and the head commit SHA as workflow outputs.
- Do **not** relax the `main`-only guard in `deploy-next.yml`; this is a separate workflow with
  its own narrower permissions.
- **Depends on:** W1 (key layout must match what the router expects).
- **Acceptance:** a labelled PR produces a reachable preview URL serving that PR's code.

### W5. Preview host routing — `infrastructure`

Teach the smart-routing Lambda@Edge to map `pr-<number>.next.syncly-dev.net` to the
`pr-<number>/` S3 prefix.

- **Depends on:** W1. If the function turns out to live outside this workspace, this work item
  moves to whichever repo owns it and this plan is updated to say so.
- If W2 found that Auth0 needs hosts enumerated, add the registration step here.
- **Acceptance:** the preview URL loads the PR's SPA and completes an Auth0 login.

### W6. Preview lifecycle and cleanup — `snc-spa`

Preview shells accumulate. Delete the `pr-<number>/` prefix when the PR closes or merges.

- **Acceptance:** closing a PR removes its preview objects.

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
([`getGitHubPullRequestStatus`](../../apps/server/src/github-app.ts#L112)).

- Add a signature-verified webhook endpoint for `pull_request` (labeled), `issue_comment`
  (created), and `pull_request.closed`.
- Reject unverified payloads; log every attempt the way ingestion events are logged.
- **Acceptance:** labelling a PR reaches bugspray with a verified payload.

### W8. Check Run creation

`createInstallationToken` currently requests `permissions: { issues: "write" }`
([`github-app.ts:137`](../../apps/server/src/github-app.ts#L137)).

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

### Auth profile origin — `bugspray`

Discovery restricts exploration to the auth profile's application origin, so the existing
"Syncly next test user" profile will not match a `pr-<number>` host. Either the profile accepts a
host pattern or the gate provisions a per-run profile. **This is easy to miss and blocks every
authenticated sweep** — resolve it as part of W12.

### Queue capacity

`wrangler.jsonc` sets `max_concurrency: 1` on the repro queue against `max_instances: 5`
containers, and discovery sessions are capped independently. Per-push triggering would jam this
immediately — which is the real reason the trigger is a label rather than a push. Confirm
capacity before enabling the gate on more than one repository.

---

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

- **W1 is a genuine unknown.** The routing function's source is not in this workspace and a
  previous investigation could not confirm its behavior. If it turns out to be unowned or
  undeployable, Phase 1 needs a different preview mechanism and this plan changes materially.
- **Auth0 wildcard support** (W2) may force per-PR host registration, adding a moving part to
  every preview.
- **Shared backend state.** Preview frontends talk to the shared `next` backend; sweep discipline
  is the only thing preventing test runs from disturbing other users.
- **Signal trust.** If the advisory tier is noisy, engineers will stop reading it. Track the
  false-positive rate on PR-tagged findings from the first week and tighten the sweep prompt
  before widening the rollout.
