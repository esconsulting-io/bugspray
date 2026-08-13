# Preview origins for discovery sessions

**Status: implemented, and still being reworked.** The design this document recommended — a per-session
application origin override, allowlisted by the authentication profile — was built in
[PR #206](https://github.com/SynclyUS/bugspray/pull/206) (`feat/pr-gate-preview-origin`). That branch is
open and not yet merged to `main`, and review has since reopened the shape of the allowlist. Treat the
mechanism below as settled and the exact syntax as not settled; read the branch before relying on any
specific pattern string. It accompanies the [PR-scoped sweep prompt](pr-sweep-agent-instructions.md) and
resolves the blocker raised under W12 of the PR quality gate plan
(`docs/plans/2026-08-13-001-feat-pr-quality-gate-plan.md`, which lands separately — deliberately
referenced by path rather than by link so this document does not carry a dangling link).

### What is settled

- A discovery session may be scoped to one application origin chosen per session, supplied as an optional
  `applicationUrl` on `POST /api/discovery-sessions` and on the `start_authenticated_discovery` MCP tool.
- Permission to use an override comes from the authentication profile, not from the caller. A profile
  that has no configured preview origins rejects every override, which is the default.
- The override *replaces* the profile's origin for that session rather than adding to it, so the runner
  still enforces exactly one application origin and needed no change.
- Omitting `applicationUrl` is not an error. The session falls back to the profile's own origin — which
  is why the sweep prompt makes passing it mandatory and checks the origin on the first snapshot.

### What is still moving

- **The pattern grammar.** Review found that an allowlist entry could be written broadly enough to reach
  other tenants on the shared dev host and the identity provider host, so the accepted syntax is being
  narrowed. Any specific pattern example is likely to be stale.
- **State write-back handling.** The intent is fixed — a session on a preview host must not leave
  preview-scoped state accumulating on a shared profile — but which entries are dropped, and how cookies
  are treated as distinct from origin-scoped storage, is being revised alongside the grammar.
- **The migration number**, which has already moved once to stay clear of the sibling PR gate branches.

The rest of this document is the investigation that produced the design. It is retained because the
constraints it establishes — where the origin is enforced, and why the auth state is portable — are
properties of the surrounding system rather than of the implementation, and they are what a future change
here has to stay consistent with.

## The problem this solved

A discovery session is pinned to one application origin, derived from the selected authentication
profile. The existing "Syncly next test user" profile verifies against `https://syncly.next.syncly-dev.net`,
so its sessions could only ever browse that host. A preview at `https://pr-1234.next.syncly-dev.net` is a
different origin. **Every authenticated PR sweep would fail, or worse, silently sweep the shared tenant
build instead of the PR's build.**

## Exactly where the constraint is enforced

The origin is bound in one place on the server and enforced in four places in the runner. Symbol names
are used rather than line numbers because this code is under active change across several branches.

### Server: the single binding

In `apps/server/src/worker-app.ts`, the discovery branch of `GET /api/internal/repro-runs/:id/bundle`
hands the runner an `allowedOrigin`. Before the change it was derived from the profile's `verify_url` and
from nothing else:

```ts
const verifyUrl = String(profileRow.verify_url);
return res.json({
  mode: "discovery",
  storageState,
  loginUrl: String(profileRow.login_url),
  verifyUrl,
  allowedOrigin: new URL(verifyUrl).origin,
  automaticReauth
});
```

Everything downstream follows from that binding. It now prefers the session's own origin when one was
recorded and falls back to the profile's origin otherwise — a fallback that is invisible to the caller,
and the reason the sweep prompt treats a missing `applicationUrl` as its most damaging mistake.

Supporting facts, verified against `main` and against `feat/pr-gate-preview-origin`:

- `startDiscoverySession` in `apps/server/src/worker-app.ts` originally accepted only `profileId` and
  `sourceRunId`; `start_authenticated_discovery` in `apps/server/src/mcp.ts` exposed the same two fields.
  There was no target-URL parameter, so no caller could influence the origin.
- `auth_profiles` (`migrations/0001_initial.sql`) stores `login_url` and `verify_url` as plain columns.
  There was no pattern column. `automatic_reauth_origins`
  (`migrations/0009_automatic_profile_reauthentication.sql`) exists but widens only the *sign-in* hop,
  not application navigation.
- **There is no route that updates `login_url` or `verify_url` on an existing profile.** The auth-profile
  routes are create, configure and clear automatic reauth, delete, upload storage state, validate, and —
  new on the branch — configure preview origins. "Just repoint the existing profile" was never an
  available move.
- **`validateWorkerAuthSelection` (`apps/server/src/worker-app.ts`) is not the enforcement point.** It
  checks the `requiresAuth`/`authProfileId` pairing, that the profile exists, and that its status is
  `ready`. Origin never appears in it. It gates finding submission and repro runs, not discovery scope.

### Runner: four enforcement points

All in `apps/repro-runner/src/index.ts`, and **all unchanged by the implementation** — the branch touches
no file under `apps/repro-runner/`.

1. `parseBundle`, discovery branch: rejects the bundle outright unless
   `discoveryNavigationAllowed(verifyUrl, allowedOrigin)` — `verifyUrl must use allowedOrigin.`
2. `runDiscoveryServer`'s request interceptor: aborts any top-level navigation request outside the
   allowed set with `blockedbyclient`. During the sign-in window only, the set widens to `signInOrigins`
   (allowed origin + login origin + `automaticReauth.allowedOrigins`).
3. `ensureAllowedPage`: throws `Browser navigation left the allowed origin ...`. It runs on context open
   and on every snapshot, so a drifted page fails the next tool call.
4. The `navigate` action: rejects any URL outside `allowedOrigin`. Note this check uses the bare
   `allowedOrigin`, not `signInOrigins`.

`discoveryNavigationAllowed` already accepts `string | string[]`, so the runner could have taken a set
without modification. It was not asked to: replacing the single origin turned out to be the cheaper move.

### What is *not* affected

The blocking regression-replay tier (W11) already works against a preview. Repro mode has no navigation
origin restriction at all — the request interceptor exists only in `validateAuthInChild` and
`runDiscoveryServer` — and `verification_target_url` overrides `appBaseUrl` for the run. Only the
advisory discovery tier was blocked.

One residual wrinkle worth a follow-up, still present: a repro run uses `finding.url` as its pre-script
`verifyUrl` only when that URL's origin matches the profile's verify origin, and otherwise falls back to
the profile's verify URL. A finding submitted against a `pr-<n>` URL therefore does its authentication
landing on the shared tenant host before the script runs. That is harmless given portable auth state
(below), and the sweep prompt already requires scripts to build URLs from `APP_BASE_URL`, but it should
be tidied when someone is next in that code.

## The fact that made this tractable: the auth state is already origin-portable

`snc-spa` configures the Auth0 SPA client with `cacheLocation: 'memory'` and `useRefreshTokens: true`
(`snc-spa/src/state/modules/auth.js`). Nothing durable is stored in app-origin `localStorage`, so the
profile's saved Playwright storage state carries **no** credential scoped to `syncly.next.syncly-dev.net`.
The credential that actually survives is the Auth0 session cookie on `auth.syncly-dev.net`
(`snc-spa/src/auth_config.dev-next.json`), which Playwright captures into `storageState` regardless of
which app host the session was on.

Two consequences:

- `auth.syncly-dev.net` and `pr-1234.next.syncly-dev.net` share the registrable domain `syncly-dev.net`,
  so the silent-auth iframe is same-site and the session cookie applies on any preview host.
- The runner's interceptor blocks only top-level navigations (`!request.frame().parentFrame()`), so the
  silent-auth iframe is never blocked, even for a profile with no automatic reauth configured.

**The saved state authenticates on a preview host as-is.** Bugspray's own origin check was the only thing
standing in the way. That is what made a narrow fix sufficient — no re-login plumbing was needed.

It is also why the identity provider host showing up inside an allowlist is a real hazard rather than a
theoretical one, and why review sent the pattern grammar back: the durable credential lives there.

## Options considered

### A. Profile stores a host pattern, applied to every session

Add an allowed-origin pattern to the profile and hand the runner a set instead of a string.

Rejected. Two independent problems:

- **It does not target anything.** `verify_url` is still the fixed shared-tenant URL, so the session
  still *opens* on `syncly.next.syncly-dev.net` and the agent must remember to navigate to the preview.
  The initial page load and the authentication check happen against the wrong build, and correctness
  depends on agent discipline rather than on the platform.
- **It widens permanently.** The pattern applies to every session using that profile, including the
  scheduled overnight sweep, which could then wander onto a stale preview. A wildcard over
  `*.next.syncly-dev.net` also covers every other dev-next tenant — precisely what the origin restriction
  exists to prevent.

The second objection is the one that came back during review of the implementation. Scoping the widening
to a single session does not by itself stop a *pattern* from being written too broadly; the grammar has
to refuse it too.

### B. Gate provisions a per-run profile

Create a profile per PR run, use it, delete it at PR close.

Rejected, and the deletion path is the decisive objection:

- **Cleanup deadlocks against its own findings.** `DELETE /api/auth-profiles/:id` returns 409 when active
  findings reference the profile, demanding a `replacementProfileId`. Every protected finding the sweep
  submits references it. So teardown either fails or reassigns those findings to another profile — whose
  origin does not match the finding URL, breaking their repro path anyway.
- **It needs a new credential distribution path.** A fresh profile has no storage state and status
  `not_authenticated`, and `startDiscoverySession` requires ready-or-automatic-reauth. So the gate must
  write credentials into each new profile. Stored credentials are encrypted and never readable back, so
  the gate needs its own copy of the test account password — a second place the secret lives, for no gain.
- **It forces a full Auth0 login per run**, discarding the shared profile's saved state, adding latency
  to a run a human is waiting on.
- **It discards the failure backoff.** `reauth_failure_count` and `reauth_blocked_until` are per profile.
  Per-run profiles reset the counter every time, so a broken preview would hammer Auth0 login all day
  with no circuit breaker.

### C. Per-session origin override, allowlisted by the profile — built

Let the session say which origin it wants, and let the profile decide whether that is allowed.

Why this was the right shape:

- **The runner needs no change at all.** The override *replaces* `allowedOrigin` rather than extending
  it, so the contract stays a single string. No container image rebuild, no queue or bundle contract
  change, no new enforcement surface — the four existing checks keep working and now guard the preview.
- The session opens directly on the preview. There is no window in which the browser is authenticated
  against the wrong build, and no reliance on the agent navigating correctly.
- The widening is scoped to one session and gated by an operator-configured allowlist, so an
  agent-supplied URL is safe to trust *provided the allowlist itself cannot be written too broadly* —
  which is the part still being tightened.
- Configuring a profile is a one-time operator action, not per-run automation.

## The capacity constraint option C does not solve

`startDiscoverySession` refuses a second concurrent session on the same profile:
`This authentication profile already has an active discovery session`. Two PRs sweeping at once will
collide on the shared profile — the one thing option B would have solved by accident.

Mitigation without per-run profiles: provision a small fixed pool of QA profiles, each configured for the
preview host, and have the gate lease one per run and queue when all are busy. That is configuration plus
a small selection step, not a schema change. Given the plan's own note that the repro queue runs at
`max_concurrency: 1`, a pool of two or three is almost certainly enough. Confirm before enabling the gate
on a second repository.
