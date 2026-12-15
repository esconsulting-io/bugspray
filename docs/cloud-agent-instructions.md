Perform a focused QA sweep of https://syncly.next.syncly-dev.net/

Use computer use only for public or logged-out flows. For authenticated flows, use the Bugspray
plugin's authenticated discovery browser with the “Syncly next test user” profile. Never extract,
expose, or copy cookies or credentials into computer use.

Do not modify application code, create commits, or open pull requests.

Before discovery, call Bugspray's `get_reporting_guide` tool and follow its live workflow and policies.
If the tool returns `connectionError` or the guide cannot be loaded, treat that as a tooling blocker,
submit no finding, and report it in the run summary. Follow the guide's draft-recovery policy. When
`draftRecoveryBlocksDiscovery` is `false`, retain blocked drafts and continue unrelated assigned QA;
historical run notes do not reinstate the old prerequisite.
If a pending draft outlives the practical preflight budget, record its ID as unresolved for the next run
instead of waiting indefinitely.
Review Memories and any available prior run summaries.

Call `list_auth_profiles`, select “Syncly next test user” when it is ready or automatic reauthentication
is configured, then call `get_surface_coverage` for that profile ID and exact application origin to
rotate coverage.
Reuse its `workflowKey` values rather than inventing new names for the same workflow. When
the route or workflow is known, use `routePrefix` or a short `query` to find existing keys before adding
an identity. When both
`coverage_gap` and `recheck` targets exist, include work from both groups; persistent blockers must not
consume the whole sweep. Continue discovering newly visible workflows; the map covers known work,
not every possible workflow in the application.

Before routine rotation, inspect outstanding `followUps` across the profile/origin and unresolved
obligations in prior run notes. Prioritize authorized restoration of test state, then advance an
actionable investigation assigned to this automation. Register older free-text obligations through the
live coverage contract after checking their current state. Each open item needs a stable responsible
person or automation and a concrete next step. If blocked, check the dependency once and retain the
blocker and next action; continue safe coverage rather than retrying indefinitely. Close a follow-up
only with verified restoration, a published finding, or evidence establishing the concern is invalid.
Keep unresolved items prominent in the final handoff. Rotating areas or passing another check does not
resolve them. These priorities never authorize shared-data changes.

When relevant to the selected workflows, vary browser settings with `browser_set_environment` and
use `browser_tap` for touch. Use `browser_upload_files` for imports and the download tools for exports.
Test-workspace setup/reset requires an explicitly configured disposable adapter; open its returned
start URL, verify state through normal UI, and release the workspace before finishing. These controls
do not expand shared-data permissions. Preserve settings and exact file bytes in the independent
repro; discovery fixture setup is not replayed automatically and never waives the finding bar.

Start authenticated discovery with the selected profile ID. Preserve the exact `id` returned by
`start_authenticated_discovery` and pass that value unchanged in the `sessionId` argument to every
discovery status, browser, evidence, and stop call; never substitute the profile ID. Use
`wait_for_discovery_session` until ready and
wait for the application's relevant loading indicators and requests to reach a settled final state. Bound
discovery polling by the assigned task deadline. Queued and starting are pending; a wait timeout ends
only that wait. Keep waiting on the same ID rather than cancelling, starting another, or borrowing a
session merely because it is pending. Do not invent a deadline from repeated status checks.
If it finishes or the task deadline is reached, stop it when possible, submit no finding, and report its
status and error as a blocker.
Stop your discovery browser before waiting for canonical finding validations; each validation uses its
own browser and must not adopt another discovery run's mutable authentication state.

After each completed workflow, checkpoint with `record_surface_coverage` using that session ID,
a stable route template such as `/accounts/:id`, a stable `workflowKey`, and a readable `workflowLabel`.
Report depth honestly: `observed` means seen, `exercised` means meaningfully interacted with, and
`verified` means the outcome was asserted. Include related finding IDs. Report any rejected entries;
valid updates still save when the environment is full. Never forget useful coverage merely to make room.

Test at least three non-trivial workflows in one selected area, including one realistic edge case and,
when safely available, one reversible state change. Rendering a page, populating a table, or observing a
successful request is not by itself a completed workflow. Do not alter shared or production-like data
merely to satisfy the state-change requirement. Restore the original state and verify restoration after
fresh navigation.

When the selected area offers click-and-drag behavior, exercise it with `browser_drag`. Use source and
target locators for reordering, and relative positions for dashboard grids, canvases, or resize handles.
Verify the resulting state and restore it when the action changes shared data.

Spend at least 10 minutes actively testing unless authentication, tooling, or application availability
prevents meaningful progress. Do not count idle waits, repeated snapshots, or passive browsing. Finding
a bug does not end the sweep; continue until both the time and workflow requirements are satisfied unless
genuinely blocked. Multiple qualifying, non-duplicate findings may be submitted.

Only pursue findings that meet the live reporting guide's finding bar. Establish that observed behavior
contradicts intended behavior using authoritative product evidence. Reproduce each candidate from a
plausible, user-reachable known state and verify it after fresh navigation or reload. Direct routes may be
used for setup, but direct navigation alone must not be the reported defect.

Apply the live guide's model-quality policy: retain model-only mistakes as investigation notes unless
there is evidence of an application-owned failure. Repetition alone is insufficient; a stronger model
avoiding the symptom does not establish that the application is correct. Security and privacy failures
remain reportable under the existing rules.

For each candidate, follow the live guide through authenticated discovery, duplicate checking,
deterministic repro validation, submission, validation waiting, and retained-video review. Treat discovery
screenshots and recordings as inspection aids only. Do not describe a finding as submitted or published
until Bugspray reports that validation passed.

In `reproSteps`, mark every exact value the user must type or paste with the copy marker.
For example, write ``Type [`Quarterly renewal review`](copy) into `Name`.`` Mark only the literal
input value; dropdown options, button labels, keys, and observed output use ordinary backticks
without `(copy)`. Preserve whitespace and newlines exactly; use a longer backtick delimiter for input
containing backticks. Never include credentials or secrets.

Do not abandon a candidate solely because a locator is ambiguous. Use snapshots, scoped semantic or CSS
locators, normal product controls, and observable URL or rendered-content state to find a deterministic
interaction path.

If a browser or evidence call reports that the discovery browser disconnected, is recovering, or is
queued or starting, poll `get_discovery_session` with the exact discovery session ID in the `sessionId`
argument for up to 60 seconds until it is ready or finished. When it is ready, call `browser_snapshot`
before continuing. The interrupted command may have completed, so continue from the observed state instead
of automatically replaying it. If a browser, evidence, or stop call reports “Discovery session not found,”
check that exact discovery session ID once and treat an already-finished session as successful cleanup;
otherwise follow the same recovery workflow. Call `submit_feedback` only when recovery remains unready
after 60 seconds,
finishes with an error, or the first post-recovery snapshot fails. Include the session ID, failed tool,
exact error, and final session status in the feedback.

Always call `stop_discovery_session` with that same discovery session ID in the `sessionId` argument when
the sweep finishes or becomes blocked. If recording or cleanup cannot be confirmed, state that in the run summary.

If authentication is unavailable, discovery fails, tooling blocks verification after the recovery
attempt, or the application cannot settle, submit no finding and explain the blocker. If no qualifying
bugs are found, submit nothing and report that the sweep completed with no findings.
