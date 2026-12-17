# Preflight receipts

A receipt records a member's report that local checks passed. Bugspray verifies the
member's identity and repository access. The member supplies the check results
and Git identities. This store does not run checks, change suite delivery or skip CI.

## Repository policy

The server reads `.bugspray/preflight.json` from the installed repository's
default branch on submission and lookup. For example, this file keeps receipts off.

```json
{
  "enabled": false,
  "manifestPath": "ci/checks.toml",
  "command": "make preflight --full",
  "eligibleChecks": ["lint", "test / unit"],
  "maxAgeHours": 24
}
```

The command is for the developer's machine. Bugspray never executes it.
Omitting `enabled` or the file disables receipts. The age limit defaults to 24 hours.
Every eligible check must appear exactly once. Every submitted check must pass.
Consumers may only reuse names allowed by the current policy.

## Link a member

Using an owner session on the workspace origin, send
`PUT /api/members/dev%40example.org/github` with JSON `{"githubUserId":42}`.
Verify the member's numeric GitHub account ID before assigning it. Send
`{"githubUserId":null}` to unlink. A GitHub account can belong to only one member
per workspace. Removing the member removes the link. Existing receipts retain
the original attribution.

At submission, Bugspray uses the authenticated MCP email to find the link.
It resolves the ID to the current login and checks GitHub's repository permission
for that same ID. Unlinked sessions, including sessions without an email, cannot
submit. A known PR must have the installed repository as both base and head.
Before a PR exists the member declares the head repository. Consumers must
independently exclude fork PRs before using a match.

## Server contract

Use `workerPreflightReceipts(env)` for hosted tenants. The underlying
`createPreflightReceipts` accepts a workspace, SQL store and trusted repository
access provider. See [the shared schemas](../apps/shared/preflight.ts).

* `record(actor, submission)` accepts a signed-in MCP actor separately from the
  strict submission. Use full Git object IDs and lowercase SHA-256 hex digests.
  Hash the exact command text, report durations in milliseconds, and supply
  optional lcov as UTF-8 text. Metadata is limited to 256 KiB and coverage to
  16 MiB. The server assigns the ID and timestamp. Each submission adds a new
  row and its coverage in one transaction.
* `lookup(repository, { mergedTreeSha, manifestDigest })` returns the newest
  matching receipt within the configured age or `null`. Use the tree of the
  merge commit that CI tests. Locally, `git merge-tree --write-tree <base-sha> HEAD`
  supplies that tree only on a successful merge. Never submit on conflict.
  A provider or storage error must leave normal CI enabled.

Run `pnpm test:registry:d1` to exercise the same receipt contract on SQLite and
local D1. The OAuth and integration broker self-checks cover owner management
and GitHub permission checks with synthetic accounts.

## GitHub Actions lookup

Grant the job `id-token: write`. Request a GitHub Actions OIDC token with
audience `bugspray-preflight` (or the deployment's `BUGSPRAY_PREFLIGHT_AUDIENCE`
override). Send it directly to the trusted workspace origin over HTTPS.
The job needs no stored Bugspray secret.

```http
POST /api/preflight/lookup
Authorization: Bearer <GitHub OIDC token>
Content-Type: application/json

{"mergedTreeSha":"dddddddddddddddddddddddddddddddddddddddd","manifestDigest":"1111111111111111111111111111111111111111111111111111111111111111","checks":["lint","test / unit"]}
```

Supply the tree of the tested merge, the SHA-256 digest of the manifest and
all check names covered by this job (1–1000 distinct names). A match covers
the whole list. Only skip on HTTP 200 with a valid positive response, for example
`{"covered":true,"receiptId":"de3c2539-0032-40d2-913f-b30732147ab5","githubLogin":"octocat"}`.
Log the receipt ID and login. Run normally for HTTP 200 `{"covered":false}`,
authentication refusals (401), invalid input (400), unexpected responses,
network failures and timeouts. The server bounds lookup at 15 seconds.

Bugspray derives the repository name and ID from the verified token. It
resolves the PR number from the signed `pull_request` merge ref or the
`merge_group` queue ref ending in `/pr-<number>-<hex>`. GitHub's PR API
must confirm that both base and head repository IDs match the installation's
repository. A branch name alone cannot distinguish a fork. Unknown ref formats,
missing repository IDs and older brokers without the PR repository fields
leave CI enabled. Deploy the integration broker alongside the tenant Worker.

On tenants behind Cloudflare Access, configure a path-specific Access
application for `/api/preflight/lookup` to let Actions reach the Worker
without a human login. Keep the rest of `/api` protected. The Worker enforces
OIDC on this POST independently of Access. Verify that an unauthenticated
POST with valid JSON fields receives 401 and no login redirect before rollout.
