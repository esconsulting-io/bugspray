# Driving the pull request quality gate from CI

The gate deliberately runs in two halves, and the second half lives in the analysed
repository's CI rather than in bugspray.

1. **bugspray opens the check run.** A `bugspray` label or an `@bugspray` comment reaches the
   GitHub webhook, which opens a check run on the head commit and moves it to `in_progress`.
2. **CI reports what changed.** The blocking tier needs an impact analysis and a preview
   deployment. The analysis needs a checkout of the analysed repository, and the preview only
   exists in the workflow that built the pull request — bugspray has neither. CI posts both to
   `POST /api/pr-runs/:id/replays`, which selects the findings to replay, starts them, concludes
   the check run and publishes the pull request comment.

Without the second half a gate run opens, goes in progress, and stays there until the six-hour
stall sweep closes it neutral. `pnpm pr-gate-impact` is the second half.

## Resolving the run

CI knows the repository, the pull request number and the commit it built. It never knows the run
id, which the webhook mints.

```
GET /api/pr-runs/lookup?repository=owner/name&pullRequest=123&headSha=<sha>
```

- Answers with the same body as `GET /api/pr-runs/:id`.
- Scoped to the calling tenant's own database; one tenant never resolves another's run.
- `repository` and `headSha` compare case-insensitively — a workflow expression and a webhook
  payload are two sources for one identifier.
- An active run sorts ahead of a finished one at the same commit, because at most one run per
  commit can be active and that is the one a caller can still advance. A commit whose runs have
  all finished is still reported, so a caller can tell "already concluded" from "never existed".
- `404` means no run exists for that commit — the one answer a caller may act on by doing nothing.
- A malformed parameter is a `400` naming it, never a `404`.

The route requires the **`submit`** scope, not `read`. Resolving the run is the first half of
posting that run's impact, so one token has to reach both; `read` would additionally open every
finding, artifact and repro run the tenant holds to a credential that lives in another
repository's CI.

## Running the caller

```
QA_SUITE_TOKEN=<service token with the submit scope> \
pnpm pr-gate-impact \
  --bugspray-url https://tenant.example.com \
  --checkout ./spa \
  --changed-files changed-files.txt \
  --preview-url https://pr-123.preview.example.com \
  --repository owner/name \
  --pull-request 123 \
  --head-sha 1f0a2b3c4d5e6f708192a3b4c5d6e7f809a1b2c3
```

`--changed-files` takes a file of newline-separated paths, or the list inline. `--checkout` is the
repository root the analysis reads; it expects a route manifest at `src/router/routes.ts` and an
alias map at `aliases.config.js`.

The credential is read from `QA_SUITE_TOKEN` and never from a flag, because an argument is visible
in the runner's process list. Nothing the caller prints contains it.

### Exit codes

| Situation | Exit | Why |
| --- | --- | --- |
| No gate run for the commit | 0 | The preview workflow can run on a pull request nobody asked the gate to look at. Failing its CI over a gate nobody requested is worse than not gating it. |
| The run has already concluded | 0 | There is nothing left to advance. |
| Impact posted | 0 | The run has reached replay selection. |
| Missing or rejected credential | non-zero | A misconfigured secret must not look like an unlabelled pull request. |
| Checkout unreadable, or the analysis resolved no routes | non-zero | An empty route table means the manifest did not parse. That is a broken analysis, not a diff that touches nothing, and posting it would describe coverage that was never measured. |
| bugspray rejected the payload | non-zero | `parsePrGateImpact` requires every field it reads. If the caller cannot produce one, fix the caller. |

The run is resolved before the checkout is analysed, so an unlabelled pull request costs one HTTP
request.

## Running it from another repository

The analysis modules — `route-impact.ts`, `route-manifest.ts`, `import-graph.ts`,
`js-source-scan.ts` — are dependency-free by design, and the caller adds no dependency of its own.
A consuming workflow therefore needs no install step in this repository: a sparse checkout of
`apps/`, `scripts/` and `package.json`, plus `tsx`, is the whole toolchain. Pin `tsx` to the
version in this repository's `package.json` rather than taking whatever `npx` resolves.

`scripts/pr-gate-impact-self-check.ts` runs the caller from exactly that file set with no
`node_modules` above it, so a dependency added here fails this repository's tests rather than
another repository's gate.

The consuming job must not hold `id-token: write` or any cloud credential. It runs after
PR-authored code has been built, and the caller reads that code — statically, but a job that both
touches pull request content and can mint a credential is the split those workflows exist to
prevent.

## Minting the token

In bugspray, as a tenant **owner**:

1. Open **Settings → Tenant access → Agent service tokens**.
2. Name the token for the repository that will hold it, for example `snc-spa preview CI`.
3. Tick **Submit findings and uploads** (`submit`). Tick nothing else.
4. **Create token**, and copy the value immediately — bugspray stores only its hash and will not
   show it again.
5. Store it as a secret in the consuming repository and set `QA_SUITE_TOKEN` from it on the step
   that runs the caller, and on no other step.

Tokens expire 90 days after creation by default. An expired or revoked token makes the caller exit
non-zero, which is deliberate: a gate that silently stops running is the failure this path exists
to remove. Rotate before expiry, and revoke from the same screen.

## What the analysis reports

`budgetShare` and `weight` are computed from the diff alone. The library can also weight routes by
prior finding history, but that needs the findings, which a `submit`-scoped credential cannot read
— reaching them would mean handing another repository's CI the `read` scope over every finding in
the tenant. Replay selection is unaffected: the server selects findings from its own database
using the impacted route paths.

Expect a wide impacted set on applications with a central store or barrel module. A component that
transitively reaches the root store reaches nearly every route through it, and the analysis
correctly reports every one — long import chains and all. Read the reported chain before treating
a route as genuinely at risk; the gate's own comment shows the ten highest-weighted routes with
their justification.
