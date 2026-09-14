# Concepts

Shared domain vocabulary for this project — entities, named processes, and status concepts with project-specific meaning. Seeded with core domain vocabulary, then accretes through ctx-domain-modeling, ctx-compound, and ctx-compound-refresh; direct edits are fine. Glossary only, not a spec or catch-all.

## Remediation status

`open`, `in_progress`, and `fixed` describe a finding's remediation lifecycle. `in_progress` means remediation is actively owned, so a latest canonical `reproduced` outcome confirms the bug remains without cancelling that ownership. A latest canonical `not_reproduced` outcome sets the finding to `fixed`. When that fixed state came from successful verification of a linked pull request, it is provisional: a canonical `reproduced` outcome keeps it `fixed` unless the pull request is confirmed merged. After merge, `reproduced` identifies a regression and returns the finding to `in_progress`; `reproduced` otherwise sets it to `open`.

## Canonical outcome vs. hypothetical replay

Only a *canonical* repro run moves remediation status. A canonical run is the finding's own latest run against the deployment the finding was filed on, and its outcome is an observation about the product.

A **hypothetical replay** runs the same script against a candidate build to answer a different question: what would this change do to this bug. The pull request quality gate's regression replays are hypothetical. They never become the finding's latest run and never move its status, so the gate reads state it does not write — which is what makes re-running a gate check reach the same verdict, and what keeps one pull request's replay from being reported against the next.
