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
  "command": "make preflight",
  "eligibleChecks": ["lint", "test / unit"],
  "maxAgeHours": 24
}
```

The command is for the developer's machine. Bugspray never executes it.
Omitting `enabled` or the file disables receipts. The age limit defaults to 24 hours.
Every eligible check must appear exactly once. Every submitted check must pass.
Consumers may only reuse names allowed by the current policy.

## AgentFlow staging pilot

Keep production disabled. The [installed skill](../plugins/bugspray/skills/preflight-before-push/SKILL.md)
requires an explicit user request for each push ("Use the Bugspray preflight
pilot for this push"). Only then pass `--pilot` and the reviewed merge tree.
The trusted main policy must also enable it. The helper owns Make. Skip
duplicate repo instructions and never resubmit an existing file. Stop on
failure. Leave runner, Makefile or manifest changes to hosted CI when the
commands differ from main.

Run the ordinary regression matrix with `pnpm exec tsx scripts/preflight-skill-self-check.ts`
(also in `pnpm test`). To include the real Makefile, use a local AgentFlow
clone containing commit `64f6ae001e744631352a1faaf0ee3a0e41019c92`, Git
with merge-tree support, Make, Python 3, uv with Python 3.11 and Docker.

```sh
AGENTFLOW_CHECKOUT=/absolute/path/to/agentflow pnpm exec tsx scripts/preflight-skill-self-check.ts
```

The test creates a disposable clone and verifies the pinned repo skills have
no competing preflight command. It stages a small trusted main manifest with the original
`lock` and `migration-lock` commands and scope rules, then uses AgentFlow's actual merge,
selection, scheduler and result publication. Both checks are eligible in the
in-memory MCP workspace. Timings include the checkout span, check wall time,
other runner and mapping costs, MCP submission and total through SQLite lookup.
These measure the integration boundary. They do not estimate full-suite runtime.

| Push or session | Make invocations | Outcome |
| --- | ---: | --- |
| Missing or disabled policy, ordinary session, already verified ordinary session | 0 each | Hosted CI |
| Opted-in first push or SQL change | 1 each, `make preflight FULL=1` | Store and retrieve exact eligible receipt |
| Later docs change | 1, `make preflight` | No receipt even though migration-lock passed |
| Failed check | 1 | Stop push, no receipt |

**Limits of the proof.** The member supplies the result. The v1 submission
has no full-mode or freshness field. The helper checks fresh publication,
full mode and Git identities before submission. Lookup keys are the merge
tree and manifest digest, so a base commit change producing the same tree
cannot independently invalidate an already stored receipt. Keep reuse off
where stronger provenance is required.

At the pinned revision, `changed` cannot establish either test tier. Even
full `unit` and `integration` names differ from the workflow's `test / unit`
and `test / integration`. Likewise `stack-suites` and `other-suites` do
not certify individual registered suite IDs. Never rename or expand these
rows. Keep unmatched work on hosted CI and retain post-merge CI. The staging
test also runs AgentFlow's lookup entry point without evidence on a PR and
on push. Both return the nonzero status that leaves CI running.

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

## Post-merge drift

Deploy the broker and tenant Worker with migrations through `0076_preflight_drift.sql`
(including the registered-suite delivery migration `0075`). Confirm the GitHub
App subscribes to `workflow_run` and has Actions and Contents read access and
Pull requests write access. Only a human should change the App configuration.
Connect Slack and select the tenant channel in Settings to receive notifications.

Keep full CI on default-branch pushes. Name each Actions job exactly like the
check requested from the lookup or the selected registered suite ID. Bugspray
uses the failed job name, not a substring of the workflow title. To include
runner versions, add a step after setup and before tests with a name like
`Bugspray versions {"toolVersions":{"node":"24"},"serviceVersions":{"redis":"8"}}`.
Use actual versions from the job's setup or matrix. Only include public version
information. GitHub supplies runner labels but no general package inventory.
The alert marks absent versions as unreported.

A signed failure triggers a lookup of the merged PR for that exact commit.
Only a positive lookup or registered suite delivery for the PR's final head
counts. A new failure for the same commit and check counts once across retries.
The PR comment and configured Slack notification include the run link and
evidence. A failed delivery returns HTTP 503. Redeliver the webhook after
repairing the integration to retry an outstanding notification.

The GitHub quality gate summary counts distinct affected commits for the
repository. Two affected commits for the same check pause receipt reuse for
that check. CI runs normally on any request containing a paused check.
After investigating, a signed-in workspace owner can restart the count with
`POST /api/preflight/re-enable` and JSON `{"repository":"acme/widgets","check":"lint"}`.
This preserves the historical total, records the owner and time, and leaves the
repository's ordinary eligibility rules in force.
