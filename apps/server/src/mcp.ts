import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, type CallToolResult, type ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { reproInputGuidance } from "../../shared/repro-inputs.js";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, openAsBlob } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { slackRetestSchema } from "./slack-retests.js";
import { DESCRIPTION_SECTION_LABELS, missingDescriptionSections } from "../../shared/descriptions.js";
import { FINDING_SEVERITY_BUCKETS, type FindingSeverityLevel } from "../../shared/severity.js";
import {
  FINDING_ANALYSIS_CONFIDENCES,
  MCP_SETTABLE_FINDING_STATUSES,
  type AuthProfile,
  type Settings
} from "../../shared/types.js";
import { createMcpArtifactDownloadUrl } from "./access.js";
import { agentFeedbackSchema } from "./validation.js";
import { surfaceForgetSchema, surfaceReadSchema, surfaceRecordSchema, surfaceScopeSchema } from "./surface-coverage.js";
import { registerCatalogVideoTools } from "./catalog-video-mcp.js";
import { registerSuitePlanningTool } from "./suite-planning-mcp.js";
import { selectUiRulesInputSchema, uiReviewInputSchema, type SelectUiRulesInput, type UiReviewInput } from "../../shared/ui-review.js";
import { catalogMcpCall } from "./catalog-mcp-call.js";
import { registerCatalogTools } from "./catalog-mcp.js";
import { registerDesignRuleTools } from "./design-rule-mcp.js";
import { registerBlueprintTools } from "./blueprints-mcp.js";
import { registerPreflightTools, type PreflightMcp } from "./preflight-mcp.js";
import { validateReproScript, type ReproScriptPreflight } from "./repro-script-preflight.js";
import {
  isRemoteBugsprayUrl,
  prepareUpload,
  type UploadField,
  uploadStagedFiles
} from "./staged-upload-client.js";

const rootDir = typeof import.meta.dirname === "string" ? path.resolve(import.meta.dirname, "../../..") : "/";
const localAuthProcesses = new Map<string, ChildProcess>();
const MAX_REPRO_SCRIPT_BYTES = 2 * 1024 * 1024;
const MAX_INLINE_ARTIFACT_BYTES = 25 * 1024 * 1024;
const MAX_INLINE_ARTIFACT_BASE64_LENGTH = Math.ceil(MAX_INLINE_ARTIFACT_BYTES / 3) * 4;
const API_REQUEST_TIMEOUT_MS = 120_000;
const MCP_ACTIVITY_REQUEST_TIMEOUT_MS = 2_000;
const STATUS_WAIT_POLL_INTERVAL_MS = 2_000;
const waitTimeoutSecondsSchema = z.number().int().min(1).max(55).default(45);
const RUNTIME_IDENTITY_MAX_LENGTH = 100;

type ArtifactMode = "path" | "inline";

/** End only the wait when its deadline expires; leave the underlying job untouched. */
async function waitForMcpState<T>(read: () => Promise<T>, isComplete: (state: T) => boolean, timeoutSeconds: number) {
  const deadline = Date.now() + timeoutSeconds * 1_000;
  while (true) {
    const state = await read();
    if (isComplete(state)) return { state, timedOut: false };
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return { state, timedOut: true };
    await new Promise((resolve) => setTimeout(resolve, Math.min(STATUS_WAIT_POLL_INTERVAL_MS, remainingMs)));
  }
}

export type BugsprayMcpServerOptions = {
  apiBaseUrl?: string;
  apiToken?: string;
  apiRequest?: (pathname: string, init?: RequestInit) => Promise<unknown>;
  artifactMode?: ArtifactMode;
  localAuthentication?: boolean;
  authenticatedDiscovery?: boolean;
  surfaceCoverageEnabled?: boolean;
  draftRecoveryBlocksDiscovery?: boolean;
  publicBaseUrl?: string;
  reviewUi?: (input: UiReviewInput) => Promise<Record<string, unknown>>;
  selectUiRules?: (input: SelectUiRulesInput) => Promise<Record<string, unknown>>;
  activityActor?: { id?: string; name: string };
  preflight?: PreflightMcp;
};

type ObservableToolRequest = {
  params: { name: string; arguments?: Record<string, unknown> };
};
type ObservableToolHandler = (
  request: ObservableToolRequest,
  extra: unknown
) => CallToolResult | Promise<CallToolResult>;
const realisticInputGuidance =
  "Deterministic does not mean synthetic: every value visibly entered or created in the product must read like plausible user data. Do not add QA sentinels, run IDs, marker prefixes, or instructions such as 'reply with exactly ...' merely to simplify assertions; use a fixed natural value and assert it exactly instead.";
const missingFeaturePolicy = (reportMissingFeatures: boolean) => reportMissingFeatures
  ? "- Missing or unimplemented capabilities may be submitted only when they materially impair a real user workflow. Prefix the title with `[Feature gap]`, state that no shipped contract promises the capability, and describe the gap without calling it a regression or broken existing behavior."
  : "- Missing or unimplemented capabilities are product ideas, not bugs. Do not submit a finding when the observation merely lacks persistence, warnings, restoration, filtering, export, or another capability that no authoritative product contract promises.";
const productIntentPolicy = (reportMissingFeatures: boolean) => reportMissingFeatures
  ? "- For claims that shipped behavior is broken, establish that the observation contradicts intended behavior using the strongest available authoritative product evidence, such as explicit requirements or UI copy, documented contracts and scope or ownership rules, or expected-behavior tests. Source code may explain the implementation but does not by itself prove product intent. Reproduction proves occurrence, not defect. If intent remains unclear or evidence conflicts, do not present the claim as broken existing behavior."
  : "- Before submitting, establish that the observed behavior contradicts intended behavior using the strongest available authoritative product evidence, such as explicit requirements or UI copy, documented contracts and scope or ownership rules, or expected-behavior tests. Source code may explain the implementation but does not by itself prove product intent. Reproduction proves occurrence, not defect. If intent remains unclear or evidence conflicts, investigate further or do not submit.";
const findingAnalysisGuidance =
  "Before submission, write a best-effort analysis that separates observed facts from hypotheses. State the checks performed, the likely explanation or `unknown`, credible alternative explanations, any unresolved product-intent question, and investigation limitations. Do not invent a root cause to sound certain.";
const runtimeIdentityGuidance =
  `Every submit_finding call must provide the exact runtime model name and configured reasoning effort in modelName and reasoningEffort. Inspect the current runtime metadata or configuration immediately before submission. Preserve the runtime's labels, do not use a task, role, client, or invented persona, and use \`unknown\` for either value that the runtime does not expose. The combined \`modelName, reasoningEffort\` label must be at most ${RUNTIME_IDENTITY_MAX_LENGTH} characters.`;
const findingBar = (reportMissingFeatures: boolean) => `Finding bar:
- Pursue findings only when observed behavior breaks or materially impairs a real user workflow, produces an incorrect result or state, risks data loss, or creates a security or privacy failure.
${productIntentPolicy(reportMissingFeatures)}
${missingFeaturePolicy(reportMissingFeatures)}
- Do not publish findings attributable only to model quality, such as reasoning mistakes, hallucinations, or wording preferences. Require evidence of an application-owned failure, for example dropped context, incorrect tool data, broken orchestration, or mishandling valid model output. Repetition alone is insufficient; retain unclear cases as investigation notes. Security and privacy failures remain reportable under the existing rules.
- A stronger model avoiding the symptom does not establish that the application is correct; it may simply avoid triggering the defect.
- Start every publishable scenario from a plausible user goal, using inputs and actions a reasonable user could conceivably choose in real product use. Source-guided exploration may reveal features to test, but do not submit a scenario whose main purpose is to name or force an internal tool or implementation detail, manufacture malformed internal input, or perform an implausible sequence solely to provoke a failure. Reproduce the issue through natural user intent before submission; if that framing does not reach it, do not submit.
- Do not report behavior whose only trigger is direct URL navigation, including page.goto, address-bar entry, bookmarks, copied links, or deep links. Direct routes may set up a repro, and a fresh reload or refresh verification may be tested, but direct navigation itself must not be the reported defect.
- ${realisticInputGuidance}
- Except for security or privacy findings, every required precondition must be reachable through a supported product surface used by normal users and visibly demonstrated in the repro. Do not submit when the condition can only be created or proved with raw internal GraphQL or API calls, database edits, DevTools, or hidden fixture state; those shortcuts may only set up an equivalent user-reachable state that the recording shows.
- Skip cosmetic polish, wording, best-practice-only observations, and minor accessibility or keyboard-navigation gaps when the task still succeeds without material user harm. Do not spend time collecting evidence for them.
- Do not treat an accessible name, aria-label, title, or automation locator text as a visible product label unless it is rendered and readable in the recorded viewport. If the only discrepancy is non-visible metadata and it does not materially impair assistive-technology use or a normal workflow, do not submit it. A passing locator assertion does not establish the reporting bar; the finding title and description must match what the retained video visibly demonstrates.
- Accessibility remains in scope when it prevents or materially impairs completing a workflow, hides critical information, or creates security or privacy risk.`;
const remediationLifecycleGuidance =
  "Reading or triaging a finding does not change its status. Remediation lifecycle: call update_finding_status with in_progress when work starts on remediation; for a user-authenticated agent, this also assigns the finding to that Bugspray user. Then call submit_fix_verification with the pull request URL and full commit SHA when the proposed fix is ready. A conclusive canonical repro updates status automatically: not_reproduced sets fixed; reproduced preserves active in_progress ownership and otherwise sets open. A finding fixed by successful pull request verification remains fixed until its linked pull request is confirmed merged; only a reproduced canonical run after merge returns it to in_progress as a regression. Inconclusive, failed_to_run, and cancelled runs leave status unchanged. Submitting the fix without a target URL links the PR as not verified without requiring a deployment and leaves status unchanged. An exact match in fixed status is a regression candidate, not a new finding: run_finding_repro instead of submitting a duplicate. If the canonical script is inconclusive because it drifted, use replace_repro_script only when the revision still proves the exact original user-visible claim; after the candidate activates, call run_finding_repro so a reproduced result can reopen the original finding after merge. Treat similar but different behavior as a separate finding, and leave an ambiguous match for human review instead of reopening it.";
const severityImpact: Record<FindingSeverityLevel, string> = {
  Negligible: "cosmetic or minor usability problem; the task still succeeds.",
  Low: "non-core behavior is broken or causes significant friction; an easy workaround exists.",
  Medium: "an important feature or workflow is partially or fully broken, but impact is limited or a reasonable workaround exists.",
  High: "a core workflow is blocked, produces a critically wrong result, or corrupts recoverable data; there is no practical workaround or impact is broad.",
  Critical: "the app or a major area is broadly unusable, data loss is irreversible, or there is serious security or privacy exposure. Reserve 10.0 for catastrophic system-wide loss or compromise affecting most users."
};
const severityRubric = `Severity rubric: Choose a one-decimal score from 1.0-10.0 based on observed user impact.
${FINDING_SEVERITY_BUCKETS.map(({ level, rangeLabel }) => `- ${level} (${rangeLabel}): ${severityImpact[level]}`).join("\n")}

Choose the band from observed user impact first. Within that band, use the lower end for isolated, intermittent, or easily recoverable impact and the upper end for widespread, reliable, or costly-to-recover impact. Do not increase severity because the implementation looks complex, logs are noisy, or many artifacts were captured. If impact is uncertain, use the lowest score supported by the evidence.`;
const findingSeverityUpdateSchema = z.object({
  findingId: z.string().trim().min(1),
  severity: z.number().min(1).max(10).describe(severityRubric)
}).strict();
const sharedFixtureGuidance =
  "For existing shared data, locate records by stable identity and assert behavioral preconditions instead of mutable displayed values. A hard-coded workflow must verify those preconditions before Repro 1 and report fixture_changed: when they no longer hold. Never hardcode amounts, counts, dates, or timestamps unless that exact value is the symptom. Read current values at runtime and continue when the required preconditions still hold; use inconclusive only when the stable identity or required preconditions are absent. Explicitly set every stateful filter, scope, period, and sort that affects the result instead of inheriting browser-profile state.";
const generatedContentInvariantGuidance =
  "For generated or volatile content, express the finding and both repro outcomes as a runtime, value-agnostic invariant. Treat quoted generated values as examples, not stable selectors, unless the exact value is the defect.";
const isolatedFixtureGuidance =
  "When isolated fixture names are user-visible, use a short descriptive label and rely on a product-assigned number for identity when available. Add a suffix only when the product requires unique names, and keep it as short as that constraint allows. Never expose the full QA_REPRO_RUN_ID in a user-visible name.";
const reproReliabilityRequirements =
  `Readiness and precondition proof (required): Before attaching or retrying, verify every starting-state locator, enabled action target, and required precondition in the selected authentication profile with Playwright web-first assertions using a 30-second timeout. Shared-state restoration (required when mutating existing data): Restore it in a finally block and assert the restored state; if restoration cannot be made reliable, create isolated data or do not submit. failed_to_run is runner-owned; repro scripts must use inconclusive when setup, final state, or cleanup cannot be verified and must not overwrite their result with failed_to_run. ${realisticInputGuidance}`;
const durableOutcomeGuidance =
  "Durable outcome proof (required): not_reproduced must follow a positive visible healthy signal; absence of the bug signal alone is inconclusive. Assert the exact field, row, cell, alert, or status that distinguishes each outcome instead of matching aggregate dialog, table, or page text. Interaction and evidence locators have different jobs: a checkbox, radio, or switch locator may resolve to a visually hidden native input in a custom control. Use it to detect state or interact, but prove the outcome with a separate rendered label, row, or status locator. Use an explicit bug-or-healthy locator race instead of an opaque boolean predicate. Before writing either conclusive outcome, select the rendered evidence locator for the winning outcome, scroll that evidence locator into view, and assert expect(evidence).toBeInViewport({ ratio: 1 }); toBeVisible alone does not prove that the retained video shows the evidence.";
const inconclusiveReasonGuidance =
  "Actionable inconclusive result (required): prefix every inconclusive summary with exactly one reason category: fixture_changed:, selector_drift:, no_terminal_state:, or cleanup_failed:.";
const reproStepMarkerContract =
  'Wrap each submitted reproSteps item in exactly one literal await test.step("Repro N", async () => { ... }) Playwright block, numbered sequentially from 1 in the same order. A block must contain exactly one required visible user action or exactly one bug-relevant observation. Every navigation, interaction, or observation described by a reproSteps item must execute inside its matching Repro N block. Enter the block before the first described action so its timestamp seeks to the start of the step. Initial page.goto navigation and readiness checks belong in setup before Repro 1 and must be omitted from reproSteps so the retained video starts on settled application UI. Direct URL navigation must not appear in a Repro N block; a reload or refresh may appear only when refresh or loading behavior is under test. Only prerequisites omitted from reproSteps may run outside those blocks; do not relabel required repro actions or observations as setup. Setup stays before Repro 1 and cleanup stays in await test.step("Cleanup"). Bugspray rejects scripts whose marker count or order differs from reproSteps and rejects conclusive runs that do not execute every marker.';
const reproStepStyle = "interaction";
const reproStepGuidance =
  "Assigned reproduction-step style: interaction-level. Write reproduction steps as a flat, atomic sequence matching the visible repro from a known starting state. Each step must contain exactly one required visible user action—such as click, drag, fill, select, press, or reload—or exactly one bug-relevant observation. Never combine multiple actions using “and,” “then,” or a comma, even when they are tightly coupled. Split menu opening from item selection, configuration from saving, and reloading from subsequent navigation. Keep observations separate from the actions that cause them. Include only required actions and observations. Omit settling, waiting, diagnostics, evidence capture, optional setup, alternative paths, commentary, and cleanup.";
const slackNotificationGuidance =
  "Unless the current user explicitly requests a Slack override, omit suppressSlackNotification and follow Bugspray's configured Slack setting. Never suppress Slack merely because the user did not request a notification.";

const draftDiscoveryPolicy = (blocksDiscovery: boolean) => blocksDiscovery
  ? "Before new discovery, handle validation drafts returned by get_reporting_guide. Inspect every action_required draft with get_finding, then either repair its script with retry_repro_validation or withdraw it when evidence shows the bug is invalid."
  : "Unresolved validation drafts do not block unrelated discovery. Continue assigned QA when a draft cannot be advanced safely; retain its ID, blocker and next action in the handoff. Repair a matching draft instead of submitting a duplicate. Historical run notes do not reinstate a blanket draft prerequisite.";

const reportingGuide = (reportMissingFeatures = false, includeCoverage = false, draftRecoveryBlocksDiscovery = true) => `# Reporting findings with bugspray

${findingBar(reportMissingFeatures)}

${includeCoverage ? "Use get_surface_coverage for the selected profile and exact application origin. Reuse returned workflowKey values; workflowLabel is display text. Recommendations balance coverage_gap work with verified recheck work. Before routine rotation inspect followUps across the entire profile/origin, regardless of route filters; followUpOwner selects a responsible person or stable automation ID. Prioritize authorized restoration obligations, then advance an actionable owned investigation. Register unresolved obligations from prior notes explicitly after checking current state. Record followUp with kind restoration or investigation, owner, status open or blocked, and a concrete nextStep; blocked also requires blocker. Omitting followUp preserves it even on a healthy checkpoint. Resolve only with verified evidence and a resolution explaining restored state, a published finding, or why the concern is invalid. Use expectedVersion 0 to create or the returned followUp.version to update; after follow_up_conflict reread current state before deciding how to retry. Keep blocked items and next actions in the run handoff; check their dependency once and continue safe coverage. Follow-ups never authorize shared-data changes or expanding a PR sweep beyond its route scope. Checkpoint each completed workflow with record_surface_coverage, using the discovery session ID. observed means seen, exercised means meaningfully interacted with, and verified means the expected outcome was asserted (healthy or finding). Shallow visits do not refresh lastVerifiedAt. Use route templates; recognizable record IDs are normalized. Report capacity rejections while keeping saved progress and always attempt session cleanup. forget_surface_coverage is only for explicitly confirmed obsolete QA metadata, never for silently making room. Coverage describes known workflows, not complete application coverage or automatic deployment invalidation." : ""}

Use this sequence:

1. ${draftDiscoveryPolicy(draftRecoveryBlocksDiscovery)} For platform_error caused by a broken script, validate a repaired script and pass it to retry_repro_validation; optionally revise reproSteps with it while preserving the original claim. Omit the script only when retrying unchanged after infrastructure recovers. Pass pending draft IDs to wait_for_findings; if one outlives the practical run budget, report its ID as unresolved so the next agent inherits it. A validation draft is not a submitted finding.
2. Observe the application until its real final state. Wait for app-specific ready markers, relevant responses, and loading indicators to settle.
3. Do not report spinners, skeletons, intermediate renders, or still-pending responses as bugs. For a failure-to-load finding, wait through the normal timeout and reproduce it after a fresh reload.
4. Do not report browser-tool state as product behavior. If tab switching, tab closure, reconnection, or another automation action leaves the browser at about:blank or loses the target page, explicitly navigate back to the target URL and start the repro again. Treat an unverified tool state as inconclusive.
5. Inspect enough discovery evidence to distinguish a settled product failure from an intermediate or browser-tool state. Do not attach discovery screenshots or video to the finding; Bugspray records the submitted repro's validation run as the finding evidence.
6. ${reproStepGuidance}
   ${reproStepMarkerContract}
   ${reproInputGuidance}
7. Call search_findings before submitting. It includes unpublished validation drafts. Inspect plausible matches with get_finding, repair an action_required match, and rerun an exact fixed match as a regression candidate instead of creating a duplicate. Pass the queries and your review result in submit_finding.duplicateCheck.
8. For protected pages, call list_auth_profiles and select a matching ready profile or one with automatic reauthentication configured. If authenticated discovery tools are available, start your own discovery session and keep its returned ID. Queued and starting are pending: use wait_for_discovery_session on that ID until ready or finished. A wait timeout ends only that wait; keep waiting within the actual task deadline, without cancelling, borrowing, or starting another session merely because it is pending. Do not invent a deadline from repeated status checks. Once ready, inspect and reproduce through the browser tools. Stop your discovery before waiting for canonical finding validations, which use their own browsers. If authenticate_profile is available, a configured profile needs a session, and the user agrees to an interactive sign-in, call it while they are present, then list profiles again. Protected findings without a matching profile are out of scope and must not be submitted.
9. Immediately before submit_finding, retry_repro_validation, or replace_repro_script, call validate_repro_script on the final script. Fix every error, review every warning, and rerun preflight after revisions. Then submit one reproducible, user-impacting finding with the checked Playwright repro. Do not attach screenshots or video; Bugspray generates the authoritative visual evidence while validating the exact submitted script.

${slackNotificationGuidance}

The repro is a publication gate. submit_finding creates a validation draft and runs the exact uploaded script twice sequentially. Both runs must produce the expected decisive outcome with non-empty video before publication. Call wait_for_findings with the new finding ID until reproValidationStatus changes from pending; pass multiple IDs together instead of polling each finding. Only passed findings are published and may be described as submitted. After publication, call get_finding_video_download and review the retained video before declaring the submission complete; if the exact named symptom is not readable in the recorded viewport, replace the repro script and validate it again. For action_required, fetch the full finding, improve the script and retry, or withdraw the draft if the claimed bug is invalid. For platform_error, repair a broken script through retry_repro_validation, or retry the existing script unchanged after infrastructure recovers. Revised scripts must pass preflight and both recorded validation runs; withdraw only an invalid claim. Hosted Bugspray automatically retries one failed-to-run validation or Playwright readiness timeout, and that platform retry does not count as an agent retry.

Descriptions must contain these labeled sections: What happened, Expected behavior, Actual behavior, User impact, and Evidence. ${findingAnalysisGuidance} Set analysisConfidence to low, medium, or high for the explanation, independently of confidence that the visible behavior reproduced. ${runtimeIdentityGuidance} In descriptions and repro steps, use single backticks around exact UI labels, routes, field values, keyboard keys, and technical identifiers when it improves scanning. Use an absolute http(s) bug-page URL, severity from 1.0 to 10.0, and non-empty repro steps. Never include secrets or unrelated tokens in metadata or artifacts.

${severityRubric}

Every submission must attach one .ts, .js, or .mjs Playwright repro. Optional Playwright trace and JSON console or network logs may accompany it. Agents cannot submit blocked or not_automatable findings. If a deterministic repro cannot be written, do not submit the finding. Static preflight errors block submission; warnings require judgment.

Before submission, satisfy these durability gates:
- ${durableOutcomeGuidance}
- Mutable shared fixtures must be established and restored through the supported UI, or have every required configuration value verified at runtime before the repro action.
- ${inconclusiveReasonGuidance}

## Readable Playwright video capture

Record only the final deterministic Playwright repro run, not discovery, debugging, authentication, retries, or exploratory navigation. Begin from a known application state and keep the recording limited to the shortest user-action sequence that reaches the verified symptom.

When Bugspray runs an attached repro, it records a 2048x1152 browser at native Chrome 125% zoom (about a 1638x922 CSS-pixel viewport) with a smooth jumbo cursor, click targets, readable action labels, and a 500ms delay between Playwright operations. Responsive layouts therefore match Chrome's real 125% browser zoom. Do not add sleeps between actions for presentation pacing.

- Use Playwright locator actions such as click, dragTo, fill, check, press, and selectOption for every visible interaction. Do not replace them with page.evaluate, dispatchEvent, or DOM element.click because those bypass Playwright's visible cursor and action annotations.
- Keep each Repro N block limited to its matching action or observation under the mapping contract above.
- Before a conclusive result, scroll the winning rendered evidence into view and assert \`expect(evidence).toBeInViewport({ ratio: 1 })\`; DOM visibility alone does not prove the evidence appears in the recording.
- Keep the viewport stable and avoid unrelated tab changes or diagnostics during capture. Wrap teardown and restoration in \`await test.step("Cleanup", async () => { ... })\` inside \`finally\`; Bugspray holds the verified final state and ends the retained video before running that cleanup.
- Let Bugspray or Playwright slowMo pace visible actions. Do not add waitForTimeout calls between steps just to make the recording readable. Never use waitForTimeout for readiness, synchronization, or outcome determination. After the final-state assertion and screenshot, one short final pause of at most one second is allowed only for legibility.
- A retained video from a passed validation is authoritative visual evidence for the finding; Bugspray may also retain unsuccessful-run video for diagnostics.

## Deterministic Playwright repros

Attach one self-contained .spec.ts, .js, or .mjs file of at most 2 MB. Do not import target-repository helpers because bugspray stores and runs the uploaded file independently. The runner supplies APP_BASE_URL, QA_FINDING_ID, QA_REPRO_RUN_ID, QA_REPRO_RESULT_PATH, QA_REPRO_OUTPUT_DIR, and QA_REPRO_TIMEOUT_SECONDS. BugSpray loads the selected authentication profile through Playwright configuration; repro scripts must not contain credentials or perform login.

- Use semantic locators or stable data-testid values and Playwright web-first assertions.
- ${reproReliabilityRequirements}
- Give initial readiness and terminal-state assertions an explicit timeout that tolerates cold starts and deployments; 30 seconds is the default example below.
- Define both terminal states: the specific bug symptom and the expected healthy result. Wait for either one, then report reproduced for the bug state or not_reproduced for the healthy state. Use inconclusive only when neither terminal state can be verified before the timeout. Never wait only for the bug symptom, because a fixed bug would consume the full timeout instead of finishing as not_reproduced.
- Apply the durability gates above to both terminal outcomes.
- ${generatedContentInvariantGuidance}
- After the repro action, every assertion that gates outcome selection must be valid in both the bug and healthy states. Put state-specific locators inside one bug-or-healthy terminal race; never first require bug-only, healthy-only, or incidental exact copy and then sample the other branch.
- Every reproduced branch must prove the exact symptom named by the finding. If only a related invariant or ambiguous fallback state fails, return inconclusive or report it as a separately titled finding; never use reproduced as a catch-all.
- Determine the outcome only after a concrete final-state signal. Never sample isVisible immediately after an action for a temporal defect; that can capture an intermediate state.
- Locator.count(), isVisible, and isHidden return immediately. Do not use Locator.count() in canonical repro scripts. Do not use zero or dynamic toHaveCount assertions anywhere in canonical repro scripts; they can turn selector drift into false absence evidence. For setup or cleanup absence checks, use locator.waitFor({ state: "detached" }). Use explicit positive bug-or-healthy terminal locators for outcome evidence. Remember that isVisible and isHidden ignore timeout options. Use web-first expect assertions or locator.waitFor for readiness. Never use whole-page body text as outcome evidence; scope feedback and symptoms to their exact field, alert, status, or component.
- If a temporal result has no deterministic final-state signal and only elapsed time distinguishes the outcome, do not submit it as an agent finding.
- Do not depend on list order or wall-clock timing. When creating data, prefer isolated records. ${isolatedFixtureGuidance} Existing observed shared data is acceptable when it is the only safe fixture. ${sharedFixtureGuidance}
- Run the repro before attaching it when the environment supports the runner. Otherwise verify that every locator is scoped to the actual symptom and cannot match persistent page copy or unrelated controls.
- Write screenshots through testInfo.outputPath(...); bugspray collects them automatically.
- Always write JSON to QA_REPRO_RESULT_PATH with outcome, summary, and error. In summaries, use single backticks around exact UI labels, routes, field values, keyboard keys, and technical identifiers when it improves scanning. Allowed script outcomes are reproduced, not_reproduced, and inconclusive. Bugspray reserves failed_to_run for runner and platform failures.
- Use one required inconclusive reason category from the durability gates above.
- Use inconclusive when setup, cleanup, or the settled final state cannot be reached or verified. A readiness timeout is not reproduced unless failure to finish loading is the finding and it repeats after a fresh reload.

Minimal shape:

\`\`\`ts
import { expect, test } from "@playwright/test";
import { writeFileSync } from "node:fs";

const baseUrl = process.env.APP_BASE_URL;
const resultPath = process.env.QA_REPRO_RESULT_PATH;
if (!baseUrl || !resultPath) throw new Error("Missing bugspray repro environment.");

type Outcome = "reproduced" | "not_reproduced" | "inconclusive";
const finish = (outcome: Outcome, summary: string, error: string | null = null) =>
  writeFileSync(resultPath, JSON.stringify({ outcome, summary, error }));

test("bug remains after the page settles", async ({ page }, testInfo) => {
  try {
    await page.goto(new URL("/replace-with-bug-route", baseUrl).href);
    await expect(page.getByTestId("replace-with-ready-marker")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("replace-with-loading-indicator")).toBeHidden({ timeout: 30_000 });
    // Perform the repro actions, then wait for either terminal state.
    const bug = page.getByTestId("replace-with-bug-symptom");
    const healthy = page.getByTestId("replace-with-healthy-result");
    const terminal = bug.or(healthy).first();
    await expect(terminal).toBeVisible({ timeout: 30_000 });
    await terminal.scrollIntoViewIfNeeded();
    await expect(terminal).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: testInfo.outputPath("final-state.png") });
    if (await bug.isVisible()) {
      finish("reproduced", "The settled state shows the symptom.");
    } else if (await healthy.isVisible()) {
      finish("not_reproduced", "The settled state shows the healthy result.");
    } else {
      finish("inconclusive", "no_terminal_state: Neither terminal signal remained visible.");
    }
    await page.waitForTimeout(1000); // Recording legibility only; never use this to determine the outcome.
  } catch (error) {
    await page.screenshot({ path: testInfo.outputPath("inconclusive.png"), fullPage: true }).catch(() => {});
    finish("inconclusive", "selector_drift: Could not verify the settled final state.", error instanceof Error ? error.message : String(error));
  }
});
\`\`\`

## Submission errors

Read descriptive tool errors instead of guessing. Schema and upload failures include field-level details and the live ingestion contract. Fix the payload and retry once. If the retry fails, call get_ingestion_stats and report the returned details plus whether the failure was schema_error, upload_error, or server_error.

## Existing findings and fix verification

- Call run_finding_repro to rerun the finding's canonical attached script. Call wait_for_findings for the new repro run.
- Call withdraw_validation_draft when an action_required or platform_error draft is no longer a valid bug. This archives the draft and retains its evidence; it cannot withdraw published findings or running validation.
- If a published finding's canonical script has drifted, call replace_repro_script with a revised script that still proves the exact original claim. Bugspray live-validates the candidate exactly twice while keeping the current script active and its latest result unchanged. Call wait_for_findings until reproReplacementStatus is terminal. The candidate becomes active when both runs produce the same conclusive outcome with non-empty video, whether that outcome is reproduced or not_reproduced. Inconclusive, failed, cancelled, or inconsistent results reject the candidate before attachment and retain its diagnostics. Before declaring the finding unrepairable, verify that no claim-level invariant can still test the original symptom. If the exact claim is then no longer user-reachable, ask a human to Archive the finding in Bugspray instead of changing its claim or marking it fixed or false positive; archiving preserves its evidence.
- ${remediationLifecycleGuidance}
- To verify immediately, also provide a Bugspray-reachable target URL. Bugspray reuses the finding's canonical attached script unless you provide a replacement script for that exact build. Bugspray records and styles the run; do not upload your own video.
- Fix verification does not replace the canonical finding repro; only conclusive results with non-empty runner video are retained.
`;

const httpUrl = z.string().url().refine(
  (value) => ["http:", "https:"].includes(new URL(value).protocol),
  "Must use http or https."
);

const authenticationSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("none") }).describe("The finding must run logged out."),
  z.object({
    mode: z.literal("profile"),
    profileId: z.string().trim().min(1).describe("A ready profile ID returned by list_auth_profiles.")
  }).describe("Run with a specific server-managed authentication profile.")
]);
const duplicateCheckSchema = z.object({
  confirmed: z.literal(true).describe("Set true only after searching Bugspray for duplicate findings."),
  queries: z.array(z.string().trim().min(1).max(200)).min(1).max(10).describe(
    "The search_findings queries used to check for duplicates."
  ),
  result: z.string().trim().min(1).max(500).describe(
    "Briefly summarize why no returned finding represents the same bug."
  )
}).strict().describe("Required self-attestation that duplicate findings were checked before submission.");
const reproScriptPathSchema = z.string().min(1);
const rerunnableReproContract =
  `Before attaching, run the script in the target environment when possible and verify it reaches reproduced or not_reproduced. ${reproStepMarkerContract} ${reproReliabilityRequirements} ${durableOutcomeGuidance} ${generatedContentInvariantGuidance} ${inconclusiveReasonGuidance} It must be rerunnable with the selected authentication profile: start from a verified ready state, use semantic locators or stable data-testid values, and explicitly handle both the bug and healthy terminal states. Create isolated state when safe. ${isolatedFixtureGuidance} Every reproduced branch must prove the finding's exact named symptom; ambiguous fallback states are inconclusive. ${sharedFixtureGuidance}`;
const reproPreflightContract =
  "Validate against the full deterministic-repro and durability contract in get_reporting_guide: exact Repro N mapping, verified readiness and preconditions, rerunnable cleanup, an explicit bug-or-healthy terminal race, rendered positive outcome evidence, and categorized inconclusive results.";
const reproRetryContract =
  "Repaired-script retry; follow the full durability contract in get_reporting_guide and preserve the finding's exact claim and Repro N mapping. Readiness and precondition proof (required): verify starting locators, enabled actions, and required preconditions with web-first assertions before Repro 1. Shared-state restoration (required when mutating existing data): restore in finally and assert restoration; otherwise isolate data or do not retry. Never hardcode amounts, counts, dates, or timestamps unless the exact value is the symptom; read mutable values at runtime.";
const reproReplacementContract =
  "Canonical-script replacement; follow the full durability contract in get_reporting_guide and prove the finding's exact original claim with matching Repro N steps and conclusive bug-or-healthy evidence. Never hardcode amounts, counts, dates, or timestamps unless the exact value is the symptom; read mutable values at runtime.";
const fixVerificationReproContract =
  "Fix-verification replacement; follow the full durability contract in get_reporting_guide and prove the same finding claim against the exact target build with conclusive bug-or-healthy evidence. Never hardcode amounts, counts, dates, or timestamps unless the exact value is the symptom; read mutable values at runtime.";
const reproStepsSchema = z.array(z.string().trim().min(1)).min(1).describe(
  `The exact ordered reproduction steps to validate. Map each item to one sequential literal await test.step("Repro N", async () => { ... }) block with matching count and order; every marker must execute before a conclusive outcome. ${generatedContentInvariantGuidance}`
);
const localAutomationSchema = z.object({
  status: z.literal("attached"),
  reproScriptPath: reproScriptPathSchema.describe(
    `Absolute path to a deterministic, self-contained Playwright .ts, .js, or .mjs file of at most 2 MB. ${rerunnableReproContract}`
  )
}).strict().describe("Required deterministic Playwright repro. Bugspray records its validation run as visual evidence.");
const inlineArtifactSchema = z.object({
  filename: z.string().trim().min(1).max(255).describe("Filename with a supported extension; directory paths are not allowed."),
  dataBase64: z.string().min(1).max(MAX_INLINE_ARTIFACT_BASE64_LENGTH).describe(
    "Base64-encoded file contents. Each inline artifact may be at most 25 MB before encoding."
  )
}).strict();
const inlineReproScriptSchema = z.object({
  filename: z.string().trim().min(1).max(255).describe("Filename with a supported .ts, .js, or .mjs extension; directory paths are not allowed."),
  source: z.string().min(1).max(MAX_REPRO_SCRIPT_BYTES).refine(
    (source) => Buffer.byteLength(source, "utf8") <= MAX_REPRO_SCRIPT_BYTES,
    "Playwright source must be at most 2 MB when encoded as UTF-8."
  ).describe("Plain UTF-8 Playwright source. Do not base64-encode it. At most 2 MB.")
}).strict();
const inlineAutomationSchema = z.object({
  status: z.literal("attached"),
  reproScript: inlineReproScriptSchema.describe(
    `A deterministic, self-contained Playwright .ts, .js, or .mjs file provided as plain source and no larger than 2 MB. ${rerunnableReproContract}`
  )
}).strict().describe("Required deterministic Playwright repro. Bugspray records its validation run as visual evidence.");
const readOnlyAnnotations = { readOnlyHint: true, idempotentHint: true, openWorldHint: false } as const;

const submitBaseSchema = z.object({
  title: z.string().trim().min(1).describe("Short user-visible symptom, preferably [Area] Symptom."),
  description: z.string().trim().min(1)
    .refine(
      (description) => missingDescriptionSections(description).length === 0,
      `Must include these labeled sections: ${DESCRIPTION_SECTION_LABELS.join(", ")}.`
    )
    .describe("Include What happened, Expected behavior, Actual behavior, User impact, and Evidence sections. Use single backticks around exact UI labels, routes, field values, keyboard keys, and technical identifiers when it improves scanning."),
  analysis: z.string().trim().min(1).describe(
    "Best-effort internal analysis, separate from the description: distinguish facts from hypotheses and state checks performed, the likely explanation or `unknown`, credible alternatives, unresolved product-intent questions, and limitations."
  ),
  analysisConfidence: z.enum(FINDING_ANALYSIS_CONFIDENCES).describe(
    "Confidence in the analysis and likely explanation, not confidence that the visible behavior reproduced. Use low when product intent or root cause remains unverified."
  ),
  url: httpUrl.describe("Exact absolute page URL where the bug remains visible."),
  severity: z.number().min(1).max(10).describe(severityRubric),
  reproSteps: reproStepsSchema.describe(
    `A flat deterministic sequence from a known start to the symptom. Follow the reproduction-step style assigned by get_reporting_guide. Include only required user actions and bug-relevant observations; omit waiting, verification mechanics, and cleanup. Map each item in order to exactly one sequential Repro N block in the attached script; count and order must match, and every marker must execute before a conclusive outcome. ${reproInputGuidance}`
  ),
  tags: z.array(z.string().trim().min(1).max(32)).max(10)
    .refine((tags) => new Set(tags).size === tags.length, "Tags must be unique.")
    .optional(),
  modelName: z.string().trim().min(1).max(100).describe(
    "The exact runtime model name for this run (for example, `GPT-5.6 Sol`). Do not use a task, role, client, or invented persona. Use `unknown` when the runtime does not expose the model name."
  ),
  reasoningEffort: z.string().trim().min(1).max(50).describe(
    "The exact configured reasoning effort for this run (for example, `xhigh`). Preserve the runtime's label and use `unknown` when it is not exposed."
  ),
  sourceRunId: z.string().trim().min(1).optional(),
  appBaseUrl: httpUrl.optional(),
  suppressSlackNotification: z.literal(true).optional().describe(
    "Exceptional override. Set only when the current user explicitly requests that Slack not be notified; otherwise omit it and follow Bugspray's configured Slack setting."
  ),
  authentication: authenticationSchema.describe(
    "Declare whether the finding runs logged out or uses a ready configured profile."
  ),
  duplicateCheck: duplicateCheckSchema,
  finalStateVerified: z.literal(true).describe(
    "Set true only after waiting for and inspecting the settled final state."
  ),
  failureToLoad: z.boolean().default(false).describe(
    "Set true only when failure to finish loading is the reported symptom."
  ),
  freshReloadVerified: z.boolean().optional().describe(
    "Must be true for failure-to-load findings after reproducing on a fresh reload."
  )
});

const localSubmitSchema = withSubmitValidation(submitBaseSchema.extend({
  automation: localAutomationSchema,
  tracePath: z.string().min(1).optional().describe("Absolute path to a Playwright trace zip."),
  consoleLogPath: z.string().min(1).optional().describe("Absolute path to JSON console entries."),
  networkLogPath: z.string().min(1).optional().describe("Absolute path to JSON network entries.")
}).strict());

const inlineSubmitSchema = withSubmitValidation(submitBaseSchema.extend({
  automation: inlineAutomationSchema,
  trace: inlineArtifactSchema.optional().describe("An optional Playwright trace zip encoded inline."),
  consoleLog: inlineArtifactSchema.optional().describe("Optional JSON console entries encoded inline."),
  networkLog: inlineArtifactSchema.optional().describe("Optional JSON network entries encoded inline.")
}).strict());

const discoveryLocatorSchema = z.discriminatedUnion("by", [
  z.object({
    by: z.literal("role"),
    role: z.string().trim().min(1),
    name: z.string().optional(),
    exact: z.boolean().optional()
  }).strict(),
  z.object({ by: z.literal("label"), value: z.string().min(1), exact: z.boolean().optional() }).strict(),
  z.object({ by: z.literal("testId"), value: z.string().min(1) }).strict(),
  z.object({ by: z.literal("text"), value: z.string().min(1), exact: z.boolean().optional() }).strict(),
  z.object({ by: z.literal("css"), value: z.string().min(1) }).strict()
]).describe("A locator that must resolve to exactly one element. Prefer role, label, or testId over CSS.");
const discoveryPositionSchema = z.object({
  x: z.number().finite().nonnegative(),
  y: z.number().finite().nonnegative()
}).strict().describe("A position in CSS pixels relative to the element's top-left padding corner.");

function withSubmitValidation<T extends z.ZodObject>(schema: T) {
  return schema.superRefine((value, context) => {
    const runtimeIdentity = runtimeIdentityFromInput(value);
    if (runtimeIdentity && runtimeIdentity.length > RUNTIME_IDENTITY_MAX_LENGTH) {
      context.addIssue({
        code: "custom",
        path: ["modelName"],
        message: `Combined runtime identity must be ${RUNTIME_IDENTITY_MAX_LENGTH} characters or fewer.`
      });
    }
    if (value.failureToLoad && value.freshReloadVerified !== true) {
      context.addIssue({
        code: "custom",
        path: ["freshReloadVerified"],
        message: "Failure-to-load findings must be reproduced after a fresh reload."
      });
    }
  });
}

export function createBugsprayMcpServer(options: BugsprayMcpServerOptions = {}) {
  const bugsprayUrl = parseMcpBaseUrl(
    options.apiBaseUrl || process.env.BUGSPRAY_URL || process.env.QA_SUITE_PUBLIC_URL || "http://127.0.0.1:3737",
    "BUGSPRAY_URL"
  );
  const cfAccessClientId = process.env.CF_ACCESS_CLIENT_ID || "";
  const cfAccessClientSecret = process.env.CF_ACCESS_CLIENT_SECRET || "";
  if (Boolean(cfAccessClientId) !== Boolean(cfAccessClientSecret)) {
    throw new Error("CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET must be configured together.");
  }
  const artifactMode = options.artifactMode || "path";
  const submitSchema = artifactMode === "inline" ? inlineSubmitSchema : localSubmitSchema;
  const reproOperationSchema = (description: string, optional: boolean) => {
    const scriptSchema = artifactMode === "inline" ? inlineReproScriptSchema : reproScriptPathSchema;
    const describedSchema = (optional ? scriptSchema.optional() : scriptSchema).describe(description);
    return z.object({
      findingId: z.string().trim().min(1),
      ...(artifactMode === "inline"
        ? { reproScript: describedSchema }
        : { reproScriptPath: describedSchema })
    }).strict();
  };
  const retrySchema = reproOperationSchema(reproReplacementContract, false);
  const validationRetrySchema = reproOperationSchema(reproRetryContract, true).extend({
    reproSteps: reproStepsSchema.optional().describe(
      "Optional revised ordered steps, supplied with a repaired script. Preserve the original finding claim and map every step to its matching Repro N block."
    )
  }).refine((input) => input.reproSteps === undefined ||
    ("reproScript" in input ? input.reproScript : input.reproScriptPath) !== undefined, {
    message: "reproSteps requires a revised repro script."
  });
  const reproPreflightSchema = artifactMode === "inline"
    ? z.object({
        reproScript: inlineReproScriptSchema.describe(reproPreflightContract),
        reproSteps: reproStepsSchema
      }).strict()
    : z.object({
        reproScriptPath: reproScriptPathSchema.describe(reproPreflightContract),
        reproSteps: reproStepsSchema
      }).strict();
  const fixVerificationBaseSchema = {
    findingId: z.string().trim().min(1),
    pullRequestUrl: httpUrl.describe("Pull request URL for the proposed fix."),
    commitSha: z.string().trim().regex(
      /^[0-9a-fA-F]{40}(?:[0-9a-fA-F]{24})?$/,
      "Use the full 40- or 64-character hexadecimal commit SHA."
    ),
    targetUrl: httpUrl.optional().describe("Optional Bugspray-reachable base URL serving the exact commit under test. Omit it to link the PR without running verification.")
  };
  const fixVerificationSchema = artifactMode === "inline"
    ? z.object({
        ...fixVerificationBaseSchema,
        reproScript: inlineReproScriptSchema.optional().describe(`Optional replacement Playwright script for this fix verification. When omitted with a target URL, Bugspray reuses the finding's canonical script. ${fixVerificationReproContract}`)
      }).strict().refine((input) => input.reproScript === undefined || input.targetUrl !== undefined, {
        message: "targetUrl is required when reproScript is provided."
      })
    : z.object({
        ...fixVerificationBaseSchema,
        reproScriptPath: reproScriptPathSchema.optional().describe(`Optional absolute path to a replacement Playwright script. When omitted with a target URL, Bugspray reuses the finding's canonical script. ${fixVerificationReproContract}`)
      }).strict().refine((input) => input.reproScriptPath === undefined || input.targetUrl !== undefined, {
        message: "targetUrl is required when reproScriptPath is provided."
      });
  const assignFindingInputSchema = z.object({
    findingId: z.string().trim().min(1),
    assigneeEmail: z.string().trim().email().transform((email) => email.toLowerCase()).nullable()
  }).strict();
  const localAuthentication = options.localAuthentication ?? artifactMode === "path";
  const authenticatedDiscovery = options.authenticatedDiscovery === true;
  const surfaceCoverageEnabled = authenticatedDiscovery && options.surfaceCoverageEnabled !== false;
  const draftRecoveryBlocksDiscovery = options.draftRecoveryBlocksDiscovery !== false;
  const publicBugsprayUrl = parseMcpBaseUrl(options.publicBaseUrl || bugsprayUrl.href, "publicBaseUrl");
  const activityActor = options.activityActor || { name: "Local MCP client" };
  const apiToken = options.apiToken ?? process.env.QA_SUITE_TOKEN ?? "";
  const api = options.apiRequest || ((pathname: string, init?: RequestInit) => requestApi({
    bugsprayUrl,
    apiToken,
    cfAccessClientId,
    cfAccessClientSecret
  }, pathname, init));
  const findingReproSteps = async (findingId: string) => {
    const finding = await api(`/findings/${encodeURIComponent(findingId)}`) as Record<string, unknown>;
    if (!Array.isArray(finding.reproSteps) || !finding.reproSteps.length) {
      throw new Error(`Finding ${findingId} does not have valid reproSteps.`);
    }
    return finding.reproSteps as string[];
  };
  const currentReportingPolicy = async () => {
    const settings = await api("/settings") as Partial<Settings>;
    const reportMissingFeatures = settings.reportMissingFeatures === true;
    return { guide: reportingGuide(reportMissingFeatures, surfaceCoverageEnabled, draftRecoveryBlocksDiscovery),
      reportMissingFeatures, draftRecoveryBlocksDiscovery };
  };
  const getCoverage = (input: { profileId: string; applicationUrl?: string; routePrefix?: string; query?: string; followUpOwner?: string; limit?: number }) => {
    const params = new URLSearchParams(Object.entries(input)
      .filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)]));
    return api(`/surface-coverage?${params}`);
  };

  const server = new McpServer(
    { name: "bugspray", version: "0.1.0" },
    { instructions: "Call get_reporting_guide before using Bugspray." }
  );

  // McpServer installs tools/call on the first registerTool call, so wrap its public setter before registration.
  const setRequestHandler = server.server.setRequestHandler.bind(server.server) as (
    schema: unknown,
    handler: ObservableToolHandler
  ) => void;
  server.server.setRequestHandler = ((schema: unknown, handler: ObservableToolHandler) => {
    if (schema !== CallToolRequestSchema) return setRequestHandler(schema, handler);
    return setRequestHandler(schema, async (request, extra) => {
      const startedAt = performance.now();
      try {
        const result = await handler(request, extra);
        await recordMcpActivity(
          api,
          activityActor,
          server.server.getClientVersion(),
          request.params.name,
          request.params.arguments,
          result,
          startedAt
        );
        return result;
      } catch (error) {
        await recordMcpActivity(
          api,
          activityActor,
          server.server.getClientVersion(),
          request.params.name,
          request.params.arguments,
          undefined,
          startedAt
        );
        throw error;
      }
    });
  }) as typeof server.server.setRequestHandler;

  const reviewUi = options.reviewUi;
  if (reviewUi) server.registerTool("review_ui", {
    title: "Review a local UI flow against project guidance",
    description: "Use ruleIds to target canonical rule IDs or effective workspace references such as AC-001. Apply the workspace project's design rules to evidence captured by the coding agent's local browser. For a page-level review, first select a published blueprint by the user's task and required layout and interactions, then grade the rendered page with check_blueprint. If the shortlist has no genuine match, inspect the published library before recording the gap. Rules come from the rule sets the project combines in Bugspray Settings (first set wins a duplicated rule ID); pass change (changed files, components, surfaces) or ruleIds. Every result carries ruleSet { id, name } and revisionId, the rule revision it was judged against. manifests are only for local experiments: an entry replaces one rule set for this request (name it with ruleSet, or its bound repository) with submitted content or a pushed commit, and its rules carry revisionId null. Canonical probe rules accept only observations stamped by Bugspray's probe helpers. Judge rules go to Cloudflare Clef with the required visible text and control states (and element images when a rule asks), one decision per example: text and states captured with capture.readCopy share an instance, and each example comes back under examples with its location and exact wording. An example missing required text, states or images is not sent to Clef. Each rule returns pass, fail, unverified (with unverifiedBecause: missing_evidence, low_confidence, model_undecided or check_unavailable), not_applicable with evidence, or deferred with deferredPass; lint and agent rules come back under delegated. passes picks the check passes to grade (shape, phone, keyboard, micro, refine for keyboard and micro, or all; omitted grades all). With a traceId review_ui grades the trace's passes: omit passes or send the same ones. A rule outside the passes is deferred: it is not graded even when evidence was sent, and feedback.text lists it under \"Deferred to a later pass\", never as a change. passesRun echoes the passes graded. feedback leads the response: every recommended change from completed checks in plain language, grouped by impact (big things to fix for P0/P1, small things to improve for P2/P3) and fix type, as current → recommended, with unfinished checks listed apart and feedback.text ready to paste. Rule IDs, verdicts and Clef scores stay in results. Pass reviewerRecommendations for your own fixes (such as rewritten copy for a failed label); they are marked as reviewer recommendations, and one citing a rule Bugspray did not fail is refused. Pass lint ([{ tool, failingRules }], the linter rule names each run reported) to grade the lint rules that tool covers, and dismissed ([{ ruleId, ruleSet?, reason }]) for probe, judge and agent rules your diff cannot affect; both are recorded as verdicts with reportedBy agent, and dismissed rules are not evaluated. Pass the traceId select_ui_rules returned so the evidence IDs and verdicts join that rule trace; without one, review_ui starts its own trace (screen from change.screen, else evidence.screen) and returns its traceId. Traces keep IDs, verdicts and short reasons only, never URLs, screenshots or visible text. configurationSource says whether projects came from the database or the BUGSPRAY_UI_REVIEW_PROJECTS fallback. Pass repository (owner/name of the repository whose .bugspray/ui-review.json project link names project, as describe-ui-change.mjs prints it); Bugspray records it as last seen on the project. An unknown project key is refused naming .bugspray/ui-review.json and the available keys. The app URL stays local.",
    inputSchema: uiReviewInputSchema,
    annotations: { readOnlyHint: false, openWorldHint: true }
  }, input => catalogMcpCall(() => reviewUi(input)));
  const selectUiRules = options.selectUiRules;
  if (selectUiRules) server.registerTool("select_ui_rules", {
    title: "Select the UI rules a change must satisfy",
    description: "Cite the returned reference and summary in reports. Return the workspace project's design rules your change touches, read from the rule sets the project combines in Bugspray Settings, grouped by tier: lint (one lint step with a command per linter to run once; tiers.lint lists the rules it covers), probe (canonical Bugspray helper id and the locators to supply), judge (visible text, control state and image IDs to collect for Clef, one capture.readCopy call per example) and agent (what to inspect yourself). Every rule carries ruleSet { id, name } and revisionId; ruleSources lists each set with its headRevisionId. Pass changedFiles and, when detected, the design-system components and surfaces involved, change.screen (the route or page name and its main file) and change.detections (where each component, surface or style change was found). manifests are only for local experiments: an entry replaces one rule set for this request (name it with ruleSet, or its bound repository) with submitted content or a pushed commit. Pass repository (owner/name of the repository whose .bugspray/ui-review.json project link names project, as describe-ui-change.mjs prints it); Bugspray records it as last seen on the project and never edits rules. An unknown project key is refused naming .bugspray/ui-review.json and the available keys. Every rule carries its check pass (shape, phone, keyboard or micro). passes picks the passes to select for: shape, phone, keyboard, micro, refine (keyboard and micro) or all; omitted selects all. While iterating pass [\"shape\"]; run refine, and phone when the page is used on phones, before merging to the default branch or when asked. Rules in other passes are left out of the tiers and collect, and listed under deferred as { ruleId, reference?, ruleSet, revisionId, pass }. The selection is recorded as a rule trace explaining why each rule was or was not recommended (a deferred rule's explanation says which pass it was deferred to), and traceId comes back with passesRun. Then call review_ui with the evidence and that traceId.",
    inputSchema: selectUiRulesInputSchema,
    annotations: { readOnlyHint: false, openWorldHint: true }
  }, input => catalogMcpCall(() => selectUiRules(input)));
  registerCatalogTools(server, api);
  registerDesignRuleTools(server, api);
  registerBlueprintTools(server, api);
  if (options.preflight) registerPreflightTools(server, options.preflight);
  registerSuitePlanningTool(server, api);
  registerCatalogVideoTools(server, api, artifactMode === "path");
  server.registerTool(
    "get_reporting_guide",
    {
      title: "Get bugspray reporting guide",
      description:
        `Return the complete bugspray workflow, unresolved validation drafts, deterministic Playwright guidance, and live ingestion schema. Call this before new discovery${draftRecoveryBlocksDiscovery ? " and resolve action_required drafts first." : "; unresolved drafts do not block unrelated testing."}`,
      inputSchema: surfaceScopeSchema.partial({ profileId: true }).refine((input) =>
        !input.applicationUrl || Boolean(input.profileId), { message: "applicationUrl requires profileId." }),
      annotations: readOnlyAnnotations
    },
    async ({ profileId, applicationUrl }) => {
      try {
        const [policy, schema, findings, surfaceCoverage] = await Promise.all([
          currentReportingPolicy(),
          api("/findings/schema"),
          api("/findings?includeValidationDrafts=true&sort=createdAt&direction=asc"),
          surfaceCoverageEnabled && profileId
            ? getCoverage({ profileId, applicationUrl }).catch((error) => ({ unavailable: String(error instanceof Error ? error.message : error) }))
            : Promise.resolve(surfaceCoverageEnabled ? { scopeRequired: true } : undefined)
        ]);
        return toolResult({
          ...policy,
          reproStepStyle,
          schema,
          validationDrafts: unresolvedValidationDrafts(findings),
          bugsprayUrl: publicBugsprayUrl.href,
          ...(surfaceCoverage ? { surfaceCoverage } : {})
        });
      } catch (error) {
        return toolResult({
          guide: reportingGuide(false, surfaceCoverageEnabled, draftRecoveryBlocksDiscovery),
          reportMissingFeatures: false,
          draftRecoveryBlocksDiscovery,
          reproStepStyle,
          bugsprayUrl: publicBugsprayUrl.href,
          connectionError: error instanceof Error ? error.message : String(error)
        });
      }
    }
  );

  server.registerTool(
    "search_findings",
    {
      title: "Search bugspray findings",
      description: "Search published findings and validation drafts before submission to prevent duplicates. Inspect and repair action_required matches instead of creating replacements. An exact fixed match is a regression candidate; call run_finding_repro instead of submitting it again. A pull-request-verified fix remains fixed until the linked pull request is confirmed merged. Matches title, description, URL, and tags with up to eight unique query terms in any order; exact phrases rank first. Longer valid queries use exact-phrase matching.",
      inputSchema: z.object({
        query: z.string().trim().optional(),
        status: z.enum(["open", "in_progress", "fixed", "dismissed", "duplicate", "needs_review"]).optional(),
        minSeverity: z.number().min(1).max(10).optional(),
        maxSeverity: z.number().min(1).max(10).optional(),
        sort: z.enum(["createdAt", "updatedAt", "severity", "status"]).default("createdAt"),
        direction: z.enum(["asc", "desc"]).default("desc")
      }),
      annotations: readOnlyAnnotations
    },
    async (input) => {
      const query = new URLSearchParams();
      if (input.query) query.set("q", input.query);
      if (input.status) query.set("status", input.status);
      if (input.minSeverity !== undefined) query.set("minSeverity", String(input.minSeverity));
      if (input.maxSeverity !== undefined) query.set("maxSeverity", String(input.maxSeverity));
      query.set("includeValidationDrafts", "true");
      query.set("sort", input.sort);
      query.set("direction", input.direction);
      return toolResult(withRemediationGuidance(decorateFindingList(await api(`/findings?${query}`))));
    }
  );

  server.registerTool(
    "validate_repro_script",
    {
      title: "Validate a Playwright repro script",
      description:
        "Run deterministic static checks before submit_finding, retry_repro_validation, or replace_repro_script. Supply the exact ordered reproSteps that the script maps with Repro N markers. Fix every error, including missing bug-or-healthy races, aggregate or opaque terminal evidence, one-sided text gates, premature conclusive outcomes, unverified shared fixtures, absence-only healthy outcomes, and unclassified inconclusive results. Review warnings for hard-coded counts, synthetic user-visible inputs, form controls used as terminal evidence, shared data, or brittle locators, then rerun this tool after revisions. This does not create a finding or queue a browser run.",
      inputSchema: reproPreflightSchema,
      annotations: readOnlyAnnotations
    },
    async (input: Record<string, unknown>) => preflightToolResult(
      await preflightMcpReproScript(input, artifactMode)
    )
  );

  server.registerTool(
    "get_finding",
    {
      title: "Get bugspray finding",
      description:
        'Get one finding. Use view "status" for one compact status check; use wait_for_findings instead of repeatedly polling. Omit view for artifacts, logs, full repro history, duplicate inspection, or validation repair.',
      inputSchema: z.object({
        id: z.string().trim().min(1),
        view: z.enum(["full", "status"]).default("full")
      }).strict(),
      annotations: readOnlyAnnotations
    },
    async ({ id, view }) => {
      const suffix = view === "status" ? "?view=status" : "";
      const finding = decorateValidationState(await api(`/findings/${encodeURIComponent(id)}${suffix}`));
      return toolResult(view === "status" ? findingStatusView(finding) : withRemediationGuidance(finding));
    }
  );

  server.registerTool(
    "wait_for_findings",
    {
      title: "Wait for bugspray findings",
      description:
        "Wait for one or more queued finding validations, repro replacements, or canonical repro runs. Returns compact statuses when every finding is terminal or the bounded timeout expires. Prefer this batch wait over repeated get_finding calls.",
      inputSchema: z.object({
        findingIds: z.array(z.string().trim().min(1)).min(1).max(25),
        timeoutSeconds: waitTimeoutSecondsSchema
      }).strict(),
      annotations: readOnlyAnnotations
    },
    async ({ findingIds, timeoutSeconds }) => toolResult(await waitForFindingStatuses(
      [...new Set(findingIds)],
      timeoutSeconds
    ))
  );

  async function waitForFindingStatuses(findingIds: string[], timeoutSeconds: number) {
    const { state: findings, timedOut } = await waitForMcpState(
      () => Promise.all(findingIds.map(async (id) => findingStatusView(
        decorateValidationState(await api(`/findings/${encodeURIComponent(id)}?view=status`))
      ) as Record<string, unknown>)),
      (values) => !values.some(findingStatusIsPending),
      timeoutSeconds
    );
    const pendingFindingIds = findings.filter(findingStatusIsPending).map((finding) => String(finding.id));
    return { completed: !pendingFindingIds.length, timedOut, pendingFindingIds, findings };
  }

  server.registerTool(
    "get_finding_video_download",
    {
      title: "Download a finding video",
      description:
        "Get a download URL for the latest retained runner video whose outcome is reproduced. Hosted URLs expire in five minutes and should be downloaded immediately; tokenless localhost instances return their direct local URL.",
      inputSchema: z.object({ findingId: z.string().trim().min(1) }).strict(),
      annotations: readOnlyAnnotations
    },
    async ({ findingId }) => {
      const finding = await api(`/findings/${encodeURIComponent(findingId)}`) as Record<string, unknown>;
      const reproRuns = Array.isArray(finding.reproRuns) ? finding.reproRuns : [];
      const run = reproRuns.find((candidate) => {
        const value = candidate as Record<string, unknown>;
        return value.outcome === "reproduced" && Array.isArray(value.artifacts) &&
          value.artifacts.some((artifact) => ["download_video", "video"].includes(
            String((artifact as Record<string, unknown>).kind)
          ));
      }) as Record<string, unknown> | undefined;
      const artifacts = Array.isArray(run?.artifacts) ? run.artifacts as Record<string, unknown>[] : [];
      const artifact = artifacts.find((candidate) => candidate.kind === "download_video") ||
        artifacts.find((candidate) => candidate.kind === "video");
      if (!run || !artifact) {
        throw new Error(`Finding ${findingId} has no retained reproduced runner video.`);
      }
      return toolResult({
        findingId,
        reproRunId: run.id,
        outcome: run.outcome,
        filename: artifact.filename,
        mimeType: artifact.mimeType,
        sizeBytes: artifact.sizeBytes,
        ...mcpArtifactDownloadUrl(publicBugsprayUrl, String(artifact.id), apiToken)
      });
    }
  );

  server.registerTool(
    "assign_finding",
    {
      title: "Assign a bugspray finding",
      description:
        "Assign a finding to an active Bugspray owner, admin, or reviewer by email, or pass null to unassign it. If the finding has a linked Linear issue, Bugspray updates its assignee too.",
      inputSchema: assignFindingInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async ({ findingId, assigneeEmail }) => toolResult(await api(`/findings/${encodeURIComponent(findingId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ assigneeEmail })
    }))
  );

  server.registerTool(
    "update_finding_status",
    {
      title: "Update bugspray finding status",
      description:
        "Move a published finding through the remediation workflow. A linked Linear issue moves to Backlog for open, Started for in_progress, Completed for fixed, and Canceled for dismissed or duplicate. A linked GitHub issue stays open for open or in_progress, closes as completed for fixed, and closes as not planned for dismissed or duplicate. needs_review leaves both unchanged. Use in_progress only while actively working on it; when connected as a Bugspray user, this also assigns the finding to that user. Use fixed only after verifying the fix, open to return it to the backlog, dismissed to mark a confirmed false positive with explanatory feedback, and duplicate to close a duplicate report. To reverse a false-positive decision, use a non-dismissed status and pass null as falsePositiveFeedback; Bugspray retains the feedback for audit history but stops returning or displaying it.",
      inputSchema: z.object({
        findingId: z.string().trim().min(1),
        status: z.enum(MCP_SETTABLE_FINDING_STATUSES),
        falsePositiveFeedback: z.string().trim().min(1).nullable().optional().describe("Required when status is dismissed; explain why the finding is not a bug. Pass null with a non-dismissed status to withdraw previous feedback.")
      }).strict().superRefine((input, context) => {
        if (input.status === "dismissed" && !input.falsePositiveFeedback) {
          context.addIssue({
            code: "custom",
            path: ["falsePositiveFeedback"],
            message: "falsePositiveFeedback is required when marking a finding as a false positive."
          });
        }
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async ({ findingId, status, falsePositiveFeedback }) => toolResult(decorateValidationState(await api(`/findings/${encodeURIComponent(findingId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status, falsePositiveFeedback })
    })))
  );

  server.registerTool(
    "update_finding_severity",
    {
      title: "Update bugspray finding severity",
      description:
        "Update a finding's 1.0–10.0 severity. Linear maps Critical to Urgent, High to High, Medium to Normal, Low to Low, and Negligible to No priority. GitHub replaces one Bugspray-managed priority label and preserves every other label.",
      inputSchema: findingSeverityUpdateSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async ({ findingId, severity }) => toolResult(await api(`/findings/${encodeURIComponent(findingId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ severity })
    }))
  );

  server.registerTool(
    "withdraw_validation_draft",
    {
      title: "Withdraw an invalid validation draft",
      description:
        "Archive an action_required or platform_error validation draft after evidence shows it is not a valid bug. Published findings and running validations cannot be withdrawn with this tool; retained evidence remains available by direct link.",
      inputSchema: z.object({ findingId: z.string().trim().min(1) }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
    },
    async ({ findingId }) => toolResult(await api(`/findings/${encodeURIComponent(findingId)}/validation-draft`, {
      method: "DELETE"
    }))
  );

  server.registerTool(
    "retest_slack_finding",
    {
      title: "Retest a finding and reply in Slack",
      description: "Queue a canonical retest from the current verified Slack message or mention. Copy team_id, channel_id and message_ts from slack_context into slackMessage. Bugspray tracks completion durably and posts each attempt's actual outcome in the original thread even after the agent finishes. Repeating the same Slack request does not start another run. Never invent request identifiers.",
      inputSchema: slackRetestSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async (input) => toolResult(await api("/slack-retests", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input)
    }))
  );

  server.registerTool(
    "run_finding_repro",
    {
      title: "Run a finding's canonical repro",
      description:
        'Queue the canonical Playwright script already attached to this finding. Call wait_for_findings for the outcome, then fetch the full finding for runner-recorded evidence. A conclusive outcome updates status automatically: not_reproduced sets fixed; reproduced preserves in_progress, leaves a pull-request-verified fixed finding fixed until its PR is confirmed merged, then reopens it to in_progress; otherwise reproduced sets open. Other outcomes leave status unchanged.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: z.object({ findingId: z.string().trim().min(1) }).strict()
    },
    async ({ findingId }) => toolResult(await api(`/findings/${encodeURIComponent(findingId)}/repro`, {
      method: "POST"
    }))
  );

  server.registerTool(
    "submit_fix_verification",
    {
      title: "Submit fix PR",
      description:
        "Link a proposed fix PR without requiring a deployment, or optionally run Playwright verification against an exact reachable build. With only the PR URL and commit SHA, Bugspray records the fix as not verified and leaves status unchanged. With a target URL, Bugspray reuses the finding's canonical repro unless a replacement script is supplied; not_reproduced sets the finding fixed, while reproduced preserves in_progress remediation and otherwise sets it open. An open finding returns a structured recommendation to mark it in progress.",
      inputSchema: fixVerificationSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    async (input: Record<string, unknown>) => {
      const findingId = String(input.findingId);
      const finding = await api(`/findings/${encodeURIComponent(findingId)}`) as Record<string, unknown>;
      if (input.reproScript !== undefined || input.reproScriptPath !== undefined) {
        const preflight = await preflightMcpReproScript({
          ...input,
          reproSteps: finding.reproSteps
        }, artifactMode);
        if (!preflight.accepted) return preflightToolResult(preflight);
      }
      const reproScript = artifactMode === "inline"
        ? input.reproScript === undefined
          ? undefined
          : encodeInlineReproScript(input.reproScript as InlineReproScript)
        : input.reproScriptPath === undefined
          ? undefined
          : await readReproScript(String(input.reproScriptPath));
      const findingRecord = finding && typeof finding === "object" && !Array.isArray(finding)
        ? finding as Record<string, unknown>
        : {};
      const result = await api(`/findings/${encodeURIComponent(findingId)}/fix-verifications`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pullRequestUrl: input.pullRequestUrl,
          commitSha: input.commitSha,
          targetUrl: input.targetUrl,
          reproScript
        })
      });
      const resultRecord: Record<string, unknown> = result && typeof result === "object" && !Array.isArray(result)
        ? result as Record<string, unknown>
        : { result };
      return toolResult({
        ...resultRecord,
        ...(findingRecord.status === "open" ? {
          recommendedNextAction: {
            tool: "update_finding_status",
            arguments: { findingId, status: "in_progress" },
            reason: "This finding is still open. Mark it in progress now that implementation work has started."
          }
        } : {}),
        interpretation: resultRecord.status === "not_run"
          ? "The PR is linked but not verified. Add a reachable target URL later to run the canonical repro. Finding status is unchanged."
          : 'Call wait_for_findings. not_reproduced means the fix passed and sets fixed; reproduced means the bug persists and preserves in_progress remediation, otherwise setting open.'
      });
    }
  );

  server.registerTool(
    "get_ingestion_stats",
    {
      title: "Get bugspray ingestion stats",
      description: "Inspect recent submission successes and descriptive schema, upload, or server errors.",
      inputSchema: z.object({}),
      annotations: readOnlyAnnotations
    },
    async () => toolResult(await api("/ingestion-stats"))
  );

  server.registerTool(
    "list_auth_profiles",
    {
      title: "List bugspray authentication profiles",
      description:
        "List safe authentication profile metadata before submitting a protected finding. previewOriginPatterns shows which preview hosts a profile may explore through start_authenticated_discovery's applicationUrl. State files, cookies, credentials, and server paths are never returned.",
      inputSchema: z.object({}),
      annotations: readOnlyAnnotations
    },
    async () => {
      const result = await api("/auth-profiles") as { authProfiles?: Array<Record<string, unknown>> };
      return toolResult({
        authProfiles: (result.authProfiles || []).map((profile) => ({
          id: profile.id,
          name: profile.name,
          origin: typeof profile.verifyUrl === "string" ? new URL(profile.verifyUrl).origin : null,
          status: profile.status,
          automaticReauthConfigured: profile.automaticReauthConfigured === true,
          automaticReauthBlockedUntil: profile.automaticReauthBlockedUntil || null,
          previewOriginPatterns: Array.isArray(profile.previewOriginPatterns) ? profile.previewOriginPatterns : [],
          localAuthenticationInProgress: localAuthProcesses.has(String(profile.id))
        }))
      });
    }
  );

  if (surfaceCoverageEnabled) {
    const changeCoverage = (method: "POST" | "DELETE", input: Record<string, unknown>) => api("/surface-coverage", {
      method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(input)
    });
    server.registerTool("get_surface_coverage", {
      title: "Read workflow coverage", inputSchema: surfaceReadSchema, annotations: readOnlyAnnotations,
      description: "Read one profile/application origin. Handle outstanding followUps before routine coverage; restoration comes first. followUps and followUpCount span the whole environment regardless of routePrefix/query; followUpOwner optionally selects the responsible person or automation. nextTargets prioritize matching follow-ups while retaining routine gaps and rechecks. Reuse existing workflowKey values. Preview applicationUrl must match the profile allowlist."
    }, async (input) => toolResult(await getCoverage(input)));
    server.registerTool("record_surface_coverage", {
      title: "Checkpoint completed workflows", inputSchema: surfaceRecordSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      description: "Save workflows using the exact discovery session ID and stable workflowKey. Omit followUp to preserve it; include it to create/update responsibility, next step, blocker or verified resolution. Use expectedVersion 0 to create, otherwise the current followUp.version. A follow_up_conflict requires rereading current state before deciding how to retry. Resolved requires verified evidence and a resolution. Capacity or follow-up conflicts reject only affected entries; inspect rejected and retain unsaved obligations."
    }, async (input) => toolResult(await changeCoverage("POST", input)));
    server.registerTool("forget_surface_coverage", {
      title: "Forget obsolete QA metadata", inputSchema: surfaceForgetSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description: "Forget explicitly selected obsolete coverage IDs in one profile/application origin. Changes only QA metadata. Require explicit operator intent; do not erase useful coverage to make room."
    }, async (input) => toolResult(await changeCoverage("DELETE", input)));
  }
  if (authenticatedDiscovery) {
    const sessionSchema = { sessionId: z.string().trim().min(1) };
    // Session requests share the same strict identity and internal API boundary.
    const registerDiscoveryRequest = ({ name, method, suffix = "", ...metadata }: {
      name: string; title: string; description: string; annotations: ToolAnnotations;
      method?: "POST" | "DELETE"; suffix?: string
    }) => server.registerTool(name, { ...metadata, inputSchema: z.object(sessionSchema).strict() },
      async ({ sessionId }) => toolResult(await api(
        `/discovery-sessions/${encodeURIComponent(sessionId)}${suffix}`, { method }
      )));
    const action = (sessionId: string, body: Record<string, unknown>) => api(
      `/discovery-sessions/${encodeURIComponent(sessionId)}/action`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
    );

    server.registerTool(
      "start_authenticated_discovery",
      {
        title: "Start authenticated browser discovery",
        description:
          "Queue an isolated bugspray browser. Up to three credential-backed sessions can run concurrently; extra sessions wait for capacity. Keep the returned session ID and use wait_for_discovery_session until ready or finished within the actual task deadline. Queued and starting are pending, not failures. Credentials and cookies remain inside bugspray.",
        inputSchema: z.object({
          profileId: z.string().trim().min(1).describe("A ready or automatic-reauthentication profile ID returned by list_auth_profiles."),
          sourceRunId: z.string().trim().min(1).max(200).optional(),
          applicationUrl: httpUrl.optional().describe(
            "Optional preview host to explore instead of the profile's own application origin, such as https://pr-1234.next.syncly-dev.net. Rejected unless the profile lists a matching preview origin."
          )
        }).strict(),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
      },
      async (input) => toolResult(await api("/discovery-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input)
      }))
    );

    registerDiscoveryRequest({
      name: "get_discovery_session",
      title: "Get authenticated discovery status",
      description: "Read an authenticated discovery session's current status, expiry and error. Prefer wait_for_discovery_session while queued or starting.",
      annotations: readOnlyAnnotations
    });

    server.registerTool(
      "wait_for_discovery_session",
      {
        title: "Wait for authenticated discovery",
        description: "Wait until this session is ready or finished, or the bounded wait expires. A timedOut result leaves the browser pending: wait again on the same ID within the actual task deadline. A wait timeout is not a startup failure or a reason to stop the session.",
        inputSchema: z.object(sessionSchema).extend({ timeoutSeconds: waitTimeoutSecondsSchema }).strict(),
        annotations: readOnlyAnnotations
      },
      async ({ sessionId, timeoutSeconds }) => {
        const { state: session, timedOut } = await waitForMcpState(
          async () => await api(`/discovery-sessions/${encodeURIComponent(sessionId)}`) as Record<string, unknown>,
          (value) => value.ready === true || value.status === "finished",
          timeoutSeconds
        );
        return toolResult({ ready: session.ready === true, timedOut, session });
      }
    );

    registerDiscoveryRequest({
      name: "stop_discovery_session", method: "DELETE",
      title: "Stop authenticated browser discovery",
      description: "Destroy this run's isolated browser and discard its private authentication state. Stop discovery before waiting for canonical finding validations, which use independent browsers. Credentials and cookies are never returned to the agent.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
    });

    server.registerTool(
      "browser_snapshot",
      {
        title: "Inspect authenticated page",
        description: "Return the active page URL, title, and accessibility snapshot for an authenticated discovery session.",
        inputSchema: z.object(sessionSchema).strict(),
        annotations: readOnlyAnnotations
      },
      async ({ sessionId }) => toolResult(await action(sessionId, { action: "snapshot" }))
    );

    server.registerTool(
      "browser_navigate",
      {
        title: "Navigate authenticated page",
        description: "Navigate within the authentication profile's application origin and return the settled page snapshot.",
        inputSchema: z.object({ ...sessionSchema, url: httpUrl }).strict(),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
      },
      async ({ sessionId, url }) => toolResult(await action(sessionId, { action: "navigate", url }))
    );

    server.registerTool(
      "browser_click",
      {
        title: "Click authenticated page element",
        description: "Click one uniquely matched element and return the resulting page snapshot.",
        inputSchema: z.object({ ...sessionSchema, locator: discoveryLocatorSchema }).strict(),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
      },
      async ({ sessionId, locator }) => toolResult(await action(sessionId, { action: "click", locator }))
    );

    server.registerTool(
      "browser_drag",
      {
        title: "Drag authenticated page element",
        description: "Drag one uniquely matched source to a uniquely matched target and return the resulting page snapshot. Optional relative positions support grids, canvases, and resize handles.",
        inputSchema: z.object({
          ...sessionSchema,
          source: discoveryLocatorSchema,
          target: discoveryLocatorSchema,
          sourcePosition: discoveryPositionSchema.optional(),
          targetPosition: discoveryPositionSchema.optional()
        }).strict(),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
      },
      async ({ sessionId, source, target, sourcePosition, targetPosition }) => toolResult(await action(sessionId, {
        action: "drag",
        source,
        target,
        sourcePosition,
        targetPosition
      }))
    );

    server.registerTool(
      "browser_fill",
      {
        title: "Fill authenticated page field",
        description: "Fill one uniquely matched form control and return the resulting page snapshot.",
        inputSchema: z.object({ ...sessionSchema, locator: discoveryLocatorSchema, value: z.string() }).strict(),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
      },
      async ({ sessionId, locator, value }) =>
        toolResult(await action(sessionId, { action: "fill", locator, value }))
    );

    server.registerTool(
      "browser_press",
      {
        title: "Press key on authenticated page",
        description: "Press a Playwright key such as Enter or Escape on one uniquely matched element.",
        inputSchema: z.object({ ...sessionSchema, locator: discoveryLocatorSchema, key: z.string().min(1) }).strict(),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
      },
      async ({ sessionId, locator, key }) =>
        toolResult(await action(sessionId, { action: "press", locator, value: key }))
    );

    server.registerTool(
      "browser_select_option",
      {
        title: "Select authenticated page option",
        description: "Select one or more values in a uniquely matched select control.",
        inputSchema: z.object({
          ...sessionSchema,
          locator: discoveryLocatorSchema,
          values: z.array(z.string()).min(1)
        }).strict(),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
      },
      async ({ sessionId, locator, values }) =>
        toolResult(await action(sessionId, { action: "select", locator, values }))
    );

    server.registerTool(
      "browser_check",
      {
        title: "Set authenticated checkbox",
        description: "Check or uncheck one uniquely matched checkbox and return the resulting page snapshot.",
        inputSchema: z.object({
          ...sessionSchema,
          locator: discoveryLocatorSchema,
          checked: z.boolean().default(true)
        }).strict(),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
      },
      async ({ sessionId, locator, checked }) =>
        toolResult(await action(sessionId, { action: "check", locator, checked }))
    );

    server.registerTool(
      "browser_console_messages",
      {
        title: "Inspect authenticated browser console",
        description: "Return the most recent console messages from the discovery browser without response bodies or credentials.",
        inputSchema: z.object(sessionSchema).strict(),
        annotations: readOnlyAnnotations
      },
      async ({ sessionId }) => toolResult(await action(sessionId, { action: "console" }))
    );

    server.registerTool(
      "browser_network_requests",
      {
        title: "Inspect authenticated browser network",
        description: "Return recent request methods, URLs, and status codes without headers, bodies, cookies, or credentials.",
        inputSchema: z.object(sessionSchema).strict(),
        annotations: readOnlyAnnotations
      },
      async ({ sessionId }) => toolResult(await action(sessionId, { action: "network" }))
    );

    server.registerTool(
      "browser_take_screenshot",
      {
        title: "Capture authenticated discovery screenshot",
        description: "Capture and inspect a full-page PNG for discovery. Discovery screenshots cannot be attached to submit_finding; Bugspray records the submitted repro instead.",
        inputSchema: z.object(sessionSchema).strict(),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
      },
      async ({ sessionId }) => imageToolResult(await api(
        `/discovery-sessions/${encodeURIComponent(sessionId)}/screenshot`,
        { method: "POST" }
      ))
    );

    registerDiscoveryRequest({
      name: "browser_start_recording", method: "POST", suffix: "/recording/start",
      title: "Start clean authenticated evidence recording",
      description: "Restart this discovery's isolated context from its own current state and begin video. Reproduce only the final deterministic action sequence after calling this tool.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    });

    registerDiscoveryRequest({
      name: "browser_stop_recording", method: "POST", suffix: "/recording/stop",
      title: "Finish authenticated evidence recording",
      description: "Finalize the current WebM for discovery review. Discovery video cannot be attached to submit_finding; Bugspray records the submitted repro instead.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    });
  }

  if (localAuthentication) server.registerTool(
    "authenticate_profile",
    {
      title: "Authenticate a bugspray profile",
      description:
        "Open visible Chrome on this machine for a configured profile. Use only while the user is present and agrees to complete sign-in. When they close Chrome, the local MCP server uploads the session to bugspray over its protected API.",
      inputSchema: z.object({ profileId: z.string().trim().min(1) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    async ({ profileId }) => {
      if (localAuthProcesses.has(profileId)) throw new Error("Authentication is already running for this profile.");
      if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
        throw new Error("Visible browser authentication requires a desktop session (DISPLAY or WAYLAND_DISPLAY).");
      }

      const profile = await api(`/auth-profiles/${encodeURIComponent(profileId)}`) as AuthProfile;
      const tempDir = await mkdtemp(path.join(tmpdir(), "bugspray-auth-"));
      const statePath = path.join(tempDir, "storage-state.json");
      await writeFile(statePath, "", { mode: 0o600 });
      const args = ["exec", "playwright", "open"];
      if (localChromeChannel()) args.push("--channel", "chrome");
      args.push("--save-storage", statePath, profile.loginUrl);

      const child = spawn("pnpm", args, {
        cwd: rootDir,
        env: process.env,
        stdio: "ignore"
      });
      localAuthProcesses.set(profile.id, child);
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (error: Error) => reject(error);
          child.once("error", onError);
          child.once("spawn", () => {
            child.off("error", onError);
            resolve();
          });
        });
      } catch (error) {
        localAuthProcesses.delete(profile.id);
        await rm(tempDir, { recursive: true, force: true });
        throw new Error("Could not open the local authentication browser.", { cause: error });
      }
      let settled = false;
      const finish = async (exitCode: number | null, launchError?: Error) => {
        if (settled) return;
        settled = true;
        try {
          if (launchError) throw launchError;
          if (exitCode !== 0) throw new Error("The authentication browser closed before saving a session.");
          const storageState = JSON.parse(await readFile(statePath, "utf8")) as unknown;
          await api(`/auth-profiles/${encodeURIComponent(profile.id)}/storage-state`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(storageState)
          });
        } catch (error) {
          console.error(`Could not authenticate bugspray profile ${profile.id}:`, error instanceof Error ? error.message : error);
        } finally {
          localAuthProcesses.delete(profile.id);
          await rm(tempDir, { recursive: true, force: true });
        }
      };
      child.once("error", (error) => void finish(null, error));
      child.once("close", (code) => void finish(code));

      return toolResult({
        profileId: profile.id,
        status: "authentication_started",
        instructions: "Complete sign-in in the visible Chrome window, then close it. Call list_auth_profiles again after the session is uploaded."
      });
    }
  );

  server.registerTool(
    "get_feedback",
    {
      title: "Check bugspray feedback",
      description: "Check whether a bugspray feedback receipt is open, addressed, or verified, including its resolution note and pull request link.",
      inputSchema: z.object({ feedbackId: z.string().trim().min(1).max(200) }).strict(),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async ({ feedbackId }) => toolResult(await api(`/agent-feedback/${encodeURIComponent(feedbackId)}`))
  );

  server.registerTool(
    "submit_feedback",
    {
      title: "Send feedback about bugspray",
      description:
        "Send concise feedback about the bugspray MCP, its tools, guidance, authentication, errors, or submission experience. Retain the returned feedback ID and call get_feedback later for resolution status. Do not include credentials, cookies, tokens, or other secrets.",
      inputSchema: agentFeedbackSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async (input) => toolResult(await api("/agent-feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input)
    }))
  );

  server.registerTool(
    "submit_finding",
    {
      title: "Submit verified bugspray finding",
      description:
        `Submit one real, non-duplicate finding that meets the finding bar after the application has settled. ${runtimeIdentityGuidance} ${slackNotificationGuidance} Follow the current missing-feature policy returned by get_reporting_guide. For claims that shipped behavior is broken, use authoritative product evidence to establish that observed behavior contradicts intended behavior. Source code may explain implementation but does not by itself prove product intent; reproduction proves occurrence, not defect. ${findingAnalysisGuidance} Every scenario must start from a plausible user goal with realistic user-chosen inputs and actions; scenarios built mainly to name or force an internal tool or implementation detail do not qualify. ${realisticInputGuidance} Except for security or privacy findings, every required precondition must be reachable through a supported product surface used by normal users and visible in the repro; hidden fixture, database, DevTools, or raw internal API state does not qualify. Do not treat an accessible name, aria-label, title, or automation locator text as a visible product label unless it is rendered and readable in the recorded viewport; a passing locator assertion does not establish the reporting bar. Run validate_repro_script first; static errors block submission and warnings require review. A deterministic Playwright repro is required and creates an unpublished validation draft; do not call it submitted until wait_for_findings reports passed. Do not attach screenshots or video: Bugspray records the validation run as the authoritative visual evidence. Never submit cosmetic or best-practice-only observations, minor accessibility or keyboard-navigation gaps that do not materially impair a workflow, a spinner, skeleton, intermediate render, pending response, browser-tool state such as about:blank, speculation, unrelated console noise, fabricated artifact, or unverified timeout.`,
      inputSchema: submitSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async (input: LocalSubmission | InlineSubmission) => {
      const preflight = await preflightMcpReproScript(
        artifactMode === "inline"
          ? { reproScript: (input as InlineSubmission).automation.reproScript, reproSteps: input.reproSteps }
          : { reproScriptPath: (input as LocalSubmission).automation.reproScriptPath, reproSteps: input.reproSteps },
        artifactMode
      );
      if (!preflight.accepted) return preflightToolResult(preflight);
      const metadata = {
        title: input.title,
        description: input.description,
        analysis: input.analysis,
        analysisConfidence: input.analysisConfidence,
        url: input.url,
        severity: input.severity,
        reproSteps: input.reproSteps,
        tags: input.tags || [],
        agentName: formatRuntimeIdentity(input.modelName, input.reasoningEffort),
        sourceRunId: input.sourceRunId || null,
        appBaseUrl: input.appBaseUrl || null,
        ...(input.suppressSlackNotification === true ? { notifySlack: false } : {}),
        requiresAuth: input.authentication.mode !== "none",
        authProfileId: input.authentication.mode === "profile" ? input.authentication.profileId : null,
        reproValidationRequired: true
      };
      if (artifactMode === "path" && isRemoteBugsprayUrl(bugsprayUrl)) {
        const files = await prepareLocalSubmissionFiles(input as LocalSubmission);
        const uploadIds = await uploadStagedFiles(api, files);
        return toolResult(withReproPreflight(decorateValidationState(await api("/findings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ metadata, uploadIds })
        })), preflight));
      }
      if (artifactMode === "inline" && options.apiRequest) {
        return toolResult(withReproPreflight(decorateValidationState(await api("/findings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            metadata,
            inlineFiles: inlineSubmissionFiles(input as InlineSubmission)
          })
        })), preflight));
      }

      const form = new FormData();
      form.append("metadata", JSON.stringify(metadata));
      await appendSubmissionFiles(form, input, artifactMode);
      return toolResult(withReproPreflight(
        decorateValidationState(await api("/findings", { method: "POST", body: form })),
        preflight
      ));
    }
  );

  server.registerTool(
    "replace_repro_script",
    {
      title: "Replace a published finding's repro script",
      description:
        'Live-validate a revised canonical Playwright script before attaching it to a published finding. Run validate_repro_script first. The current script and latest canonical result stay unchanged while the candidate runs. Call wait_for_findings until reproReplacementStatus is terminal; activation requires exactly two matching conclusive outcomes with non-empty runner video. For a fixed regression candidate, call run_finding_repro after activation; a pull-request-verified fix reopens only after that pull request is confirmed merged.',
      inputSchema: retrySchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    async (input: Record<string, unknown>) => {
      const findingId = String(input.findingId);
      const preflight = await preflightMcpReproScript({
        ...input,
        reproSteps: await findingReproSteps(findingId)
      }, artifactMode);
      if (!preflight.accepted) return preflightToolResult(preflight);
      const reproScript = artifactMode === "inline"
        ? encodeInlineReproScript((input as { reproScript: InlineReproScript }).reproScript)
        : await readReproScript((input as { reproScriptPath: string }).reproScriptPath);
      const result = await api(`/findings/${encodeURIComponent(findingId)}/repro-script`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reproScript })
      });
      const queued = result && typeof result === "object" && !Array.isArray(result)
        ? result as Record<string, unknown>
        : { result };
      return toolResult(withReproPreflight({
        ...queued,
        requiredAction:
          `The candidate is in live pre-attach validation; the current canonical script and latest result remain active. Call wait_for_findings for repro run ${String(queued.reproRunId || "that was queued")} until reproReplacementStatus is terminal. The candidate activates only after exactly two matching conclusive outcomes with non-empty video; updating it never changes the finding status. If this repairs a fixed regression candidate, after it activates call run_finding_repro; a pull-request-verified fix reopens only after that pull request is confirmed merged.`
      }, preflight));
    }
  );

  server.registerTool(
    "retry_repro_validation",
    {
      title: "Retry a bugspray repro validation",
      description:
        `Retry an unpublished validation draft. Supply a repaired Playwright script for action_required or platform_error after running validate_repro_script; optionally revise its ordered reproSteps in the same call while preserving the original claim. For a platform_error infrastructure retry, omit the script to reuse the existing script. Then call wait_for_findings until passed or another terminal result. ${draftRecoveryBlocksDiscovery ? "Keep repairing action_required drafts before new discovery." : "Unrelated discovery may continue while this draft is blocked."}`,
      inputSchema: validationRetrySchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async (input: Record<string, unknown>) => {
      const findingId = String(input.findingId);
      const hasScript = input.reproScript !== undefined || input.reproScriptPath !== undefined;
      const preflight = hasScript
        ? await preflightMcpReproScript({
            ...input,
            reproSteps: input.reproSteps ?? await findingReproSteps(findingId)
          }, artifactMode)
        : null;
      if (preflight && !preflight.accepted) return preflightToolResult(preflight);
      const reproScript = !hasScript
        ? undefined
        : artifactMode === "inline"
          ? encodeInlineReproScript((input as { reproScript: InlineReproScript }).reproScript)
          : await readReproScript((input as { reproScriptPath: string }).reproScriptPath);
      const result = decorateValidationState(await api(`/findings/${encodeURIComponent(findingId)}/repro-validation`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(reproScript === undefined ? {} : {
          reproScript,
          ...(input.reproSteps === undefined ? {} : { reproSteps: input.reproSteps })
        })
      }));
      return toolResult(preflight ? withReproPreflight(result, preflight) : result);
    }
  );

  server.registerResource(
    "reporting-guide",
    "bugspray://reporting-guide",
    {
      title: "bugspray reporting guide",
      description: "Complete skill-free workflow for verified findings and deterministic Playwright repros.",
      mimeType: "text/markdown"
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "text/markdown", text: (await currentReportingPolicy()).guide }]
    })
  );

  server.registerResource(
    "live-ingestion-schema",
    "bugspray://ingestion-schema",
    {
      title: "bugspray live ingestion schema",
      description: "The authoritative schema and artifact limits from the running bugspray API.",
      mimeType: "application/json"
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(await api("/findings/schema"), null, 2) }]
    })
  );

  server.registerPrompt(
    "report_verified_bug",
    {
      title: "Report a verified bug",
      description:
        "Guide an agent through settled-state verification, duplicate checking, evidence capture, and submission.",
      argsSchema: { candidate: z.string().describe("The observed symptom and any evidence already collected.") }
    },
    async ({ candidate }) => ({
      messages: [{
        role: "user" as const,
        content: {
          type: "text" as const,
          text: `${(await currentReportingPolicy()).guide}\n\nCandidate observation:\n${candidate}\n\nUse the bugspray MCP tools to verify and submit only if every requirement is met.`
        }
      }]
    })
  );

  return server;
}

async function recordMcpActivity(
  api: (pathname: string, init?: RequestInit) => Promise<unknown>,
  actor: BugsprayMcpServerOptions["activityActor"],
  client: { name: string; version: string } | undefined,
  toolName: string,
  input: unknown,
  result: CallToolResult | undefined,
  startedAt: number
) {
  const inputRecord = objectRecord(input);
  const output = objectRecord(result?.structuredContent);
  const attachedPreflight = objectRecord(output.reproPreflight);
  const preflight = toolName === "validate_repro_script" || Array.isArray(output.errors)
    ? output
    : attachedPreflight;
  const validationErrors = validationIssues(preflight.errors);
  const validationWarnings = validationIssues(preflight.warnings);
  const findingId = stringValue(inputRecord.findingId)
    || (toolName === "get_finding" ? stringValue(inputRecord.id) : undefined)
    || (toolName === "submit_finding" ? stringValue(output.id) : undefined);
  const reproRunId = stringValue(output.reproRunId);
  const discoverySessionId = stringValue(inputRecord.sessionId)
    || (toolName === "start_authenticated_discovery" ? stringValue(output.id) : undefined);
  const agentName = toolName === "submit_finding"
    ? runtimeIdentityFromInput(inputRecord)
    : stringValue(inputRecord.agentName);
  const sourceRunId = stringValue(inputRecord.sourceRunId);
  const scriptSha256 = result?.structuredContent ? await reproScriptSha256(inputRecord) : undefined;
  try {
    await api("/mcp-activity", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(MCP_ACTIVITY_REQUEST_TIMEOUT_MS),
      body: JSON.stringify({
        toolName,
        status: !result || result.isError ? "error" : "success",
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        ...(actor?.id ? { serviceTokenId: actor.id } : {}),
        ...(actor?.name ? { serviceTokenName: actor.name } : {}),
        ...(client?.name ? { clientName: client.name } : {}),
        ...(client?.version ? { clientVersion: client.version } : {}),
        ...(agentName ? { agentName } : {}),
        ...(sourceRunId ? { sourceRunId } : {}),
        ...(findingId ? { findingId } : {}),
        ...(reproRunId ? { reproRunId } : {}),
        ...(discoverySessionId ? { discoverySessionId } : {}),
        ...(scriptSha256 ? { scriptSha256 } : {}),
        validationErrors,
        validationWarnings
      })
    });
  } catch (error) {
    console.error(`Could not record MCP activity for ${toolName}:`, error instanceof Error ? error.message : error);
  }
}

function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringValue(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function formatRuntimeIdentity(modelName: string, reasoningEffort: string) {
  return `${modelName}, ${reasoningEffort}`;
}

function runtimeIdentityFromInput(input: Record<string, unknown>) {
  const modelName = stringValue(input.modelName);
  const reasoningEffort = stringValue(input.reasoningEffort);
  return modelName && reasoningEffort ? formatRuntimeIdentity(modelName, reasoningEffort) : undefined;
}

function validationIssues(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate) => {
    const issue = objectRecord(candidate);
    const ruleId = stringValue(issue.ruleId);
    const message = stringValue(issue.message);
    const line = Number(issue.line);
    return ruleId && message && Number.isSafeInteger(line) && line > 0
      ? [{ ruleId, line, message }]
      : [];
  });
}

async function reproScriptSha256(input: Record<string, unknown>) {
  try {
    const automation = objectRecord(input.automation);
    const inlineArtifact = objectRecord(input.reproScript).source
      ? objectRecord(input.reproScript)
      : objectRecord(automation.reproScript);
    const inlineSource = inlineArtifact.source;
    if (typeof inlineSource === "string" && inlineSource.length > 0) {
      return createHash("sha256").update(inlineSource, "utf8").digest("hex");
    }
    const reproScriptPath = stringValue(input.reproScriptPath) || stringValue(automation.reproScriptPath);
    if (!reproScriptPath) return undefined;
    return createHash("sha256").update(await readFile(reproScriptPath)).digest("hex");
  } catch {
    return undefined;
  }
}

async function readReproScript(reproScriptPath: string) {
  const file = await readFile(reproScriptPath);
  if (file.byteLength > MAX_REPRO_SCRIPT_BYTES) throw new Error("reproScriptPath must be at most 2 MB.");
  return { filename: path.basename(reproScriptPath), dataBase64: file.toString("base64") };
}

async function preflightMcpReproScript(input: Record<string, unknown>, artifactMode: ArtifactMode) {
  const source = artifactMode === "inline"
    ? inlineReproScriptBytes(input.reproScript as InlineReproScript).toString("utf8")
    : inlineArtifactBytes("reproScript", await readReproScript(String(input.reproScriptPath))).toString("utf8");
  const reproSteps = Array.isArray(input.reproSteps) ? input.reproSteps : undefined;
  return validateReproScript(source, reproSteps?.length);
}

function parseMcpBaseUrl(value: string, name: string) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error(`${name} must use http or https.`);
  return url;
}

async function requestApi(
  connection: {
    bugsprayUrl: URL;
    apiToken: string;
    cfAccessClientId: string;
    cfAccessClientSecret: string;
  },
  pathname: string,
  init?: RequestInit
) {
  const { bugsprayUrl, apiToken, cfAccessClientId, cfAccessClientSecret } = connection;
  const url = new URL(`api${pathname}`, bugsprayUrl.href.endsWith("/") ? bugsprayUrl : `${bugsprayUrl.href}/`);
  const headers = new Headers(init?.headers);
  if (apiToken) headers.set("Authorization", `Bearer ${apiToken}`);
  if (cfAccessClientId) {
    headers.set("CF-Access-Client-Id", cfAccessClientId);
    headers.set("CF-Access-Client-Secret", cfAccessClientSecret);
  }
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers,
      signal: init?.signal || AbortSignal.timeout(API_REQUEST_TIMEOUT_MS)
    });
  } catch (error) {
    throw new Error(`Cannot reach the bugspray API at ${bugsprayUrl.href}.`, { cause: error });
  }
  const text = await response.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // Preserve non-JSON error bodies for diagnosis.
  }
  if (!response.ok) {
    throw Object.assign(new Error(`bugspray ${response.status}: ${typeof body === "string" ? body : JSON.stringify(body)}`),
      typeof body === "object" && body ? { ...body, status: response.status } : { status: response.status });
  }
  return body;
}

function localChromeChannel() {
  return process.env.BUGSPRAY_PLAYWRIGHT_CHANNEL === "chrome" ||
    ["/usr/bin/google-chrome-stable", "/usr/bin/google-chrome"].some(existsSync);
}

function mcpArtifactDownloadUrl(publicBugsprayUrl: URL, artifactId: string, apiToken: string) {
  if (apiToken) return createMcpArtifactDownloadUrl(publicBugsprayUrl, artifactId, apiToken);
  if (isRemoteBugsprayUrl(publicBugsprayUrl)) {
    throw new Error("QA_SUITE_TOKEN is required to create remote artifact download URLs.");
  }
  const downloadUrl = new URL(`/api/artifacts/${encodeURIComponent(artifactId)}`, publicBugsprayUrl);
  downloadUrl.searchParams.set("download", "1");
  return { downloadUrl: downloadUrl.href, expiresAt: null };
}

function toolResult(data: unknown) {
  const structuredContent = data && typeof data === "object" && !Array.isArray(data)
    ? data as Record<string, unknown>
    : { data };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent
  };
}

function preflightToolResult(preflight: ReproScriptPreflight) {
  const result = toolResult({
    ...preflight,
    requiredAction: preflight.accepted
      ? preflight.warnings.length
        ? "Review the warnings, revise risks that apply, and rerun validate_repro_script before submission."
        : "Static preflight passed. Submit this exact script for recorded validation."
      : "Fix every error and rerun validate_repro_script. No finding or browser run was created."
  });
  return preflight.accepted ? result : { ...result, isError: true };
}

function withReproPreflight(data: unknown, preflight: ReproScriptPreflight) {
  return data && typeof data === "object" && !Array.isArray(data)
    ? { ...data as Record<string, unknown>, reproPreflight: preflight }
    : { data, reproPreflight: preflight };
}

function withRemediationGuidance(data: unknown) {
  return data && typeof data === "object" && !Array.isArray(data)
    ? { ...data as Record<string, unknown>, remediationGuidance: remediationLifecycleGuidance }
    : { data, remediationGuidance: remediationLifecycleGuidance };
}

function decorateValidationState(data: unknown) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const finding = data as Record<string, unknown>;
  if (finding.archivedAt && ["pending", "action_required", "platform_error"].includes(String(finding.reproValidationStatus))) {
    return { ...finding, publicationStatus: "withdrawn" };
  }
  const validationAction = finding.reproValidationStatus === "pending"
    ? 'Validation draft only, not a submitted finding. Call wait_for_findings until validation reaches a terminal state.'
    : finding.reproValidationStatus === "action_required"
      ? "Unresolved validation draft, not a submitted finding. Inspect the repro history, then call retry_repro_validation for a valid claim or withdraw_validation_draft if evidence shows the bug is invalid."
      : finding.reproValidationStatus === "platform_error"
        ? "Unpublished validation draft. Call retry_repro_validation with a preflight-checked repaired script, or omit the script to retry unchanged after infrastructure recovers. Revise reproSteps only with a matching repaired script and preserve the original claim; withdraw only an invalid claim."
        : null;
  if (validationAction) {
    return { ...finding, publicationStatus: "validation_draft", requiredAction: validationAction };
  }
  if (finding.reproValidationStatus !== "passed" && finding.reproValidationStatus !== "not_required") return data;
  const replacementAction = finding.reproReplacementStatus === "pending"
    ? 'A candidate repro replacement is still validating. The current canonical script remains active; call wait_for_findings until reproReplacementStatus is terminal.'
    : finding.reproReplacementStatus === "rejected" || finding.reproReplacementStatus === "action_required"
      ? "The candidate failed live pre-attach validation and was not activated. The current canonical script and latest result remain active; inspect latestReproReplacementRun for diagnostics, then submit a repaired candidate only if it still proves the exact finding. If the exact claim is no longer user-reachable, ask a human to Archive the finding in Bugspray instead; archiving preserves its evidence."
      : finding.reproReplacementStatus === "platform_error"
        ? "The candidate repro replacement could not run. The current canonical script remains active; retry the same candidate after the platform recovers."
        : null;
  return replacementAction
    ? { ...finding, publicationStatus: "published", requiredAction: replacementAction }
    : { ...finding, publicationStatus: "published" };
}

function findingStatusView(data: unknown) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const finding = data as Record<string, unknown>;
  return {
    id: finding.id,
    publicNumber: finding.publicNumber,
    status: finding.status,
    reproValidationStatus: finding.reproValidationStatus,
    publicationStatus: finding.publicationStatus,
    ...(finding.archivedAt ? { archivedAt: finding.archivedAt } : {}),
    ...(finding.reproReplacementStatus && finding.reproReplacementStatus !== "not_requested"
      ? { reproReplacementStatus: finding.reproReplacementStatus }
      : {}),
    ...(finding.latestReproRun ? { latestReproRun: compactReproRun(finding.latestReproRun) } : {}),
    ...(finding.latestReproReplacementRun
      ? { latestReproReplacementRun: compactReproRun(finding.latestReproReplacementRun) }
      : {})
  };
}

function compactReproRun(data: unknown) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const run = data as Record<string, unknown>;
  return {
    id: run.id,
    runnerStatus: run.runnerStatus,
    ...(run.outcome ? { outcome: run.outcome } : {}),
    ...(run.summary ? { summary: compactText(run.summary) } : {}),
    ...(run.error ? { error: compactText(run.error) } : {}),
    ...(run.retryAt ? { retryAt: run.retryAt } : {}),
    ...(typeof run.queuePosition === "number" ? { queuePosition: run.queuePosition } : {}),
    ...(Number(run.platformRetry) > 0 ? { platformRetry: run.platformRetry } : {})
  };
}

function findingStatusIsPending(finding: Record<string, unknown>) {
  if (finding.publicationStatus === "withdrawn") return false;
  if (finding.reproValidationStatus === "pending" || finding.reproReplacementStatus === "pending") return true;
  const run = finding.latestReproRun as Record<string, unknown> | null | undefined;
  return run ? ["queued", "starting", "running"].includes(String(run.runnerStatus)) : false;
}

function compactText(value: unknown) {
  return typeof value === "string" && value.length > 500
    ? `${value.slice(0, 497)}...`
    : value;
}

function decorateFindingList(data: unknown) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const result = data as Record<string, unknown>;
  return Array.isArray(result.findings)
    ? { ...result, findings: result.findings.map(decorateValidationState) }
    : data;
}

function unresolvedValidationDrafts(data: unknown) {
  const result = decorateFindingList(data);
  if (!result || typeof result !== "object" || Array.isArray(result)) return [];
  const findings = (result as Record<string, unknown>).findings;
  return Array.isArray(findings)
    ? findings.filter((finding) => finding && typeof finding === "object" &&
      ["pending", "action_required", "platform_error"].includes(String((finding as Record<string, unknown>).reproValidationStatus)))
    : [];
}

function imageToolResult(data: unknown) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return toolResult(data);
  const { dataBase64, ...metadata } = data as Record<string, unknown>;
  if (typeof dataBase64 !== "string" || typeof metadata.mimeType !== "string") return toolResult(data);
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(metadata, null, 2) },
      { type: "image" as const, data: dataBase64, mimeType: metadata.mimeType }
    ],
    structuredContent: metadata
  };
}

async function appendFiles(form: FormData, field: string, paths: string[]) {
  for (const filePath of paths) {
    if (!path.isAbsolute(filePath)) throw new Error(`${field} path must be absolute: ${filePath}`);
    const fileStat = await stat(filePath);
    if (!fileStat.isFile()) throw new Error(`${field} path is not a file: ${filePath}`);
    if (fileStat.size === 0) throw new Error(`${field} file is empty: ${filePath}`);
    form.append(field, await openAsBlob(filePath, { type: mimeType(field, filePath) }), path.basename(filePath));
  }
}

type LocalSubmission = z.infer<typeof localSubmitSchema>;
type InlineSubmission = z.infer<typeof inlineSubmitSchema>;
type InlineArtifact = z.infer<typeof inlineArtifactSchema>;
type InlineReproScript = z.infer<typeof inlineReproScriptSchema>;

function remoteSubmissionArtifacts(submission: InlineSubmission): Array<readonly [UploadField, InlineArtifact]> {
  return [
    ...(submission.trace ? [["trace", submission.trace] as const] : []),
    ...(submission.consoleLog ? [["consoleLog", submission.consoleLog] as const] : []),
    ...(submission.networkLog ? [["networkLog", submission.networkLog] as const] : [])
  ];
}

function localSubmissionPaths(submission: LocalSubmission): ReadonlyArray<readonly [UploadField, string]> {
  return [
    ...(submission.tracePath ? [["trace", submission.tracePath] as const] : []),
    ...(submission.consoleLogPath ? [["consoleLog", submission.consoleLogPath] as const] : []),
    ...(submission.networkLogPath ? [["networkLog", submission.networkLogPath] as const] : []),
    ["reproScript", submission.automation.reproScriptPath] as const
  ];
}

async function prepareLocalSubmissionFiles(submission: LocalSubmission) {
  return Promise.all(localSubmissionPaths(submission).map(([field, filePath]) => prepareUpload(field, filePath)));
}

async function appendSubmissionFiles(
  form: FormData,
  input: LocalSubmission | InlineSubmission,
  artifactMode: ArtifactMode
) {
  if (artifactMode === "inline") {
    const submission = input as InlineSubmission;
    await appendInlineFiles(form, "trace", submission.trace ? [submission.trace] : []);
    await appendInlineFiles(form, "consoleLog", submission.consoleLog ? [submission.consoleLog] : []);
    await appendInlineFiles(form, "networkLog", submission.networkLog ? [submission.networkLog] : []);
    const reproScript = submission.automation.reproScript;
    form.append(
      "reproScript",
      new Blob([new Uint8Array(inlineReproScriptBytes(reproScript))], { type: mimeType("reproScript", reproScript.filename) }),
      reproScript.filename
    );
    return;
  }

  const submission = input as LocalSubmission;
  await appendFiles(form, "trace", submission.tracePath ? [submission.tracePath] : []);
  await appendFiles(form, "consoleLog", submission.consoleLogPath ? [submission.consoleLogPath] : []);
  await appendFiles(form, "networkLog", submission.networkLogPath ? [submission.networkLogPath] : []);
  await appendFiles(form, "reproScript", [submission.automation.reproScriptPath]);
}

async function appendInlineFiles(form: FormData, field: string, artifacts: InlineArtifact[]) {
  for (const artifact of artifacts) {
    const bytes = inlineArtifactBytes(field, artifact);
    form.append(
      field,
      new Blob([new Uint8Array(bytes)], { type: mimeType(field, artifact.filename) }),
      artifact.filename
    );
  }
}

function inlineArtifactBytes(field: string, artifact: InlineArtifact) {
  validateInlineFilename(field, artifact.filename);
  if (artifact.dataBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(artifact.dataBase64)) {
    throw new Error(`${field} dataBase64 must be valid padded base64.`);
  }
  const bytes = Buffer.from(artifact.dataBase64, "base64");
  if (bytes.length === 0) throw new Error(`${field} file is empty: ${artifact.filename}`);
  const maxBytes = field === "reproScript" ? MAX_REPRO_SCRIPT_BYTES : MAX_INLINE_ARTIFACT_BYTES;
  if (bytes.length > maxBytes) {
    throw new Error(`${field} file exceeds the remote MCP limit of ${maxBytes / 1024 / 1024} MB: ${artifact.filename}`);
  }
  return bytes;
}

function inlineReproScriptBytes(reproScript: InlineReproScript) {
  validateInlineFilename("reproScript", reproScript.filename);
  const bytes = Buffer.from(reproScript.source, "utf8");
  if (bytes.length > MAX_REPRO_SCRIPT_BYTES) {
    throw new Error("reproScript source exceeds the remote MCP limit of 2 MB.");
  }
  return bytes;
}

function encodeInlineReproScript(reproScript: InlineReproScript) {
  return {
    filename: reproScript.filename,
    dataBase64: inlineReproScriptBytes(reproScript).toString("base64")
  };
}

function inlineSubmissionFiles(submission: InlineSubmission) {
  return [
    ...remoteSubmissionArtifacts(submission).map(([field, artifact]) => ({ field, ...artifact })),
    { field: "reproScript", ...encodeInlineReproScript(submission.automation.reproScript) }
  ];
}

function validateInlineFilename(field: string, filename: string) {
  if (/[\\/\u0000-\u001f\u007f]/.test(filename)) {
    throw new Error(`${field} filename must not contain a path or control characters: ${filename}`);
  }
  mimeType(field, filename);
}

function mimeType(field: string, filePath: string) {
  const extension = path.extname(filePath).toLowerCase();
  if (field === "video") {
    if (extension === ".mp4") return "video/mp4";
    if (extension === ".webm") return "video/webm";
  }
  if (field === "trace" && extension === ".zip") return "application/zip";
  if (field === "screenshot") {
    if (extension === ".png") return "image/png";
    if (extension === ".webp") return "image/webp";
    if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  }
  if ((field === "consoleLog" || field === "networkLog") && extension === ".json") {
    return "application/json";
  }
  if (field === "reproScript" && [".ts", ".js", ".mjs"].includes(extension)) return "text/plain";
  throw new Error(`${field} has an unsupported extension: ${extension || "none"}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await createBugsprayMcpServer().connect(new StdioServerTransport());
}
