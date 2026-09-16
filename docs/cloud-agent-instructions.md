Perform a focused QA sweep of https://syncly.next.syncly-dev.net/

Use computer use only for public or logged-out flows. For authenticated flows, use the Bugspray
plugin's authenticated discovery browser with the “Syncly next test user” profile. Never extract,
expose, or copy cookies or credentials into computer use.

Do not modify application code, create commits, or open pull requests.

Before discovery, call Bugspray's `get_reporting_guide` tool and follow its live workflow and policies.
If the tool returns `connectionError` or the guide cannot be loaded, treat that as a tooling blocker,
submit no finding, and report it in the run summary. Handle validation drafts as the guide directs before
new discovery. If a pending draft outlives the practical preflight budget, record its ID as unresolved for
the next run instead of waiting indefinitely. Review Memories and any available prior run summaries, then use
them with the returned `surfaceCoverage` to rotate coverage. Call
`get_surface_coverage` with the selected profile or route prefix when a narrower view helps. Prioritize
observed-only and least recently verified workflows while still mapping newly visible routes.

Call `list_auth_profiles`, select “Syncly next test user” when it is ready or automatic reauthentication
is configured, and start authenticated discovery with its profile ID. Preserve the exact `id` returned by
`start_authenticated_discovery` and pass that value unchanged in the `sessionId` argument to every
discovery status, browser, evidence, and stop call; never substitute the profile ID. Poll until ready and
wait for the application's relevant loading indicators and requests to reach a settled final state. Bound
initial discovery polling to 60 seconds. If the session finishes or remains unready, stop it when possible,
submit no finding, and report its status and error as a blocker.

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

For each candidate, follow the live guide through authenticated discovery, duplicate checking,
deterministic repro validation, submission, validation waiting, and retained-video review. Treat discovery
screenshots and recordings as inspection aids only. Do not describe a finding as submitted or published
until Bugspray reports that validation passed.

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

Before cleanup, call `record_surface_coverage` with every route and workflow actually covered in this run.
Use stable route templates such as `/accounts/:id`; recognizable record IDs are normalized automatically and
each top-level route family has a hard safety limit. Choose `observed`, `exercised`, or `verified`
without overstating the evidence, and include any submitted finding IDs. Always call `stop_discovery_session`
with that same discovery session ID in the `sessionId` argument when the sweep finishes or becomes blocked.
If coverage recording or cleanup cannot be confirmed, state that in the run summary.

If authentication is unavailable, discovery fails, tooling blocks verification after the recovery
attempt, or the application cannot settle, submit no finding and explain the blocker. If no qualifying
bugs are found, submit nothing and report that the sweep completed with no findings.
