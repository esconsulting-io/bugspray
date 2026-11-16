# Concepts

Shared domain vocabulary for this project — entities, named processes, and status concepts with project-specific meaning. Seeded with core domain vocabulary, then accretes through ctx-domain-modeling, ctx-compound, and ctx-compound-refresh; direct edits are fine. Glossary only, not a spec or catch-all.

## Remediation status

`open`, `in_progress`, and `fixed` describe a finding's remediation lifecycle. `in_progress` means remediation is actively owned, so a latest canonical `reproduced` outcome confirms the bug remains without cancelling that ownership. A latest canonical `not_reproduced` outcome sets the finding to `fixed`. When that fixed state came from successful verification of a linked pull request, it is provisional: a canonical `reproduced` outcome keeps it `fixed` unless the pull request is confirmed merged. After merge, `reproduced` identifies a regression and returns the finding to `in_progress`; `reproduced` otherwise sets it to `open`.

## Canonical outcome vs. hypothetical replay

Only a *canonical* repro run moves remediation status. A canonical run is the finding's own latest run against the deployment the finding was filed on, and its outcome is an observation about the product.

A **hypothetical replay** runs the same script against a candidate build to answer a different question: what would this change do to this bug. The pull request quality gate's regression replays are hypothetical. They never become the finding's latest run and never move its status, so the gate reads state it does not write — which is what makes re-running a gate check reach the same verdict, and what keeps one pull request's replay from being reported against the next.

## Merge risk

A pull request's **merge risk** is one deterministic 0–100 score, `max(F, round(I × (1 − T)))`, published as the `Bugspray / merge risk` check. *Impact* (I) is how bad a mistake in the change would be — sensitive areas touched, breadth, reversibility, size. *Test confidence* (T) is the impact-weighted share of the changed surface a passing test provably exercised; a change no test reached counts 0, and absent evidence is never read as a pass. Its evidence is the route impact the PR gate stored for the head, and *changed-line coverage*: the share of the lines the PR adds or modifies, among those an lcov report instruments, that ran. Any repository opts into coverage by having its CI upload an Actions artifact named `bugspray-coverage`, holding `lcov.info` at its root, from a same-repository `pull_request` run for the PR head SHA. Because that run executes the PR's own CI, coverage is ignored for a PR that changes it (its workflow, `.github/`, `scripts/test-coverage*`, or a `package.json`). The *floor* (F) is the minimum a change keeps however well tested, such as a one-way schema migration. Every point traces to a cited reason. Auto-merge eligibility is a separate decision over the score: a valid planned ticket, passed registered suites, then the score at or under the repository's threshold, where only that last gate yields to a human override.
