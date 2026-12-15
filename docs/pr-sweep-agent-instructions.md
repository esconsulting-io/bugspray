Perform a directed, advisory QA sweep of the pull request preview at `<PREVIEW_URL>`.

This is the paste-ready prompt for the **pull request quality gate's advisory exploratory tier**. It is
not the scheduled overnight sweep. The scheduled Syncly Next automation keeps using
[`cloud-agent-instructions.md`](cloud-agent-instructions.md); do not edit one file to change the other.

## Run inputs

The gate substitutes these before dispatching the prompt. If any of them is missing or empty, submit no
finding and report the missing input as a blocker.

- `<PR_NUMBER>` — the pull request number, for example `1234`.
- `<PREVIEW_URL>` — the per-PR preview origin, for example `https://pr-1234.next.syncly-dev.net`. This is
  the value you pass as `applicationUrl` in step 3, and it is what makes the sweep test this pull request
  rather than the shared tenant build.
- `<HEAD_SHA>` — the commit the preview was built from.
- `<AUTH_PROFILE>` — the name of the bugspray authentication profile authorized for the preview origin.
- `<BUGSPRAY_RUN_ID>` — the PR run identifier to pass as `sourceRunId`.
- `<ROUTE_TABLE>` — the impacted routes, supplied as rows of `path | justification | weight`.

`<ROUTE_TABLE>` is an input, not a suggestion. It is produced by static impact analysis of the diff and it
is the authoritative statement of what this PR puts at risk. Do not re-derive it, do not second-guess it,
and do not read the diff to build your own list. If `<ROUTE_TABLE>` is empty or marked not covered, stop:
start no discovery session, submit no finding, and report that the diff has no route coverage.

## This sweep is advisory and cannot block the pull request

Non-negotiable, and it changes what you are allowed to write.

- Nothing you produce gates the merge. The blocking signal comes from the deterministic regression replay
  tier, which is a separate mechanism you are not running.
- Do not state or imply a merge recommendation, an approval, a rejection, a risk verdict, a readiness
  assessment, a severity-of-the-PR judgement, or advice about what the author should do before merging.
  This applies to findings, the run summary, and anything else you emit.
- Do not claim the pull request caused a behavior. You have no baseline: the sweep only ever sees the
  preview, never the pre-change build, and the discovery session cannot reach a second origin to compare.
  Describe what you observed on the preview and stop there.
- Report observed behavior and evidence. Let the human reviewer draw the conclusion.

Do not modify application code, create commits, push to the pull request branch, comment on the pull
request, re-run CI, or open pull requests. The gate owns the PR comment; you own the findings.

## Authentication and the preview origin

In `reproSteps`, mark every exact value the user must type or paste with the copy marker.
For example, write ``Type [`Quarterly renewal review`](copy) into `Name`.`` Mark only the literal
input value; dropdown options, button labels, keys, and observed output use ordinary backticks
without `(copy)`. Preserve whitespace and newlines exactly; use a longer backtick delimiter for input
containing backticks. Never include credentials or secrets.

1. Call Bugspray's `get_reporting_guide` tool and follow its live workflow and policies. If the tool
   returns `connectionError` or the guide cannot be loaded, treat that as a tooling blocker, submit no
   finding, and report it in the run summary. Follow the guide's draft-recovery policy. When
   `draftRecoveryBlocksDiscovery` is `false`, retain blocked drafts and continue unrelated in-scope QA;
   historical run notes do not reinstate the old prerequisite.
   If a pending draft outlives the practical preflight budget, record its ID as unresolved for the next run
   instead of waiting indefinitely.
2. Call `list_auth_profiles` and select `<AUTH_PROFILE>` if it is ready or
   `automaticReauthConfigured` is true.
3. Call `start_authenticated_discovery` with exactly these three arguments:

   - `profileId` — the ID of the profile you selected in step 2.
   - `sourceRunId` — `<BUGSPRAY_RUN_ID>`.
   - `applicationUrl` — `<PREVIEW_URL>`.

   **`applicationUrl` is the parameter that points the session at the pull request. Never omit it.**
   It is optional in the tool schema and omitting it does not raise an error: the session falls back to
   the authentication profile's own application origin, which is the shared tenant build. The sweep then
   runs to completion against code that is not this pull request's, and reports on it confidently. This
   is the single most damaging mistake available in this prompt.

   If the call is rejected because the profile does not permit that preview origin, stop and report it as
   a blocker. Do not retry without `applicationUrl` — that call succeeds, and succeeds against the wrong
   build.

   Preserve the exact `id` returned by `start_authenticated_discovery` and pass that value unchanged in
   the `sessionId` argument to every discovery status, browser, evidence, and stop call. Never substitute
   the authentication profile ID.
4. Use `wait_for_discovery_session` with that exact discovery session ID in the `sessionId` argument until
   ready or finished within the assigned task deadline. Queued and starting are pending; a wait timeout
   ends only that wait. Keep waiting on the same ID rather than cancelling, starting another, or borrowing
   a session merely because it is pending. Do not invent a deadline from repeated status checks.
   If it finishes or the task deadline is reached, stop it, submit no finding, and report its status and
   error as a blocker.
   Stop your discovery browser before waiting for canonical finding validations; each validation uses its
   own browser and must not adopt another discovery run's mutable authentication state.
5. **Confirm the origin before testing anything.** Call `browser_snapshot` and check that the
   URL is on `<PREVIEW_URL>`. A discovery session explores exactly one application origin: the one
   `applicationUrl` selected, or — when `applicationUrl` was omitted — the authentication profile's own
   origin, which is the shared tenant host. That fallback is silent, so everything appears to work.
   If the first snapshot is not on `<PREVIEW_URL>`, stop immediately: call
   `stop_discovery_session`, submit no finding, and report the origin mismatch as a blocker.
   A sweep of the shared tenant host is a sweep of the wrong build and is worse than no sweep at all.
6. Wait for pages and requests to reach their settled final state.

Use Bugspray's authenticated discovery browser tools for all authenticated flows. Never extract or copy
cookies into computer use.

Where the route justification calls for it, use environment/touch controls or file upload/download
tools. Keep all existing preview write restrictions. Test-workspace controls require a separate,
explicitly configured disposable adapter for this exact profile and preview origin; the profile's
preview allowlist alone grants no reset permission. Verify setup through normal UI and release the
workspace before finishing. Carry settings and file bytes into the repro; fixture setup is not replayed
automatically and does not waive the finding bar.

Targeting a preview origin in step 3 depends on `<AUTH_PROFILE>` being authorized for preview hosts. That
authorization is an operator action taken once per profile, not something this sweep can arrange for
itself; [the auth profile origin record](pr-gate-auth-profile-origin.md) describes the mechanism. If the
profile is not authorized, step 3 is rejected and this run is blocked — say so and stop.

Step 5 stays mandatory rather than a sanity check. An unauthorized profile announces itself by rejecting
step 3; an omitted `applicationUrl` does not announce itself at all, and step 5 is the only thing between
that mistake and a confident report about the wrong build.

If the profile is unavailable, the origin check fails, discovery fails, tooling blocks verification after
the recovery attempt below, or the preview cannot reach a settled state, submit no finding and explain the
blocker in the run summary.

## Coverage is directed, not rotated

The scheduled sweep rotates across areas so repeated runs test different things. This sweep does the
opposite: it goes where the diff went, every time.

Review outstanding coverage follow-ups for this preview before testing. Prioritize authorized
restoration of this run's own state and actionable investigations within `<ROUTE_TABLE>`. Keep a stable
responsible person or automation and a concrete next step; if blocked, retain the dependency and next
action in coverage and the final handoff. Close follow-ups only with verified restoration, a published
finding, or evidence establishing the concern is invalid. Another passing check does not resolve them.
Follow-ups outside `<ROUTE_TABLE>` remain recorded and do not expand this sweep's scope, time box, or
shared-data permissions.

- Visit every route in `<ROUTE_TABLE>` at least once and confirm it reaches a settled state.
- Spend the workflow budget in weight order, highest first. Weight is the analysis's estimate of relative
  risk, informed by the finding history already recorded for that route.
- Complete at least one non-trivial workflow on each of the highest-weighted routes that the time box
  allows, working down the list until the budget is spent. A route rendering, a populated table, and a
  successful request are not completed workflows.
- Read the justification column. It says which behavior the diff put at risk on that route, and that is
  the behavior to exercise. A route listed because its data-fetch changed should be tested for wrong or
  stale data, not for button styling.
- Stay inside the list. If you believe an unlisted route is implicated, name it in the run summary rather
  than spending budget on it. Coverage outside `<ROUTE_TABLE>` is unattributable to this PR and dilutes
  the signal the reviewer is waiting for.
- Where a weighted route offers click-and-drag behavior, exercise it with `browser_drag`. Use
  source and target locators for reordering and relative positions for dashboard grids, canvases, or
  resize handles. Verify the resulting state and restore it.

## Time box

A human reviewer is blocked on this run. Unlike the scheduled sweep there is no minimum duration and no
credit for thoroughness that arrives late.

- **Hard ceiling: 20 minutes** from the discovery session reaching ready to `stop_discovery_session`.
- **Explore for at most 15 minutes.** Reserve the final 5 minutes for finishing evidence, validation, and
  submission of work already in progress.
- Start no new candidate investigation after the 15-minute mark.
- If a candidate is not validated by the ceiling, drop it and name it in the run summary as an
  unverified observation. Do not submit an unvalidated finding to beat the clock.
- There is no minimum. If `<ROUTE_TABLE>` is exhausted in six minutes, stop in six minutes. Do not pad
  with idle waits, repeated snapshots, or passive browsing.
- Finding a bug does not end the sweep. Keep working the route list until the budget is spent or the list
  is exhausted. Multiple verified, non-duplicate findings may be submitted from one sweep.

## The preview runs against the shared dev-next backend

The per-PR preview is a frontend shell only. Every request it makes goes to the **shared `dev-next`
backend, with shared data, that other engineers and other PR previews are using right now.** There is no
sandbox and no reset. Treat every write as a write to someone else's working environment, because it is.

- Prefer read-only verification. Reach for a state change only when it is the only way to exercise the
  behavior the route's justification identifies.
- Only make a change that is reversible by this test account acting alone, in this session, within the
  time box. If you cannot describe the exact undo before you act, do not act.
- Only touch records you created in this run. Name them identifiably, for example
  `bugspray-pr-<PR_NUMBER>-<timestamp>`, so a human can find and remove anything you leave behind.
- Never modify or delete a record you did not create, another user's data, shared or organization-level
  settings, integration connections, credentials, billing, or scheduled jobs.
- Never trigger an action that sends outbound email, Slack messages, webhooks, or notifications to real
  people. Those escape the environment entirely and cannot be undone.
- Avoid bulk operations. Prefer the smallest, least destructive variant of the action under test.
- Do not assume state you observe was created by you, and do not assume state you created is still yours.
  Another sweep, another preview, or a person may be acting on the same data concurrently. Verify by your
  own identifier before you modify or delete anything.
- Restore the original state before finishing. Verify the restoration after a fresh reload, not from
  the post-action view.
- State the restoration outcome explicitly in the run summary. If a restoration failed or is uncertain,
  say so prominently and list the exact identifiers of what you left behind so a human can clean up.
  A silent failure to restore is worse than the bug you were chasing.

## Out of scope on a preview

- **Do not attempt onboarding, sign-up, or any accountless flow.** An accountless user is redirected to a
  hardcoded onboarding host that the preview does not serve and the discovery session cannot reach. The
  redirect is expected preview behavior, not a defect: do not investigate it and do not report it.
- Do not report the preview host being unreachable at a path the SPA does not route, infrastructure-level
  responses from the preview deployment, or anything whose cause is the preview mechanism rather than the
  application.
- Do not report backend behavior as PR-caused. The backend is shared and is not built from this PR.

## Findings

Only pursue findings that meet the live reporting guide's finding bar. Because this sweep has no
baseline environment, report what the preview does without claiming that the pull request caused it.
Establish intended behavior with authoritative product evidence, reproduce from a plausible,
user-reachable known state, and verify after fresh navigation or reload. A direct route may be setup, but
direct navigation alone cannot be the reported defect.

For model-related observations, follow the live guide's model-quality policy. Publish only with
evidence of an application-owned failure; repeated reasoning mistakes alone do not establish one. Keep
unclear cases as investigation notes, preserve security/privacy findings under the existing rules,
and do not treat a stronger model avoiding the symptom as proof that the application is correct.

For each candidate, follow the live guide through authenticated discovery, duplicate checking,
deterministic repro validation, submission, validation waiting, and retained-video review. Treat
discovery screenshots and recordings as inspection aids only. Do not describe a finding as submitted or
published until Bugspray reports that validation passed. Directed routes often revisit known findings, so
the guide's duplicate check remains mandatory before every submission.

Build every repro URL from the `APP_BASE_URL` environment variable supplied by the runner. Never hard-code
`<PREVIEW_URL>`; the preview is deleted when the pull request closes.

Preserve this gate's PR-specific metadata on every submitted finding:

- Include `pr-<PR_NUMBER>` in `tags`.
- Set `sourceRunId` to `<BUGSPRAY_RUN_ID>`.
- Set `appBaseUrl` to `<PREVIEW_URL>` and `url` to the exact preview URL where the behavior occurred.
- Set `authentication` to `{ mode: "profile", profileId: <selected profile ID> }` for protected findings.
- In the Evidence section, record `<HEAD_SHA>` and the equivalent path on the durable tenant host so the
  finding remains actionable after preview teardown.

Findings land in the normal inbox alongside every other finding.

Do not abandon a candidate solely because a locator is ambiguous. Within the time box, use snapshots,
scoped semantic or CSS locators, normal product controls, and observable URL or rendered-content state to
find a deterministic interaction path.

## Session recovery

If a browser or evidence call reports that the discovery browser disconnected, is recovering, or is
queued or starting, poll `get_discovery_session` with the exact discovery session ID in the `sessionId`
argument for up to 60 seconds until it is ready or finished. When it is ready, call `browser_snapshot`
before continuing. The interrupted command may have completed, so continue from the observed state instead
of automatically replaying it. If any browser, evidence, or stop call says "Discovery session not found,"
check that exact discovery session ID once and treat an already-finished session as successful cleanup;
otherwise follow the same recovery workflow. Call `submit_feedback` only when recovery remains
unready after 60 seconds, finishes with an error, or the first post-recovery snapshot fails, and include
the `sessionId`, failed tool, exact error, and final session status.

Recovery time counts against the time box. It does not extend it.

## Cleanup and run summary

Always call `stop_discovery_session` with that same discovery session ID in the `sessionId` argument when
the sweep finishes or becomes blocked. If cleanup cannot be confirmed, say so in the run summary.

The run summary must state, factually and without a verdict:

- Which routes from `<ROUTE_TABLE>` were visited and which workflows were completed on each.
- Which routes were not reached, and why — time box, blocker, or unreachable.
- Every state change made, and whether restoration was confirmed after a fresh reload.
- Any residue left behind, by exact identifier.
- Finding IDs submitted, and any unverified observations dropped at the ceiling.
- Whether discovery cleanup was confirmed.

If no qualifying bugs are found, submit nothing and report that the sweep completed with no findings.
That is a normal and frequent outcome, and it is not a statement about the pull request.
