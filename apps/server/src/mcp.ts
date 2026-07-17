import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, openAsBlob } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { DESCRIPTION_SECTION_LABELS, missingDescriptionSections } from "../../shared/descriptions.js";
import type { AuthProfile } from "../../shared/types.js";
import { agentFeedbackSchema } from "./validation.js";
import {
  isRemoteBugsprayUrl,
  prepareUpload,
  type UploadField,
  uploadStagedFiles
} from "./staged-upload-client.js";

const rootDir = typeof import.meta.dirname === "string" ? path.resolve(import.meta.dirname, "../../..") : "/";
const localAuthProcesses = new Map<string, ChildProcess>();
const MAX_INLINE_ARTIFACT_BYTES = 25 * 1024 * 1024;
const MAX_INLINE_ARTIFACT_BASE64_LENGTH = Math.ceil(MAX_INLINE_ARTIFACT_BYTES / 3) * 4;
const API_REQUEST_TIMEOUT_MS = 120_000;

type ArtifactMode = "path" | "inline";

export type BugsprayMcpServerOptions = {
  apiBaseUrl?: string;
  apiToken?: string;
  apiRequest?: (pathname: string, init?: RequestInit) => Promise<unknown>;
  artifactMode?: ArtifactMode;
  localAuthentication?: boolean;
  authenticatedDiscovery?: boolean;
  publicBaseUrl?: string;
};
const findingBar = `Finding bar:
- Pursue findings only when observed behavior breaks or materially impairs a real user workflow, produces an incorrect result or state, risks data loss, or creates a security or privacy failure.
- Skip cosmetic polish, wording, best-practice-only observations, and minor accessibility or keyboard-navigation gaps when the task still succeeds without material user harm. Do not spend time collecting evidence for them.
- Accessibility remains in scope when it prevents or materially impairs completing a workflow, hides critical information, or creates security or privacy risk.`;
const severityRubric = `Severity rubric:
- 1.0-2.9: cosmetic or minor usability problem; the task still succeeds.
- 3.0-4.9: non-core behavior is broken or causes significant friction; an easy workaround exists.
- 5.0-6.9: an important feature or workflow is partially or fully broken, but impact is limited or a reasonable workaround exists.
- 7.0-8.9: a core workflow is blocked, produces a critically wrong result, or corrupts recoverable data; there is no practical workaround or impact is broad.
- 9.0-9.9: the app or a major area is broadly unusable, data loss is irreversible, or there is serious security or privacy exposure.
- 10.0: catastrophic system-wide loss or compromise affecting most users; reserve this score for the worst credible incidents.

Choose the band from observed user impact first. Within that band, use the lower end for isolated, intermittent, or easily recoverable impact and the upper end for widespread, reliable, or costly-to-recover impact. Do not increase severity because the implementation looks complex, logs are noisy, or many artifacts were captured. If impact is uncertain, use the lowest score supported by the evidence.`;

const reportingGuide = `# Reporting findings with bugspray

${findingBar}

Use this sequence:

1. Before new discovery, handle validation drafts returned by get_reporting_guide. Inspect every action_required draft with get_finding, replace its script with retry_repro_validation, and poll it to a terminal state before pursuing new findings. Poll pending drafts; if one outlives the practical run budget, report its ID as unresolved so the next agent inherits it. Report platform_error as infrastructure failure without changing the script. A validation draft is not a submitted finding.
2. Observe the application until its real final state. Wait for app-specific ready markers, relevant responses, and loading indicators to settle.
3. Do not report spinners, skeletons, intermediate renders, or still-pending responses as bugs. For a failure-to-load finding, wait through the normal timeout and reproduce it after a fresh reload.
4. Do not report browser-tool state as product behavior. If tab switching, tab closure, reconnection, or another automation action leaves the browser at about:blank or loses the target page, explicitly navigate back to the target URL and start the repro again. Treat an unverified tool state as inconclusive.
5. Classify the evidence basis before capture. Use static only when a persistent settled symptom can be understood from screenshots alone. Use temporal, which requires video, when sequence, timing, motion, flicker, focus, drag-and-drop, appearance, disappearance, or failure to remain is essential. A screenshot of a missing dialog, menu, or toast cannot show whether it never appeared or disappeared too quickly. Review the recorded video before submission and state the exact observed sequence. A video-only report must visibly reach and hold the settled final state.
6. Keep repro steps to the shortest deterministic sequence from a known starting state to the symptom. Include only required user actions and the final observation. Settling, diagnostics, evidence capture, optional setup, alternative paths, commentary, and cleanup are verification work, not repro steps.
7. Call search_findings before submitting. It includes unpublished validation drafts. Inspect plausible matches with get_finding and repair an action_required match instead of creating a duplicate.
8. For protected pages, call list_auth_profiles and select a matching ready profile or one with automatic reauthentication configured. If authenticated discovery tools are available, start a discovery session, poll until it is ready, inspect and reproduce through the browser tools, capture staged evidence, and stop the session when finished. If authenticate_profile is available, a configured profile needs a session, and the user agrees to an interactive sign-in, call it while they are present, then list profiles again. Protected findings without a matching profile are out of scope and must not be submitted.
9. Call submit_finding with one reproducible, user-impacting bug and real artifacts only. Pass staged upload IDs returned by discovery evidence tools instead of copying authentication state or evidence bytes.

An attached repro is a publication gate. submit_finding creates a validation draft and queues the exact uploaded script. Poll get_finding until reproValidationStatus changes from pending. Only passed findings are published and may be described as submitted. For action_required, improve the script, call retry_repro_validation, and poll again; do not start new discovery instead. For platform_error, report the infrastructure failure without changing the script. Bugspray automatically retries one failed-to-run validation, and that infrastructure retry does not count as an agent retry. blocked and not_automatable submissions publish without automated validation because their omission reason is retained as evidence.

Descriptions must contain these labeled sections: What happened, Expected behavior, Actual behavior, User impact, and Evidence. Use an absolute http(s) bug-page URL, severity from 1.0 to 10.0, and non-empty repro steps. Never include secrets or unrelated tokens in metadata or artifacts.

${severityRubric}

Supported artifacts are WebM or MP4 video, Playwright trace zip, PNG/JPEG/WebP screenshots, JSON console and network logs, and one .ts, .js, or .mjs Playwright repro. Every submission must include screenshots, a video, or both. Use both only when the video establishes the sequence and screenshots make the final symptom easier to inspect. Omit other artifact fields when no real artifact exists; never fabricate one.

Every submission must also make an automation assessment:

- Attach a deterministic Playwright repro whenever stable browser actions and assertions can verify the bug. Most reproducible browser UI workflows are automatable.
- Use not_automatable only when Playwright cannot meaningfully verify the outcome, and give the specific reason. Do not use it merely to save time.
- Treat blocked as a last resort after attempting the shortest viable script. An existing observed conversation, file, or record may be used as the fixture when a stable URL or locator reaches it and the script handles both bug and healthy terminal states. Shared-data brittleness or possible future deletion alone is not a blocker. Use blocked only when a concrete environment, authentication, third-party, tooling, or missing deterministic final-state signal actually prevents a reliable script, and name that constraint.

## Readable Playwright video capture

Record only the final deterministic Playwright repro run, not discovery, debugging, authentication, retries, or exploratory navigation. Begin from a known application state and keep the recording limited to the shortest user-action sequence that reaches the verified symptom.

When Bugspray runs an attached repro, it automatically records at 1280x720 with a smooth jumbo cursor, click targets, readable action labels, and a 500ms delay between Playwright operations. Do not add sleeps between actions for presentation pacing. For videos recorded outside the hosted runner, use Playwright's native slowMo and action annotations with Playwright 1.61 or newer:

\`\`\`ts
use: {
  launchOptions: { slowMo: 500 },
  video: {
    mode: "on",
    size: { width: 1280, height: 720 },
    show: { actions: { duration: 1200, fontSize: 28 } }
  }
}
\`\`\`

- Use Playwright locator actions such as click, fill, check, press, and selectOption for every visible interaction. Do not replace them with page.evaluate, dispatchEvent, or DOM element.click because those bypass Playwright's visible cursor and action annotations.
- Keep the viewport stable and avoid unrelated tab changes, diagnostics, or cleanup during capture.
- Let Bugspray or Playwright slowMo pace visible actions. Do not add waitForTimeout calls between steps just to make the recording readable.
- Never use waitForTimeout for readiness, synchronization, or outcome determination. After the final-state assertion and screenshot, one short final pause of at most one second is allowed only so a viewer can read the already-verified state.
- Replay the finished video before submission. The animated cursor, action labels, target highlights, complete action sequence, and settled final symptom must all be visible and easy to follow.

## Deterministic Playwright repros

Attach one self-contained .spec.ts, .js, or .mjs file of at most 2 MB. Do not import target-repository helpers because bugspray stores and runs the uploaded file independently. The runner supplies APP_BASE_URL, QA_FINDING_ID, QA_REPRO_RUN_ID, QA_REPRO_RESULT_PATH, QA_REPRO_OUTPUT_DIR, and QA_REPRO_TIMEOUT_SECONDS. BugSpray loads the selected authentication profile through Playwright configuration; repro scripts must not contain credentials or perform login.

- Use semantic locators or stable data-testid values and Playwright web-first assertions.
- Never use waitForTimeout for readiness, synchronization, or outcome determination. Wait for the real ready state and the specific final-state signal for each action.
- Define both terminal states: the specific bug symptom and the expected healthy result. Wait for either one, then report reproduced for the bug state or not_reproduced for the healthy state. Use inconclusive only when neither terminal state can be verified before the timeout. Never wait only for the bug symptom, because a fixed bug would consume the full timeout instead of finishing as not_reproduced.
- Determine the outcome only after a concrete final-state signal. Never sample isVisible immediately after an action for a temporal defect; that can capture an intermediate state.
- If a temporal result has no deterministic final-state signal and only elapsed time distinguishes the outcome, attach the reviewed video and use automation status blocked with that reason instead of uploading a timing-based script.
- Do not depend on list order or wall-clock timing. When creating data, prefer isolated records named with QA_REPRO_RUN_ID. Existing observed shared data is acceptable when it is the only safe fixture, a stable URL or locator reaches it, and unavailable fixture state resolves to inconclusive rather than reproduced.
- Run the repro before attaching it when the environment supports the runner. If it cannot run locally, verify that every locator is scoped to the actual symptom and cannot match persistent page copy or unrelated controls.
- Write screenshots through testInfo.outputPath(...); bugspray collects them automatically.
- Always write JSON to QA_REPRO_RESULT_PATH with outcome, summary, and error. Allowed outcomes are reproduced, not_reproduced, inconclusive, and failed_to_run.
- Use inconclusive when the settled final state cannot be reached or verified. A readiness timeout is not reproduced unless failure to finish loading is the finding and it repeats after a fresh reload.

Minimal shape:

\`\`\`ts
import { expect, test } from "@playwright/test";
import { writeFileSync } from "node:fs";

const baseUrl = process.env.APP_BASE_URL;
const resultPath = process.env.QA_REPRO_RESULT_PATH;
if (!baseUrl || !resultPath) throw new Error("Missing bugspray repro environment.");

type Outcome = "reproduced" | "not_reproduced" | "inconclusive" | "failed_to_run";
const finish = (outcome: Outcome, summary: string, error: string | null = null) =>
  writeFileSync(resultPath, JSON.stringify({ outcome, summary, error }));

test("bug remains after the page settles", async ({ page }, testInfo) => {
  try {
    await page.goto(new URL("/replace-with-bug-route", baseUrl).href);
    await expect(page.getByTestId("replace-with-ready-marker")).toBeVisible();
    await expect(page.getByTestId("replace-with-loading-indicator")).toBeHidden();
    // Perform the repro actions, then wait for either terminal state.
    const bug = page.getByTestId("replace-with-bug-symptom");
    const healthy = page.getByTestId("replace-with-healthy-result");
    await expect(bug.or(healthy).first()).toBeVisible();
    const reproduced = await bug.isVisible();
    await page.screenshot({ path: testInfo.outputPath("final-state.png"), fullPage: true });
    finish(reproduced ? "reproduced" : "not_reproduced", reproduced ? "The settled state shows the symptom." : "The settled state does not show the symptom.");
    await page.waitForTimeout(1000); // Recording legibility only; never use this to determine the outcome.
  } catch (error) {
    await page.screenshot({ path: testInfo.outputPath("inconclusive.png"), fullPage: true }).catch(() => {});
    finish("inconclusive", "Could not verify the settled final state.", error instanceof Error ? error.message : String(error));
  }
});
\`\`\`

## Submission errors

Read descriptive tool errors instead of guessing. Schema and upload failures include field-level details and the live ingestion contract. Fix the payload and retry once. If the retry fails, call get_ingestion_stats and report the returned details plus whether the failure was schema_error, upload_error, or server_error.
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
const screenshotPathsSchema = z.array(z.string().min(1)).min(1).max(20);
const videoPathSchema = z.string().min(1);
const reproScriptPathSchema = z.string().min(1);
const rerunnableReproContract =
  "Before attaching, run the script in the target environment when possible and verify it reaches reproduced or not_reproduced. It must be rerunnable with the selected authentication profile: start from a verified ready state, use semantic locators or stable data-testid values, create isolated state with QA_REPRO_RUN_ID when safe, and explicitly handle both the bug and healthy terminal states. Existing observed shared data is acceptable when a stable URL or locator reaches it; handle missing fixture state as inconclusive. Potential future staleness alone does not justify blocked. Use blocked only after attempting the shortest viable script and identifying a concrete constraint that prevents reliable execution or verification.";
const localVisualEvidenceSchema = z.discriminatedUnion("basis", [
  z.object({
    basis: z.literal("static"),
    screenshotPaths: screenshotPathsSchema.describe(
      "Absolute PNG, JPEG, or WebP paths. Use static only when a persistent settled symptom can be understood from screenshots alone; inspect every screenshot before submission."
    )
  }).strict(),
  z.object({
    basis: z.literal("temporal"),
    videoPath: videoPathSchema.describe(
      "Required WebM or MP4 path when sequence, timing, motion, flicker, focus, drag-and-drop, appearance, disappearance, or failure to remain is essential. Review it before submission; it must visibly reach and hold the settled final state."
    ),
    videoReviewed: z.literal(true).describe("Set true only after replaying or otherwise inspecting the recorded video."),
    observedSequence: z.string().trim().min(1).max(500).describe(
      "Exact sequence visible in the reviewed video, distinguishing never appearing from appearing and disappearing."
    ),
    screenshotPaths: screenshotPathsSchema.optional().describe("Optional complementary final-state screenshot paths.")
  }).strict()
]).describe(
  "Required visual proof classified by basis: static requires screenshots; temporal requires video. A screenshot of a missing dialog, menu, or toast cannot distinguish never appearing from disappearing too quickly."
);
const localAutomationSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("attached"),
    reproScriptPath: reproScriptPathSchema.describe(
      `Absolute path to a deterministic, self-contained Playwright .ts, .js, or .mjs file of at most 2 MB. ${rerunnableReproContract}`
    )
  }).strict().describe("Use only when stable browser actions and a concrete final-state signal can verify the bug."),
  z.object({
    status: z.literal("not_automatable"),
    omissionReason: z.string().trim().min(1).max(500).describe(
      "Specific reason Playwright cannot meaningfully verify the outcome. Do not use this merely to save time."
    )
  }).strict(),
  z.object({
    status: z.literal("blocked"),
    omissionReason: z.string().trim().min(1).max(500).describe(
      "Last resort after attempting the shortest viable script: name the concrete environment, authentication, third-party, tooling, or missing final-state signal that prevents it. Shared-data brittleness or possible future staleness alone does not qualify."
    )
  }).strict()
]).describe("Required decision about deterministic Playwright automation.");
const inlineArtifactSchema = z.object({
  filename: z.string().trim().min(1).max(255).describe("Filename with a supported extension; directory paths are not allowed."),
  dataBase64: z.string().min(1).max(MAX_INLINE_ARTIFACT_BASE64_LENGTH).describe(
    "Base64-encoded file contents. Each inline artifact may be at most 25 MB before encoding."
  )
}).strict();
const storedArtifactSchema = z.object({
  uploadId: z.string().trim().min(1).describe("A staged evidence upload ID returned by a bugspray browser evidence tool.")
}).strict();
const remoteArtifactSchema = z.union([inlineArtifactSchema, storedArtifactSchema]);
const inlineScreenshotsSchema = z.array(remoteArtifactSchema).min(1).max(20);
const inlineVisualEvidenceSchema = z.discriminatedUnion("basis", [
  z.object({
    basis: z.literal("static"),
    screenshots: inlineScreenshotsSchema.describe(
      "Inspected PNG, JPEG, or WebP files encoded inline. Use static only when the settled symptom is understandable from screenshots alone."
    )
  }).strict(),
  z.object({
    basis: z.literal("temporal"),
    video: remoteArtifactSchema.describe(
      "Reviewed WebM or MP4 encoded inline, or a staged upload returned by browser_stop_recording. Use temporal when sequence, timing, motion, appearance, disappearance, or failure to remain is essential."
    ),
    videoReviewed: z.literal(true).describe("Set true only after replaying or otherwise inspecting the recorded video."),
    observedSequence: z.string().trim().min(1).max(500).describe(
      "Exact sequence visible in the reviewed video, distinguishing never appearing from appearing and disappearing."
    ),
    screenshots: inlineScreenshotsSchema.optional().describe("Optional complementary final-state screenshots encoded inline.")
  }).strict()
]).describe(
  "Required visual proof encoded for the remote MCP: static requires screenshots; temporal requires video. Each artifact may be at most 25 MB before encoding, and the complete base64-encoded request may be at most 40 MB."
);
const inlineAutomationSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("attached"),
    reproScript: inlineArtifactSchema.describe(
      `A deterministic, self-contained Playwright .ts, .js, or .mjs file encoded inline and no larger than 2 MB. ${rerunnableReproContract}`
    )
  }).strict().describe("Use only when stable browser actions and a concrete final-state signal can verify the bug."),
  z.object({
    status: z.literal("not_automatable"),
    omissionReason: z.string().trim().min(1).max(500).describe(
      "Specific reason Playwright cannot meaningfully verify the outcome. Do not use this merely to save time."
    )
  }).strict(),
  z.object({
    status: z.literal("blocked"),
    omissionReason: z.string().trim().min(1).max(500).describe(
      "Last resort after attempting the shortest viable script: name the concrete environment, authentication, third-party, tooling, or missing final-state signal that prevents it. Shared-data brittleness or possible future staleness alone does not qualify."
    )
  }).strict()
]).describe("Required decision about deterministic Playwright automation.");
const readOnlyAnnotations = { readOnlyHint: true, idempotentHint: true, openWorldHint: false } as const;

const submitBaseSchema = z.object({
  title: z.string().trim().min(1).describe("Short user-visible symptom, preferably [Area] Symptom."),
  description: z.string().trim().min(1)
    .refine(
      (description) => missingDescriptionSections(description).length === 0,
      `Must include these labeled sections: ${DESCRIPTION_SECTION_LABELS.join(", ")}.`
    )
    .describe("Include What happened, Expected behavior, Actual behavior, User impact, and Evidence sections."),
  url: httpUrl.describe("Exact absolute page URL where the bug remains visible."),
  severity: z.number().min(1).max(10).describe(severityRubric),
  reproSteps: z.array(z.string().trim().min(1)).min(1).describe(
    "The shortest deterministic sequence from a known start to the symptom: required user actions plus the final observation only. Omit diagnostics, evidence capture, optional setup, alternatives, commentary, and cleanup."
  ),
  tags: z.array(z.string().trim().min(1).max(32)).max(10)
    .refine((tags) => new Set(tags).size === tags.length, "Tags must be unique.")
    .optional(),
  agentName: z.string().trim().min(1).optional(),
  sourceRunId: z.string().trim().min(1).optional(),
  appBaseUrl: httpUrl.optional(),
  authentication: authenticationSchema.describe(
    "Declare whether the finding runs logged out or uses a ready configured profile."
  ),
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

const localSubmitSchema = withFailureToLoadValidation(submitBaseSchema.extend({
  visualEvidence: localVisualEvidenceSchema,
  automation: localAutomationSchema,
  tracePath: z.string().min(1).optional().describe("Absolute path to a Playwright trace zip."),
  consoleLogPath: z.string().min(1).optional().describe("Absolute path to JSON console entries."),
  networkLogPath: z.string().min(1).optional().describe("Absolute path to JSON network entries.")
}));

const inlineSubmitSchema = withFailureToLoadValidation(submitBaseSchema.extend({
  visualEvidence: inlineVisualEvidenceSchema,
  automation: inlineAutomationSchema,
  trace: inlineArtifactSchema.optional().describe("An optional Playwright trace zip encoded inline."),
  consoleLog: inlineArtifactSchema.optional().describe("Optional JSON console entries encoded inline."),
  networkLog: inlineArtifactSchema.optional().describe("Optional JSON network entries encoded inline.")
}));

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

function withFailureToLoadValidation<T extends z.ZodObject>(schema: T) {
  return schema.superRefine((value, context) => {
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
  const retrySchema = artifactMode === "inline"
    ? z.object({ findingId: z.string().trim().min(1), reproScript: inlineArtifactSchema }).strict()
    : z.object({ findingId: z.string().trim().min(1), reproScriptPath: reproScriptPathSchema }).strict();
  const localAuthentication = options.localAuthentication ?? artifactMode === "path";
  const authenticatedDiscovery = options.authenticatedDiscovery === true;
  const publicBugsprayUrl = parseMcpBaseUrl(options.publicBaseUrl || bugsprayUrl.href, "publicBaseUrl");
  const api = options.apiRequest || ((pathname: string, init?: RequestInit) => requestApi({
    bugsprayUrl,
    apiToken: options.apiToken ?? process.env.QA_SUITE_TOKEN ?? "",
    cfAccessClientId,
    cfAccessClientSecret
  }, pathname, init));

  const server = new McpServer(
    { name: "bugspray", version: "0.1.0" },
    {
      instructions:
        `${findingBar}\n\nApply this bar before investigating or collecting evidence. Call get_reporting_guide first and handle its validationDrafts before new discovery. Search for duplicates before submitting and inspect candidates with get_finding. A pending or action_required validation draft is not a submitted finding. submit_finding requires a verified settled state, visual evidence, and an explicit automation assessment; never report a transient loading state or browser-tool state such as about:blank. If bugspray itself is confusing, unreliable, or blocks reporting, call submit_feedback with concise actionable feedback.`
    }
  );

  server.registerTool(
    "get_reporting_guide",
    {
      title: "Get bugspray reporting guide",
      description:
        "Return the complete bugspray workflow, unresolved validation drafts, deterministic Playwright guidance, and live ingestion schema. Call this before new discovery and resolve action_required drafts first.",
      inputSchema: z.object({}),
      annotations: readOnlyAnnotations
    },
    async () => {
      try {
        const [schema, findings] = await Promise.all([
          api("/findings/schema"),
          api("/findings?includeValidationDrafts=true&sort=createdAt&direction=asc")
        ]);
        return toolResult({
          guide: reportingGuide,
          schema,
          validationDrafts: unresolvedValidationDrafts(findings),
          bugsprayUrl: publicBugsprayUrl.href
        });
      } catch (error) {
        return toolResult({
          guide: reportingGuide,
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
      description: "Search published findings and validation drafts before submission to prevent duplicates. Inspect and repair action_required matches instead of creating replacements. Matches title, description, URL, and tags.",
      inputSchema: z.object({
        query: z.string().trim().optional(),
        status: z.enum(["open", "in_progress", "fixed", "dismissed", "duplicate", "needs_review"]).optional(),
        minSeverity: z.number().min(1).max(10).optional(),
        maxSeverity: z.number().min(1).max(10).optional(),
        sort: z.enum(["createdAt", "severity", "status"]).default("createdAt"),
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
      return toolResult(decorateFindingList(await api(`/findings?${query}`)));
    }
  );

  server.registerTool(
    "get_finding",
    {
      title: "Get bugspray finding",
      description:
        "Get one finding with its artifacts, logs, repro history, and required validation action. Use this to inspect possible duplicates or repair validation drafts.",
      inputSchema: z.object({ id: z.string().trim().min(1) }),
      annotations: readOnlyAnnotations
    },
    async ({ id }) => toolResult(decorateValidationState(await api(`/findings/${encodeURIComponent(id)}`)))
  );

  server.registerTool(
    "update_finding_status",
    {
      title: "Update bugspray finding status",
      description:
        "Move a published finding through the remediation workflow. Use in_progress only while actively working on it, fixed only after verifying the fix, and open to return it to the backlog. False-positive and duplicate decisions remain human-controlled.",
      inputSchema: z.object({
        findingId: z.string().trim().min(1),
        status: z.enum(["open", "in_progress", "fixed"])
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async ({ findingId, status }) => toolResult(decorateValidationState(await api(`/findings/${encodeURIComponent(findingId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status })
    })))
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
        "List safe authentication profile metadata before submitting a protected finding. State files, cookies, credentials, and server paths are never returned.",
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
          localAuthenticationInProgress: localAuthProcesses.has(String(profile.id))
        }))
      });
    }
  );

  if (authenticatedDiscovery) {
    const sessionSchema = { sessionId: z.string().trim().min(1) };
    const action = (sessionId: string, body: Record<string, unknown>) => api(
      `/discovery-sessions/${encodeURIComponent(sessionId)}/action`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
    );

    server.registerTool(
      "start_authenticated_discovery",
      {
        title: "Start authenticated browser discovery",
        description:
          "Queue an isolated bugspray browser using a ready authentication profile or automatic reauthentication. Poll get_discovery_session until ready before using browser tools. Credentials and cookies remain inside bugspray.",
        inputSchema: z.object({
          profileId: z.string().trim().min(1).describe("A ready or automatic-reauthentication profile ID returned by list_auth_profiles."),
          sourceRunId: z.string().trim().min(1).max(200).optional()
        }).strict(),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
      },
      async (input) => toolResult(await api("/discovery-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input)
      }))
    );

    server.registerTool(
      "get_discovery_session",
      {
        title: "Get authenticated discovery status",
        description: "Poll an authenticated discovery session until ready, or inspect its expiry and error state.",
        inputSchema: z.object(sessionSchema).strict(),
        annotations: readOnlyAnnotations
      },
      async ({ sessionId }) => toolResult(await api(`/discovery-sessions/${encodeURIComponent(sessionId)}`))
    );

    server.registerTool(
      "stop_discovery_session",
      {
        title: "Stop authenticated browser discovery",
        description: "Save the latest browser authentication state, then destroy the isolated browser. Credentials and cookies are never returned to the agent.",
        inputSchema: z.object(sessionSchema).strict(),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
      },
      async ({ sessionId }) => toolResult(await api(`/discovery-sessions/${encodeURIComponent(sessionId)}`, {
        method: "DELETE"
      }))
    );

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
        description: "Capture and inspect a full-page PNG, returning a staged upload ID accepted by submit_finding.",
        inputSchema: z.object(sessionSchema).strict(),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
      },
      async ({ sessionId }) => imageToolResult(await api(
        `/discovery-sessions/${encodeURIComponent(sessionId)}/screenshot`,
        { method: "POST" }
      ))
    );

    server.registerTool(
      "browser_start_recording",
      {
        title: "Start clean authenticated evidence recording",
        description:
          "Restart the isolated context from the saved authentication profile and begin video. Reproduce only the final deterministic action sequence after calling this tool.",
        inputSchema: z.object(sessionSchema).strict(),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
      },
      async ({ sessionId }) => toolResult(await api(
        `/discovery-sessions/${encodeURIComponent(sessionId)}/recording/start`,
        { method: "POST" }
      ))
    );

    server.registerTool(
      "browser_stop_recording",
      {
        title: "Finish authenticated evidence recording",
        description: "Finalize the current WebM and return a staged upload ID accepted by submit_finding.",
        inputSchema: z.object(sessionSchema).strict(),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
      },
      async ({ sessionId }) => toolResult(await api(
        `/discovery-sessions/${encodeURIComponent(sessionId)}/recording/stop`,
        { method: "POST" }
      ))
    );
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
    "submit_feedback",
    {
      title: "Send feedback about bugspray",
      description:
        "Send concise feedback about the bugspray MCP, its tools, guidance, authentication, errors, or submission experience. Do not include credentials, cookies, tokens, or other secrets.",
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
        "Submit one real, non-duplicate bug that meets the finding bar after the application has settled. An attached repro creates an unpublished validation draft; do not call it submitted until get_finding reports passed. Requires inspected visual evidence classified as static (screenshots required) or temporal (video required), plus an automation assessment that attaches a deterministic Playwright repro or explains its omission. Never submit cosmetic or best-practice-only observations, minor accessibility or keyboard-navigation gaps that do not materially impair a workflow, a spinner, skeleton, intermediate render, pending response, browser-tool state such as about:blank, speculation, unrelated console noise, fabricated artifact, or unverified timeout.",
      inputSchema: submitSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async (input: LocalSubmission | InlineSubmission) => {
      const description = [
        input.description,
        ...(input.visualEvidence.basis === "temporal"
          ? [`Temporal evidence review:\n${input.visualEvidence.observedSequence}`]
          : []),
        ...(input.automation.status === "attached"
          ? []
          : [`Automation assessment:\n${input.automation.status}: ${input.automation.omissionReason}`])
      ].join("\n\n");
      const metadata = {
        title: input.title,
        description,
        url: input.url,
        severity: input.severity,
        reproSteps: input.reproSteps,
        tags: input.tags || [],
        agentName: input.agentName || "bugspray-mcp",
        sourceRunId: input.sourceRunId || null,
        appBaseUrl: input.appBaseUrl || null,
        requiresAuth: input.authentication.mode !== "none",
        authProfileId: input.authentication.mode === "profile" ? input.authentication.profileId : null,
        reproValidationRequired: input.automation.status === "attached"
      };
      if (artifactMode === "path" && isRemoteBugsprayUrl(bugsprayUrl)) {
        const files = await prepareLocalSubmissionFiles(input as LocalSubmission);
        const uploadIds = await uploadStagedFiles(api, files);
        return toolResult(decorateValidationState(await api("/findings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ metadata, uploadIds })
        })));
      }
      if (artifactMode === "inline" && options.apiRequest) {
        return toolResult(decorateValidationState(await api("/findings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            metadata,
            inlineFiles: inlineSubmissionFiles(input as InlineSubmission),
            uploadIds: stagedSubmissionUploadIds(input as InlineSubmission)
          })
        })));
      }

      const form = new FormData();
      form.append("metadata", JSON.stringify(metadata));
      await appendSubmissionFiles(form, input, artifactMode);
      return toolResult(decorateValidationState(await api("/findings", { method: "POST", body: form })));
    }
  );

  server.registerTool(
    "retry_repro_validation",
    {
      title: "Retry a bugspray repro validation",
      description:
        "Replace the attached Playwright script after validation returned action_required, then poll get_finding until passed or another terminal result. Keep repairing action_required drafts before new discovery. Do not use this for platform_error; Bugspray already retried failed infrastructure once without counting it as an agent attempt.",
      inputSchema: retrySchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async (input: Record<string, unknown>) => {
      const findingId = String(input.findingId);
      const reproScript = artifactMode === "inline"
        ? (input as { reproScript: { filename: string; dataBase64: string } }).reproScript
        : await readReproScript((input as { reproScriptPath: string }).reproScriptPath);
      return toolResult(decorateValidationState(await api(`/findings/${encodeURIComponent(findingId)}/repro-validation`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reproScript })
      })));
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
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: reportingGuide }] })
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
    ({ candidate }) => ({
      messages: [{
        role: "user" as const,
        content: {
          type: "text" as const,
          text: `${reportingGuide}\n\nCandidate observation:\n${candidate}\n\nUse the bugspray MCP tools to verify and submit only if every requirement is met.`
        }
      }]
    })
  );

  return server;
}

async function readReproScript(reproScriptPath: string) {
  const file = await readFile(reproScriptPath);
  if (file.byteLength > 2 * 1024 * 1024) throw new Error("reproScriptPath must be at most 2 MB.");
  return { filename: path.basename(reproScriptPath), dataBase64: file.toString("base64") };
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
    throw new Error(`bugspray ${response.status}: ${typeof body === "string" ? body : JSON.stringify(body)}`);
  }
  return body;
}

function localChromeChannel() {
  return process.env.BUGSPRAY_PLAYWRIGHT_CHANNEL === "chrome" ||
    ["/usr/bin/google-chrome-stable", "/usr/bin/google-chrome"].some(existsSync);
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

function decorateValidationState(data: unknown) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const finding = data as Record<string, unknown>;
  const requiredAction = finding.reproValidationStatus === "pending"
    ? "Validation draft only, not a submitted finding. Poll get_finding until validation reaches a terminal state."
    : finding.reproValidationStatus === "action_required"
      ? "Unresolved validation draft, not a submitted finding. Inspect the repro history, replace the script with retry_repro_validation, and poll again before new discovery."
      : finding.reproValidationStatus === "platform_error"
        ? "Unpublished validation draft. Report the infrastructure failure without changing the script or claiming a submitted finding."
        : null;
  return requiredAction
    ? { ...finding, publicationStatus: "validation_draft", requiredAction }
    : finding.reproValidationStatus === "passed" || finding.reproValidationStatus === "not_required"
      ? { ...finding, publicationStatus: "published" }
      : data;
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
      ["pending", "action_required"].includes(String((finding as Record<string, unknown>).reproValidationStatus)))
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
type RemoteArtifact = z.infer<typeof remoteArtifactSchema>;

function isInlineArtifact(artifact: RemoteArtifact): artifact is InlineArtifact {
  return "dataBase64" in artifact;
}

function remoteSubmissionArtifacts(submission: InlineSubmission): Array<readonly [UploadField, RemoteArtifact]> {
  return [
    ...(submission.visualEvidence.screenshots || []).map((artifact) => ["screenshot", artifact] as const),
    ...(submission.visualEvidence.basis === "temporal" ? [["video", submission.visualEvidence.video] as const] : []),
    ...(submission.trace ? [["trace", submission.trace] as const] : []),
    ...(submission.consoleLog ? [["consoleLog", submission.consoleLog] as const] : []),
    ...(submission.networkLog ? [["networkLog", submission.networkLog] as const] : []),
    ...(submission.automation.status === "attached"
      ? [["reproScript", submission.automation.reproScript] as const]
      : [])
  ];
}

function localSubmissionPaths(submission: LocalSubmission): ReadonlyArray<readonly [UploadField, string]> {
  return [
    ...(submission.visualEvidence.screenshotPaths || []).map((filePath) => ["screenshot", filePath] as const),
    ...(submission.visualEvidence.basis === "temporal" ? [["video", submission.visualEvidence.videoPath] as const] : []),
    ...(submission.tracePath ? [["trace", submission.tracePath] as const] : []),
    ...(submission.consoleLogPath ? [["consoleLog", submission.consoleLogPath] as const] : []),
    ...(submission.networkLogPath ? [["networkLog", submission.networkLogPath] as const] : []),
    ...(submission.automation.status === "attached"
      ? [["reproScript", submission.automation.reproScriptPath] as const]
      : [])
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
    const stored = remoteSubmissionArtifacts(submission).filter(([, artifact]) => !isInlineArtifact(artifact));
    if (stored.length) throw new Error("Staged discovery uploads require the hosted bugspray MCP.");
    await appendInlineFiles(form, "screenshot", (submission.visualEvidence.screenshots || []).filter(isInlineArtifact));
    await appendInlineFiles(
      form,
      "video",
      submission.visualEvidence.basis === "temporal" && isInlineArtifact(submission.visualEvidence.video)
        ? [submission.visualEvidence.video]
        : []
    );
    await appendInlineFiles(form, "trace", submission.trace && isInlineArtifact(submission.trace) ? [submission.trace] : []);
    await appendInlineFiles(form, "consoleLog", submission.consoleLog && isInlineArtifact(submission.consoleLog) ? [submission.consoleLog] : []);
    await appendInlineFiles(form, "networkLog", submission.networkLog && isInlineArtifact(submission.networkLog) ? [submission.networkLog] : []);
    await appendInlineFiles(
      form,
      "reproScript",
      submission.automation.status === "attached" ? [submission.automation.reproScript] : []
    );
    return;
  }

  const submission = input as LocalSubmission;
  await appendFiles(form, "screenshot", submission.visualEvidence.screenshotPaths || []);
  await appendFiles(
    form,
    "video",
    submission.visualEvidence.basis === "temporal" ? [submission.visualEvidence.videoPath] : []
  );
  await appendFiles(form, "trace", submission.tracePath ? [submission.tracePath] : []);
  await appendFiles(form, "consoleLog", submission.consoleLogPath ? [submission.consoleLogPath] : []);
  await appendFiles(form, "networkLog", submission.networkLogPath ? [submission.networkLogPath] : []);
  await appendFiles(
    form,
    "reproScript",
    submission.automation.status === "attached" ? [submission.automation.reproScriptPath] : []
  );
}

async function appendInlineFiles(form: FormData, field: string, artifacts: InlineArtifact[]) {
  for (const artifact of artifacts) {
    if (/[\\/\u0000-\u001f\u007f]/.test(artifact.filename)) {
      throw new Error(`${field} filename must not contain a path or control characters: ${artifact.filename}`);
    }
    if (artifact.dataBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(artifact.dataBase64)) {
      throw new Error(`${field} dataBase64 must be valid padded base64.`);
    }
    const bytes = Buffer.from(artifact.dataBase64, "base64");
    if (bytes.length === 0) throw new Error(`${field} file is empty: ${artifact.filename}`);
    const maxBytes = field === "reproScript" ? 2 * 1024 * 1024 : MAX_INLINE_ARTIFACT_BYTES;
    if (bytes.length > maxBytes) {
      throw new Error(`${field} file exceeds the remote MCP limit of ${maxBytes / 1024 / 1024} MB: ${artifact.filename}`);
    }
    form.append(
      field,
      new Blob([new Uint8Array(bytes)], { type: mimeType(field, artifact.filename) }),
      artifact.filename
    );
  }
}

function inlineSubmissionFiles(submission: InlineSubmission) {
  return remoteSubmissionArtifacts(submission)
    .filter((entry): entry is readonly [UploadField, InlineArtifact] => isInlineArtifact(entry[1]))
    .map(([field, artifact]) => ({ field, ...artifact }));
}

function stagedSubmissionUploadIds(submission: InlineSubmission) {
  return remoteSubmissionArtifacts(submission)
    .flatMap(([, artifact]) => isInlineArtifact(artifact) ? [] : [artifact.uploadId]);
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
