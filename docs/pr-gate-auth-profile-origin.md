# Analysis — Auth profile origin binding for PR previews

**Status: analysis only. Nothing here is implemented.** This document exists so a follow-up coding agent
can execute the change without re-deriving the investigation. It accompanies the
[PR-scoped sweep prompt](pr-sweep-agent-instructions.md) and resolves the blocker raised under W12 of the
PR quality gate plan (`docs/plans/2026-08-13-001-feat-pr-quality-gate-plan.md`, which lands separately —
deliberately referenced by path rather than by link so this document does not carry a dangling link).

## The blocker

A discovery session is pinned to one application origin, derived from the selected authentication
profile. The existing "Syncly next test user" profile verifies against `https://syncly.next.syncly-dev.net`,
so its sessions can only ever browse that host. A preview at `https://pr-1234.next.syncly-dev.net` is a
different origin. **Every authenticated PR sweep fails, or worse, silently sweeps the shared tenant build
instead of the PR's build.**

## Exactly where the constraint is enforced

The origin is bound in one place on the server and enforced in four places in the runner.

### Server: the single binding line

`apps/server/src/worker-app.ts:4360`, in the discovery branch of
`GET /api/internal/repro-runs/:id/bundle`:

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

`allowedOrigin` is derived from the profile's `verify_url` and from nothing else. Everything downstream
follows from this line.

Supporting facts, all verified in the current tree:

- `startDiscoverySession` (`apps/server/src/worker-app.ts:1441`) accepts only `profileId` and
  `sourceRunId`. There is no target-URL parameter, so the caller cannot influence the origin.
  `start_authenticated_discovery` in `apps/server/src/mcp.ts:761` exposes the same two fields.
- `auth_profiles` (`migrations/0001_initial.sql:1`) stores `login_url` and `verify_url` as plain
  columns. There is no pattern column. `automatic_reauth_origins`
  (`migrations/0009_automatic_profile_reauthentication.sql:2`) exists but widens only the *sign-in* hop,
  not application navigation.
- **There is no route that updates `login_url` or `verify_url` on an existing profile.** The auth-profile
  routes are create (`worker-app.ts:2121`), configure/clear automatic reauth (`2149`, `2181`), delete
  (`2206`), upload storage state (`2261`), and validate (`2281`). "Just repoint the existing profile" is
  not an available move.
- **`validateWorkerAuthSelection` (`worker-app.ts:1125`) is not the enforcement point.** It checks the
  `requiresAuth`/`authProfileId` pairing, that the profile exists, and that its status is `ready`. Origin
  never appears in it. It gates finding submission and repro runs, not discovery scope.

### Runner: four enforcement points

All in `apps/repro-runner/src/index.ts`.

1. `parseBundle`, discovery branch (line 227): rejects the bundle outright unless
   `discoveryNavigationAllowed(verifyUrl, allowedOrigin)` — `verifyUrl must use allowedOrigin.`
2. `runDiscoveryServer`'s request interceptor (line 1285): aborts any top-level navigation request
   outside the allowed set with `blockedbyclient`. During the sign-in window only, the set widens to
   `signInOrigins` (allowed origin + login origin + `automaticReauth.allowedOrigins`).
3. `ensureAllowedPage` (line 1261): throws `Browser navigation left the allowed origin ...`. It runs on
   context open and on every snapshot, so a drifted page fails the next tool call.
4. The `navigate` action (line 1339): rejects any URL outside `allowedOrigin`. Note this check uses the
   bare `allowedOrigin`, not `signInOrigins`.

`discoveryNavigationAllowed` (line 204) already accepts `string | string[]`, so the runner can take a set
without modification.

### What is *not* affected

The blocking regression-replay tier (W11) already works against a preview. Repro mode has no navigation
origin restriction at all — the interceptor exists only in `validateAuthInChild` and `runDiscoveryServer`
— and `verification_target_url` overrides `appBaseUrl` for the run (`worker-app.ts:4438`). Only the
advisory discovery tier is blocked.

One residual wrinkle worth a follow-up, not a blocker: at `worker-app.ts:4411` a repro run uses
`finding.url` as its pre-script `verifyUrl` only when that URL's origin matches the profile's verify
origin, and otherwise falls back to the profile's verify URL. A finding submitted against a `pr-<n>` URL
therefore does its authentication landing on the shared tenant host before the script runs. That is
harmless today given portable auth state (below), and the sweep prompt already requires scripts to build
URLs from `APP_BASE_URL`, but it should be tidied when someone is next in that code.

## The fact that makes this tractable: the auth state is already origin-portable

`snc-spa` configures the Auth0 SPA client with `cacheLocation: 'memory'` and `useRefreshTokens: true`
(`snc-spa/src/state/modules/auth.js:172-174`). Nothing durable is stored in app-origin `localStorage`, so
the profile's saved Playwright storage state carries **no** credential scoped to
`syncly.next.syncly-dev.net`. The credential that actually survives is the Auth0 session cookie on
`auth.syncly-dev.net` (`snc-spa/src/auth_config.dev-next.json`), which Playwright captures into
`storageState` regardless of which app host the session was on.

Two consequences:

- `auth.syncly-dev.net` and `pr-1234.next.syncly-dev.net` share the registrable domain `syncly-dev.net`,
  so the silent-auth iframe is same-site and the session cookie applies on any preview host.
- The runner's interceptor blocks only top-level navigations (`!request.frame().parentFrame()`), so the
  silent-auth iframe is never blocked, even for a profile with no automatic reauth configured.

**The saved state will authenticate on a preview host as-is.** Bugspray's own origin check is the only
thing standing in the way. That is what makes a narrow fix sufficient — no re-login plumbing is needed.

## Options

### A. Profile stores a host pattern

Add an allowed-origin pattern to the profile, e.g. `https://*.next.syncly-dev.net`, and hand the runner a
set instead of a string.

Rejected. Two independent problems:

- **It does not target anything.** `verify_url` is still the fixed shared-tenant URL, so the session
  still *opens* on `syncly.next.syncly-dev.net` and the agent must remember to navigate to the preview.
  The initial page load and the authentication check happen against the wrong build, and correctness
  depends on agent discipline rather than on the platform.
- **It widens permanently.** The pattern applies to every session using that profile, including the
  scheduled overnight sweep, which could then wander onto a stale preview. A wildcard over
  `*.next.syncly-dev.net` also covers every other dev-next tenant — precisely what the origin restriction
  exists to prevent.

### B. Gate provisions a per-run profile

Create a profile per PR run, use it, delete it at PR close.

Rejected, and the deletion path is the decisive objection:

- **Cleanup deadlocks against its own findings.** `DELETE /api/auth-profiles/:id` (`worker-app.ts:2206`)
  returns 409 when active findings reference the profile, demanding a `replacementProfileId`. Every
  protected finding the sweep submits references it. So teardown either fails or reassigns those findings
  to another profile — whose origin does not match the finding URL, breaking their repro path anyway.
- **It needs a new credential distribution path.** A fresh profile has no storage state and status
  `not_authenticated`, and `startDiscoverySession` (`worker-app.ts:1452`) requires ready-or-automatic-reauth.
  So the gate must write credentials into each new profile. Stored credentials are encrypted and never
  readable back, so the gate needs its own copy of the test account password — a second place the secret
  lives, for no gain.
- **It forces a full Auth0 login per run**, discarding the shared profile's saved state, adding latency
  to a run a human is waiting on.
- **It discards the failure backoff.** `reauth_failure_count` and `reauth_blocked_until`
  (`worker-app.ts:1595`) are per profile. Per-run profiles reset the counter every time, so a broken
  preview would hammer Auth0 login all day with no circuit breaker.

### C. Per-session origin override, allowlisted by the profile — recommended

Let the session say which origin it wants, and let the profile decide whether that is allowed.

1. Add `auth_profiles.preview_origin_patterns TEXT NOT NULL DEFAULT '[]'`. Empty means no override is
   permitted, so existing profiles and the scheduled sweep are unchanged by construction.
2. `POST /api/discovery-sessions` accepts an optional absolute HTTPS `applicationUrl`. It is rejected
   unless its origin matches one of that profile's patterns. Store the resolved origin on
   `discovery_sessions.application_origin`.
3. The bundle handout at `worker-app.ts:4355` uses the session's origin when present: `verifyUrl` becomes
   the override origin joined with the *path* of the profile's `verify_url`, so the readiness check still
   lands on a known-authenticated page, and `allowedOrigin` becomes the override origin.
4. When persisting state back at session stop, drop `origins` entries that do not match the profile's own
   verify origin, so preview-host `localStorage` never accumulates on the shared profile.
5. Add optional `applicationUrl` to the `start_authenticated_discovery` MCP input schema.

Why this is the right shape:

- **The runner needs no change at all.** The override *replaces* `allowedOrigin` rather than extending
  it, so the contract stays a single string. No container image rebuild, no queue or bundle contract
  change, no new enforcement surface — the four existing checks keep working and now guard the preview.
- The session opens directly on the preview. There is no window in which the browser is authenticated
  against the wrong build, and no reliance on the agent navigating correctly.
- The widening is scoped to one session and gated by an operator-configured pattern, so an
  agent-supplied URL is safe to trust. Nothing about the scheduled sweep changes.
- Setting the pattern is a one-time operator action on one profile, not per-run automation.

### Implementation cost

Roughly one focused day including self-checks; about half a day if the Settings field is deferred and
patterns are set through the API.

| Piece | Rough size |
|---|---|
| Migration: two columns | trivial — take the next free number, W9 already claims `0019_pr_runs.sql` |
| Pattern parse + validation, mirroring `parseAutomaticReauthOrigins` (`worker-app.ts:246`) | ~30 lines |
| Route to set patterns (none exists — profiles have no update route) | ~25 lines |
| `startDiscoverySession` accepts and validates `applicationUrl` | ~20 lines |
| Bundle handout uses the session origin | ~10 lines |
| Origin filter on state write-back | ~10 lines |
| Shared types + Settings field, mirroring the sign-in origins input (`apps/web/src/App.tsx:3123`) | ~30 lines |
| MCP input schema | ~5 lines |
| Self-check coverage | ~40 lines |
| `apps/repro-runner` | **none** |

## The capacity constraint option C does not solve

`startDiscoverySession` (`worker-app.ts:1474`) refuses a second concurrent session on the same profile:
`This authentication profile already has an active discovery session`. Two PRs sweeping at once will
collide on the shared profile — the one thing option B would have solved by accident.

Mitigation without per-run profiles: provision a small fixed pool of QA profiles, each with the preview
pattern configured, and have the gate lease one per run and queue when all are busy. That is
configuration plus a small selection step, not a schema change. Given the plan's own note that the repro
queue runs at `max_concurrency: 1`, a pool of two or three is almost certainly enough. Confirm before
enabling the gate on a second repository.
