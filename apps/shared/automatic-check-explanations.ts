/**
 * Plain-language meaning of every cause/blocker code the automatic registered-suite check can
 * publish. The codes stay the machine contract; this is what a PR author reads first.
 */
export type AutomaticCheckCategory = "your_pr" | "moved_on" | "environment" | "evidence_rejected" | "configuration" | "bugspray_error";
export type AutomaticCheckExplanation = { code: string; category: AutomaticCheckCategory; title: string; happened: string; next: string };

export const automaticCheckCategoryLabels: Record<AutomaticCheckCategory, string> = {
  your_pr: "Caused by this PR",
  moved_on: "Not caused by this PR: something changed while the suites were running",
  environment: "Not caused by this PR: preview, test environment or GitHub problem",
  evidence_rejected: "Not caused by this PR: Bugspray rejected the test evidence",
  configuration: "Not caused by this PR: Bugspray configuration",
  bugspray_error: "Not caused by this PR: Bugspray error"
};

const RERUN = "Re-run it by pushing a commit or commenting `/preview api=default` on the PR.";
const ESCALATE = "If it repeats, send this page to whoever operates Bugspray.";
type Entry = Omit<AutomaticCheckExplanation, "code">;
const e = (category: AutomaticCheckCategory, title: string, happened: string, next: string): Entry => ({ category, title, happened, next });

const exact: Record<string, Entry> = {
  candidate_inventory_missing_or_invalid: e("your_pr", "The suite manifest is missing or invalid",
    "This commit's `.bugspray/suites.json` could not be read or does not match the registered suites, so Bugspray cannot tell which suites to run.",
    "Update the branch from current main and keep `.bugspray/suites.json` intact."),
  baseline_missing_or_failed: e("your_pr", "PR Build Check failed for this commit",
    "Registered suites only run after this commit's own PR Build Check (type check, unit tests, build) passes. It failed or never ran.",
    "Open the PR Build Check on this commit, fix what it reports and push. The suites run automatically afterwards."),
  attempt_failed: e("your_pr", "A registered suite failed",
    "At least one registered browser suite ran against this commit's preview and failed.",
    "Open the suite run, check which suite failed and why, then fix and push."),
  attempt_partial: e("your_pr", "Not every registered suite produced a result",
    "Some suites ran but at least one did not report a result, so the set is incomplete.",
    `Open the suite run to see which suite stopped. ${RERUN}`),
  ci_run_failed_or_untrusted: e("environment", "The suite workflow failed, was cancelled or was not trusted",
    "The GitHub Actions run that executes the suites ended without success, or was not started the way Bugspray requires.",
    `Open the suite run. A test failure there is yours to fix; a runner or setup error is not. ${RERUN}`),
  standing_runner_main_changed: e("moved_on", "snc-spa main changed while the suites were running",
    "Suites run with the test runner from the current main branch. Another PR merged to main mid-run, so Bugspray could no longer prove which runner produced the result and discarded it. Your PR's tests did not fail.",
    RERUN),
  standing_pr_not_current_or_eligible: e("moved_on", "The PR changed while the suites were running",
    "A new commit was pushed, or the PR became a draft, was closed or was retargeted, before the result could be accepted. The result applies to an old state of the PR.",
    "Nothing to fix. The newest commit gets its own check."),
  stale_or_closed_candidate: e("moved_on", "The PR changed while the suites were running",
    "This commit is no longer the head of an open PR.", "Nothing to fix. The newest commit gets its own check."),
  candidate_or_acceptance_changed_during_collection: e("moved_on", "The PR changed while results were being collected",
    "The commit or its acceptance inputs changed after the suites ran.", "Nothing to fix. The newest commit gets its own check."),
  automatic_plan_not_current: e("moved_on", "The test plan went out of date",
    "The saved suite plan no longer matches this commit's files or the suite registry.", RERUN),
  standing_policy_changed: e("moved_on", "Bugspray's execution policy changed mid-run",
    "The standing policy on snc-spa main changed after the suites were dispatched, so the old authorization no longer applies.", RERUN),
  standing_authorization_changed: e("moved_on", "Bugspray's execution policy changed mid-run",
    "The authorization the run was started under no longer matches current policy.", RERUN),
  standing_policy_or_selection_changed: e("moved_on", "The suite selection or policy changed mid-run",
    "The selected suites or delivery policy differ from what the run was started with.", RERUN),
  standing_binding_changed: e("moved_on", "The preview or API changed while the suites were running",
    "Bugspray re-checks the preview, API deployment and policy after the run. One of them changed (for example the preview was redeployed or Dev Next released), so the result no longer describes the current environment.",
    RERUN),
  automatic_check_request_superseded: e("moved_on", "A newer run replaced this one", "A newer suite request for this commit took over the check.", "Nothing to fix; follow the newer run."),
  standing_preview_unavailable: e("environment", "The PR preview could not be reached",
    "Bugspray could not load the PR preview site or the API it uses.", `Check the SPA preview comment on the PR. ${RERUN}`),
  standing_preview_not_ready: e("environment", "The PR preview was not ready",
    "No successful preview deployment for this exact commit was found, or the baseline was still running.", `Wait for the preview deployment to finish. ${RERUN}`),
  automatic_preview_unavailable: e("environment", "The PR preview was not ready",
    "No qualified preview for this commit was available when Bugspray re-checked it.", `Wait for the preview deployment to finish. ${RERUN}`),
  standing_api_not_qualified: e("environment", "The selected API preview is not usable",
    "The API PR preview is missing, expired, not ready, or lacks the required core/search capabilities.", "Fix or refresh the selected API preview, or comment `/preview api=default` to use Dev Next."),
  standing_deployment_proof_stale: e("environment", "Dev Next did not prove its deployment in time",
    "Bugspray reads Dev Next's deployment proof before trusting a run. It was stale or missing.", RERUN),
  standing_pair_remaining_lifetime_insufficient: e("environment", "The API preview expires too soon",
    "The selected API preview has under 12 minutes left, which is not enough for a full suite run.", "Refresh the API preview, then re-run."),
  standing_preview_publication_expired: e("environment", "The PR preview has expired",
    "GitHub deleted this commit's preview deployment record after its retention period, so Bugspray can no longer prove what the preview serves.",
    `Redeploy the preview. ${RERUN}`),
  standing_preview_failed: e("environment", "The PR preview deployment failed",
    "The SPA preview deployment for this commit did not succeed, so there is no preview to test.", `Check the preview deployment run on the PR. ${RERUN}`),
  standing_publication_artifact_missing: e("environment", "The preview publication record is missing",
    "The preview deployment did not leave the artifact Bugspray uses to prove what it published.", `Redeploy the preview. ${RERUN}`),
  automatic_wait_timeout: e("environment", "The suite plan or PR preview never became ready",
    "Bugspray waited an hour for this commit's suite plan and a qualified PR preview before starting the suites. The blocker below says which one never arrived.",
    `Check the PR Build Check and the SPA preview comment on the PR. ${RERUN}`),
  waiting_for_plan: e("environment", "Waiting for the suite plan", "Bugspray could not produce a suite plan for this commit.", `${RERUN} ${ESCALATE}`),
  waiting_for_preview: e("environment", "Waiting for a qualified PR preview",
    "No preview deployment that Bugspray can verify for this exact commit was available, or the PR Build Check was still running.", `Wait for the preview deployment to finish. ${RERUN}`),
  waiting_for_selection: e("environment", "Waiting for the selected preview backend",
    "The backend chosen with `/preview api=...` was never deployed to this PR's preview.", "Re-send the `/preview` comment or comment `/preview api=default`."),
  ci_evidence_timeout: e("environment", "Suite results never arrived",
    "The suite run did not produce readable evidence within an hour.", `Open the suite run to see whether it stalled. ${RERUN}`),
  ci_result_not_readable_after_run_completed: e("environment", "The run finished but its result could not be read",
    "The suite workflow completed, but Bugspray could not find or read its result artifact.", `${RERUN} ${ESCALATE}`),
  provider_timeout: e("environment", "GitHub or the preview timed out", "A call Bugspray needed did not answer in time.", RERUN),
  standing_selected_pass_required: e("evidence_rejected", "The result was not a full, unskipped pass",
    "Every suite the plan selected must run at least one test with nothing skipped. This result did not meet that.", `Open the suite run. ${RERUN}`),
  standing_result_binding: e("evidence_rejected", "The result did not match the run it came from",
    "The result envelope's run, attempt or request did not match the GitHub run Bugspray observed.", ESCALATE),
  standing_untrusted_run: e("evidence_rejected", "The suite run was not started by Bugspray",
    "The run's workflow, branch, actor or attempt did not match how Bugspray dispatches suites.", ESCALATE),
  standing_duplicate_remote_runs: e("evidence_rejected", "Two runs claimed the same request", "More than one suite run carries this request's ID.", ESCALATE),
  ci_dispatch_blocked: e("configuration", "Bugspray could not start the suites", "The suite run was refused before dispatch.", `See the blockers below. ${ESCALATE}`),
  standing_policy_disabled: e("configuration", "Automatic suites are switched off", "The standing execution policy is disabled or has expired.", "Ask the Bugspray operator to renew the policy."),
  standing_policy_disabled_or_incomplete: e("configuration", "Automatic suites are switched off", "The standing execution policy is disabled, expired or incomplete.", "Ask the Bugspray operator to renew the policy."),
  standing_policy_disabled_expired_or_changed: e("configuration", "Automatic suites are switched off or changed", "The standing execution policy is disabled, expired, or changed after dispatch.", "Ask the Bugspray operator to check the policy."),
  standing_pair_not_authorized: e("configuration", "The selected API preview is not allowed", "The standing policy does not authorize running against that API PR.", "Comment `/preview api=default`, or ask the operator to allow that API PR."),
  standing_default_backend_not_authorized: e("configuration", "Dev Next is not allowed by this policy", "The standing policy does not authorize the default Dev Next backend.", "Ask the Bugspray operator."),
  mandatory_smoke_unavailable: e("configuration", "No mandatory smoke suite is configured", "The plan has no required smoke suite, so nothing can establish a pass.", "Ask the Bugspray operator."),
  automatic_plan_blocked: e("evidence_rejected", "The suite plan was blocked", "The plan did not satisfy execution requirements. The recorded blockers identify what was rejected.", ESCALATE),
  stale_candidate_input_inventory_or_policy: e("moved_on", "The planning inputs changed", "The PR description, candidate, suite inventory or policy changed during planning. No stale plan was dispatched.", "Bugspray automatically recollects current inputs and retries within the planning deadline."),
  current_identity_unavailable: e("environment", "The current planning inputs could not be verified", "A current-input read failed before the plan could be accepted. No unverified plan was dispatched.", "Bugspray automatically retries within the planning deadline."),
  automatic_plan_missing_mandatory_suites: e("configuration", "The plan omitted required suites", "The selected suite list did not include every mandatory suite in the reviewed execution policy.", ESCALATE),
  automatic_plan_inventory_mismatch: e("configuration", "The plan's inventory did not match the execution policy", "The observation suite IDs differed from the reviewed execution policy.", ESCALATE),
  invalid_plan_blocker: e("bugspray_error", "The plan contained an invalid diagnostic", "A blocker was not a bounded diagnostic code and was redacted from the report.", ESCALATE),
  catalog_unavailable: e("environment", "The workflow catalog was unavailable", "Bugspray could not verify the workflow catalog required for this plan.", RERUN),
  ci_dispatch_delivery_unknown: e("environment", "Bugspray could not confirm the suite run started",
    "The dispatch request may or may not have reached GitHub Actions, so Bugspray will not send it again.", `Check the Records workflow runs. ${RERUN}`),
  automatic_plan_binding_invalid: e("bugspray_error", "The suite plan did not match this commit", "The saved plan was made for a different commit or repository scope.", `${RERUN} ${ESCALATE}`),
  records_repository_not_approved: e("configuration", "This repository is not approved for automatic suites", "Bugspray only runs registered suites for the approved snc-spa repository.", ESCALATE),
  invalid_automatic_target: e("bugspray_error", "Bugspray was asked to check an invalid PR", "The PR number it received was not valid.", ESCALATE),
  unexpected_error: e("bugspray_error", "Bugspray hit an unexpected error", "An internal error without a known code stopped evaluation.", `${RERUN} ${ESCALATE}`),
  invalid_provider_response: e("bugspray_error", "GitHub or the preview returned an unexpected response", "A response did not have the shape Bugspray expects.", `${RERUN} ${ESCALATE}`)
};

const families: [RegExp, Entry][] = [
  [/^ci_[a-z_]+_unavailable$/, e("environment", "Bugspray could not read the current state", "A GitHub, preview or policy read failed while checking the result.", RERUN)],
  [/^records_github_rate_limited$/, e("environment", "GitHub rate limited Bugspray", "GitHub asked Bugspray to slow down, so an API call was refused.", RERUN)],
  [/^records_github_http_(?:5\d\d|429|403)$/, e("environment", "GitHub was unavailable or rate limited", "A GitHub API call failed with a server or rate-limit error.", RERUN)],
  [/^records_github_http_\d+$/, e("bugspray_error", "A GitHub request was refused", "GitHub refused a request Bugspray made (for example a missing permission or a resource that no longer exists).", ESCALATE)],
  [/^records_artifact_not_ready$/, e("environment", "A run's artifact was not ready yet", "GitHub listed the artifact but had not finished making it downloadable. Bugspray retries on its next pass.", RERUN)],
  [/^(?:records_artifact_|actions_archive_|actions_body_missing|standing_artifact_missing)/, e("environment", "The suite result artifact could not be downloaded", "The result artifact was missing, expired, too large or malformed.", `${RERUN} ${ESCALATE}`)],
  [/^shared_fixture_/, e("evidence_rejected", "Test data cleanup could not be proven", "Suites must prove they only touched and then removed their own private test data. That proof was missing or incomplete, so the pass cannot be trusted.", `Open the suite run's cleanup step. ${ESCALATE}`)],
  [/^standing_publication_/, e("environment", "The preview deployment record looks wrong", "The preview deployment run was not the kind Bugspray accepts as proof.", ESCALATE)],
  [/^(?:standing_|records_dispatch_|records_standing_|automatic_runner_)/, e("configuration", "Bugspray refused to trust this run", "A safety check on the run's identity or policy failed.", ESCALATE)],
  [/^suite_ci_provider_(?:deadline|unavailable)$/, e("environment", "GitHub did not answer in time", "Reading or starting the suite run timed out or failed.", RERUN)],
  [/^suite_ci_(?:scope_mismatch|corrupt_receipt)$/, e("bugspray_error", "Bugspray's stored result is inconsistent", "A stored suite result failed Bugspray's integrity checks.", ESCALATE)],
  [/^(?:automatic_check_|automatic_discovery_|selection_)/, e("bugspray_error", "Bugspray could not update this check", "Publishing or tracking this check failed.", `${RERUN} ${ESCALATE}`)],
  [/^attempt_(?:blocked|invalidated|not_run|missing)$/, e("environment", "No usable suite result was recorded", "The run did not leave a result Bugspray could accept. The blockers below say why.", RERUN)]
];

/** Explain a cause or blocker code. Accepts the stored `reason:cause` form and `prefix:code` blockers. */
export function explainAutomaticCheckCode(raw: string): AutomaticCheckExplanation {
  const code = raw.includes(":") ? raw.split(":").at(-1)! : raw;
  const entry = exact[code] ?? families.find(([pattern]) => pattern.test(code))?.[1];
  return { code, ...(entry ?? e("bugspray_error", "Unrecognised Bugspray result", `Bugspray reported \`${code}\`, which has no explanation yet.`, ESCALATE)) };
}
