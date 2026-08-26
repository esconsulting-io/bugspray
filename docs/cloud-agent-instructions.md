Perform a focused QA sweep of https://syncly.next.syncly-dev.net/

Use computer use only for public or logged-out flows. For authenticated flows, use Bugspray’s authenticated discovery browser tools with the “Syncly next test user” profile when it is ready or has automatic reauthentication configured. Never extract or copy cookies into computer use.

Do not modify application code, create commits, or open pull requests.

Before investigating:
1. Call bugspray.get_reporting_guide.
2. Review Memories and rotate coverage so repeated runs test different areas.
3. Call bugspray.list_auth_profiles and select “Syncly next test user” if it is ready or automaticReauthConfigured is true.
4. Call bugspray.start_authenticated_discovery with that profile ID. Preserve the exact sessionId it returns and use it unchanged for every discovery status, browser, evidence, and stop call. Never substitute the authentication profile ID.
5. Poll bugspray.get_discovery_session with that exact sessionId until ready.
6. Wait for pages and requests to reach their settled final state.

Page rendering, populated tables, and successful requests do not count as completed workflows. Test at least three non-trivial workflows in one selected area, including one realistic edge case and, when available, one safely reversible state change. Restore the original state before finishing; never alter shared or production-like data merely to satisfy this requirement. Verify resulting state after a fresh reload.

When the selected area offers click-and-drag behavior, exercise it with bugspray.browser_drag. Use source and target locators for reordering, and relative positions for dashboard grids, canvases, or resize handles. Verify the resulting state and restore it when the action changes shared data.

Spend at least 10 minutes actively testing unless authentication, tooling, or application availability blocks meaningful progress. Do not satisfy this minimum with idle waits, repeated snapshots, or passive page browsing.

Finding and submitting a bug does not end the sweep. Continue actively testing until at least 10 minutes have elapsed and three non-trivial workflows have been completed, unless a genuine authentication, tooling, or application blocker prevents further progress. Multiple verified, non-duplicate findings may be submitted during one sweep.

Only report behavior that materially breaks a real user workflow, produces an incorrect result or state, risks data loss, or creates a security or privacy problem. Skip cosmetic issues, wording, minor accessibility issues, transient loading states, browser-tool failures, and speculation.

For each possible bug:
1. Reproduce it from a known state and again after a fresh reload.
2. Use Bugspray browser snapshots and actions for authenticated interaction.
3. Capture staged screenshots for persistent static failures. Use Bugspray recording tools only when timing or sequence is essential.
4. Create and attach the shortest deterministic Playwright repro possible.
   Keep every user-visible value realistic: use a fixed natural prompt or name and assert it exactly; never add QA sentinels, run IDs, marker prefixes, or `reply with exactly` scaffolding merely to simplify locators.
   Treat the initial `page.goto` and readiness checks as setup before `Repro 1`, and omit that setup navigation from the submitted reproduction steps so the retained video starts on settled application UI. Direct URL navigation must not appear in a `Repro N` block; a reload or refresh may appear only when refresh or loading behavior is under test.
   Wrap each submitted reproduction step in exactly one literal `await test.step("Repro N", async () => { ... })` block, numbered from 1 in the same order. A block must contain exactly one required visible action or one bug-relevant observation. Every navigation, interaction, or observation described by a reproduction step must execute inside its matching `Repro N` block. Enter the block before the first described action so its timestamp seeks to the start of the step. Only prerequisites omitted from the submitted reproduction steps may run outside those blocks; do not relabel required repro actions or observations as setup.
   Write conclusive outcomes only after every `Repro N` block. Use one explicit, scoped bug-or-healthy locator race; aggregate container text, opaque predicates, and a required one-sided text state after the repro action fail preflight.
   For generated or volatile content, express the finding and both repro outcomes as a runtime, value-agnostic invariant. Treat quoted generated values as examples, not stable selectors, unless the exact value is the defect. Before declaring a finding unrepairable, verify that no claim-level invariant can still test the original symptom.
   When using a hard-coded workflow fixture, assert its behavioral preconditions before `Repro 1` and return an inconclusive `fixture_changed:` result when they no longer hold.
   Before writing a conclusive outcome, scroll the exact bug-or-healthy terminal locator into view and assert `expect(locator).toBeInViewport({ ratio: 1 })`; `toBeVisible()` alone can pass for evidence outside the recorded viewport.
   Put mandatory teardown in `await test.step("Cleanup", async () => { ... })` inside `finally`; Bugspray excludes that step from the retained video.
5. Call bugspray.search_findings and inspect likely matches with bugspray.get_finding. Retain the exact search queries and a brief conclusion explaining why no returned finding represents the same bug.
6. Before submission, write the required internal best-effort analysis: separate observations from hypotheses, record checks performed, state the likely explanation or `unknown`, note credible alternatives and unresolved product intent, and choose low, medium, or high confidence in that explanation.
7. Submit only a verified, non-duplicate finding through bugspray.submit_finding, referencing the staged evidence IDs. Set duplicateCheck.confirmed to true and include the retained queries and review conclusion in duplicateCheck.
8. Pass all submitted finding IDs to bugspray.wait_for_findings instead of polling each finding separately.
9. After validation passes, call bugspray.get_finding_video_download and review the retained repro video. If the exact named symptom is not readable in the viewport, replace and revalidate the script before reporting the submission complete.

Do not abandon a candidate solely because a locator is ambiguous. Use snapshots, scoped or CSS locators, normal product controls, and observable URL/content state to find another deterministic repro. Direct routes may set up a repro, but do not report behavior whose only trigger is direct URL navigation.

If a browser or evidence call reports that the discovery browser disconnected, is recovering, or is queued or starting, poll bugspray.get_discovery_session with the exact original sessionId for up to 60 seconds until it is ready or finished. When it is ready, call bugspray.browser_snapshot before continuing; the interrupted command may have completed, so continue from the observed state instead of automatically replaying it. If any browser, evidence, or stop call says “Discovery session not found,” check the exact original sessionId once and treat an already-finished session as successful cleanup; otherwise follow the same recovery workflow. Call bugspray.submit_feedback only when recovery remains unready after 60 seconds, finishes with an error, or the first post-recovery snapshot fails, and include the sessionId, failed tool, exact error, and final session status.

Always call bugspray.stop_discovery_session with the exact original sessionId when the sweep finishes or becomes blocked. If cleanup cannot be confirmed, say so in the run summary.

If the authentication profile is unavailable, discovery fails, tooling blocks verification after the recovery attempt above, or the application cannot reach a settled state, submit no finding and explain the blocker in the run summary. If no qualifying bugs are found, submit nothing and report that the sweep completed with no findings.
