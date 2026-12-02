# Concepts

Shared domain vocabulary for this project — entities, named processes, and status concepts with project-specific meaning. Seeded with core domain vocabulary, then accretes through ctx-domain-modeling, ctx-compound, and ctx-compound-refresh; direct edits are fine. Glossary only, not a spec or catch-all.

## Remediation status

`open`, `in_progress`, and `fixed` describe a finding's remediation lifecycle. `in_progress` means remediation is actively owned, so a latest canonical `reproduced` outcome confirms the bug remains without cancelling that ownership. A latest canonical `not_reproduced` outcome sets the finding to `fixed`. When that fixed state came from successful verification of a linked pull request, it is provisional: a canonical `reproduced` outcome keeps it `fixed` unless the pull request is confirmed merged. After merge, `reproduced` identifies a regression and returns the finding to `in_progress`; `reproduced` otherwise sets it to `open`.

## Canonical outcome vs. hypothetical replay

Only a *canonical* repro run moves remediation status. A canonical run is the finding's own latest run against the deployment the finding was filed on, and its outcome is an observation about the product.

## Validation draft repair

A **validation draft** is an unpublished finding awaiting two successful, video-backed reproduction runs. A repaired script starts a new validation attempt from either `action_required` or `platform_error`; its ordered steps may be revised with the script while preserving the original claim. The revised steps and attempt are saved together, and earlier scripts and runs remain retained evidence. A platform infrastructure retry without a new script instead reuses the prior script and attempt.

A **hypothetical replay** runs the same script against a candidate build to answer a different question: what would this change do to this bug. The pull request quality gate's regression replays are hypothetical. They never become the finding's latest run and never move its status, so the gate reads state it does not write — which is what makes re-running a gate check reach the same verdict, and what keeps one pull request's replay from being reported against the next.

## Project link vs. rule set repository file

A repository's **project link** is the committed `.bugspray/ui-review.json` naming the UI review project it reviews against: only `version` (`1`) and `project`, the project key. It never carries rule text; rule sets and projects live in the workspace database. Agents pass its `project`, and the `repository` read from the `origin` remote, to `select_ui_rules` and `review_ui`, and Bugspray records each repository as last seen on that project.

A rule set's **repository file** is different: the optional `rules.json` a rule set is bound to, which an administrator imports the set from or exports it to. Export is a manual action, so the file is a read-only snapshot, never the source of truth.

## Merge risk

A pull request's **merge risk** is one deterministic 0–100 score, `max(F, round(I × (1 − T)))`, published as the `Bugspray / merge risk` check. *Impact* (I) is how bad a mistake in the change would be — sensitive areas touched, breadth, reversibility, size. *Test confidence* (T) is the impact-weighted share of the changed surface a passing test provably exercised; a change no test reached counts 0, and absent evidence is never read as a pass. Its evidence is the route impact the PR gate stored for the head, and *changed-line coverage*: the share of the lines the PR adds or modifies, among those an lcov report instruments, that ran. Any repository opts into coverage by having its CI upload an Actions artifact named `bugspray-coverage`, holding `lcov.info` at its root, from a same-repository `pull_request` run for the PR head SHA. Because that run executes the PR's own CI, coverage is ignored for a PR that changes it (its workflow, `.github/`, `scripts/test-coverage*`, or a `package.json`). The *floor* (F) is the minimum a change keeps however well tested, such as a one-way schema migration. Every point traces to a cited reason. Auto-merge eligibility is a separate decision over the score: a valid planned ticket, passed registered suites, then the score at or under the repository's threshold, where only that last gate yields to a human override. A *human override* is an approving review of the current head by a user with write, maintain or admin permission; bots and approvals of older commits never count, and it never changes the score. Only a repository in `enforce` mode acts on eligibility, by enabling GitHub auto-merge for that exact head; the broker re-reads the head and Bugspray's own published checks before it merges anything.

The **AI review** is a second opinion on the same head, published as the always-neutral `Bugspray / AI review` check. Once merge risk has scored a head with a valid planned ticket, the head is queued for one model review of its diff, read from GitHub for that exact head; the outcome is stored per head and never re-run unless it *failed*. `shadow` and `on` both publish the check. Only a *linked* repository (merge risk `enforce`, AI review `on`, link `block_on_critical`) lets it touch merging: auto-merge waits until the head's review completes, and a critical finding lifts the score's floor to one above the threshold, so a human decides and a human override still clears it. A head that was *not reviewed* (no reviewable diff, over budget, the tenant's daily cap, or no Workers AI binding) does not hold merging.

## App map and review targets

A repository's **app map** is the committed `.bugspray/app-map.json` that names the regions of its screens: an area with one job, such as the Question editor drawer, with its kind, the view it appears on, the files that render it and a few **facts** a rule may care about (`saves: "itself"`). A region with **modes** behaves differently by state; each mode adds its own facts. **Shared definitions**, such as a column set, list the regions that consume them. The map is repository-owned, like the project link, and Bugspray never stores it.

describe-ui-change turns the map into **review targets**: each region, and each mode of it, that a changed file touches, plus every consumer of a changed shared definition (marked `via`). A rule's `appliesTo.regions` condition matches a target by kind and facts, and the rule's instructions then name the targets to check. With no app map, region conditions are *set aside*: the rule is selected exactly as it would be without them, so missing context never drops a rule. A **context gap** is a significant component (a table, tabs, a drawer, a filter bar) on a changed line in a file no region lists; Bugspray reports it for a person to resolve rather than guessing an owner.

## Blueprint

A **blueprint** is an approved page shape, such as a list with a side panel, a settings page with split sections or a step-by-step flow. Product people author it in plain language: a "Use this when…" sentence, do and avoid examples, a checklist of points that are visibly true or false, and alternatives. Agents select a blueprint before building a screen and submit screenshots, visible wording and canonical-probe observations to be checked against its published revision; each point passes, fails or stays unverified, and an agent's own claim never passes one. A blueprint judges the shape of a whole screen. A *design rule* judges how a component is used, and a *catalog workflow* states what the product should do. Checks are keyed by the screen's route and repository, like rule traces, and become *outdated*, not failed, when a newer revision is published.
