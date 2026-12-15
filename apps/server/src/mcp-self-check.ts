import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { FINDING_SEVERITY_BUCKETS } from "../../shared/severity.js";
import { createBugsprayMcpServer } from "./mcp.js";
import { expectedRemoteMcpToolNames } from "./mcp-tools.fixture.js";
import { MAX_DISCOVERY_UPLOAD_BYTES, MAX_DISCOVERY_ACTION_BYTES } from "../../shared/discovery-controls.js";

const rootDir = path.resolve(import.meta.dirname, "../../..");
const tempDir = await mkdtemp(path.join(tmpdir(), "bugspray-mcp-"));

function assertSeverityRubric(text: string) {
  for (const { level, rangeLabel } of FINDING_SEVERITY_BUCKETS) {
    assert.ok(text.includes(`${level} (${rangeLabel})`));
  }
}

function submittedFindingMetadata(body: string) {
  const metadataPart = body.indexOf('name="metadata"');
  const jsonStart = body.indexOf("{", metadataPart);
  const jsonEnd = body.indexOf("\r\n--", jsonStart);
  assert.ok(metadataPart >= 0 && jsonStart >= 0 && jsonEnd > jsonStart, "Submitted multipart body must contain metadata JSON.");
  return JSON.parse(body.slice(jsonStart, jsonEnd)) as Record<string, unknown>;
}
const reproScriptPath = path.join(tempDir, "repro.spec.ts");
const validReproScript = `import { expect, test } from "@playwright/test";
import { writeFileSync } from "node:fs";
const resultPath = process.env.QA_REPRO_RESULT_PATH!;
test("checks both outcomes", async ({ page }) => {
  const bug = page.getByText("Bug");
  const healthy = page.getByText("Healthy");
  await test.step("Repro 1", async () => {
    await page.setContent("<main>Bug</main>");
  });
  await test.step("Repro 2", async () => {
    const terminal = bug.or(healthy).first();
    await expect(terminal).toBeVisible();
    await terminal.scrollIntoViewIfNeeded();
    await expect(terminal).toBeInViewport({ ratio: 1 });
  });
  await test.step("Repro 3", async () => {
    const bugVisible = true;
    const healthyVisible = false;
    if (bugVisible) {
      writeFileSync(resultPath, JSON.stringify({ outcome: "reproduced" }));
    } else if (healthyVisible) {
      writeFileSync(resultPath, JSON.stringify({ outcome: "not_reproduced" }));
    }
  });
});`;
await writeFile(reproScriptPath, validReproScript);
const riskyReproScriptPath = path.join(tempDir, "risky.spec.ts");
await writeFile(riskyReproScriptPath, validReproScript.replace(
  "const bugVisible = true;",
  `const value = page.getByRole("row").first().getByText("$420");\n  const bugVisible = await value.isVisible();`
));
const invalidReproScriptPath = path.join(tempDir, "invalid.spec.ts");
await writeFile(invalidReproScriptPath, `import helper from "./target-helper";
test("invalid", async ({ page }) => {
  await page.waitForTimeout(2_000);
  return helper;
});`);

const submittedBodies: string[] = [];
const retriedBodies: string[] = [];
const platformRetriedBodies: string[] = [];
const replacementBodies: string[] = [];
const fixVerificationBodies: string[] = [];
const submittedFeedbackBodies: string[] = [];
const updatedFindingBodies: string[] = [];
const withdrawnFindingIds: string[] = [];
const activityBodies: string[] = [];
const searchedStatuses: Array<string | null> = [];
const searchedSorts: Array<string | null> = [];
const findingViews: Array<string | null> = [];
let waitedFindingReads = 0;
let reportMissingFeatures = false;
let failReportingGuideRequests = false;
let findingReproRuns: Array<Record<string, unknown>> = [
  { id: "repro_1", outcome: "inconclusive", summary: "The expected locator was missing.", artifacts: [] },
  {
    id: "repro_proof",
    outcome: "reproduced",
    artifacts: [
      {
        id: "artifact_runner_video",
        kind: "video",
        filename: "repro-video.webm",
        mimeType: "video/webm",
        sizeBytes: 2048,
        url: "/api/artifacts/artifact_runner_video"
      },
      {
        id: "artifact_download_video",
        kind: "download_video",
        filename: "repro-video.mp4",
        mimeType: "video/mp4",
        sizeBytes: 1024,
        url: "/api/artifacts/artifact_download_video"
      }
    ]
  }
];
const apiServer = createServer((request, response) => {
  const url = new URL(request.url || "/", "http://127.0.0.1");
  response.setHeader("Content-Type", "application/json");
  if (
    request.headers.authorization !== "Bearer test-token" ||
    request.headers["cf-access-client-id"] !== "test-client-id" ||
    request.headers["cf-access-client-secret"] !== "test-client-secret"
  ) {
    response.writeHead(401).end(JSON.stringify({ error: "bad token" }));
    return;
  }
  if (
    failReportingGuideRequests &&
    request.method === "GET" &&
    ["/api/settings", "/api/findings/schema", "/api/findings"].includes(url.pathname)
  ) {
    response.writeHead(503).end(JSON.stringify({ error: "reporting guide unavailable" }));
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/findings/schema") {
    response.end(JSON.stringify({ endpoint: "POST /api/findings" }));
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/settings") {
    response.end(JSON.stringify({ reportMissingFeatures }));
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/findings") {
    searchedStatuses.push(url.searchParams.get("status"));
    searchedSorts.push(url.searchParams.get("sort"));
    response.end(JSON.stringify({ findings: [
      { id: "finding_1", title: "Existing modal bug", reproValidationStatus: "action_required" },
      { id: "finding_platform", title: "Broken stored replay", reproValidationStatus: "platform_error" },
      { id: "finding_published", title: "Published bug", reproValidationStatus: "passed" }
    ] }));
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/findings/finding_1") {
    findingViews.push(url.searchParams.get("view"));
    response.end(JSON.stringify({
      id: "finding_1",
      publicNumber: 247,
      title: "Existing modal bug",
      status: "open",
      reproSteps: ["Open Settings", "Click Save", "Observe the empty modal"],
      reproValidationStatus: "action_required",
      artifacts: [],
      reproRuns: findingReproRuns,
      latestReproRun: {
        id: "repro_1",
        runnerStatus: "queued",
        outcome: null,
        summary: null,
        error: "x".repeat(1_000),
        queuedAt: "2026-07-22T00:00:00.000Z",
        startedAt: null,
        finishedAt: null,
        queuePosition: 3,
        activeWorkers: 4,
        workerCapacity: 4,
        platformRetry: 1,
        retryAt: "2026-07-22T00:02:00.000Z"
      }
    }));
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/findings/finding_wait") {
    waitedFindingReads += 1;
    const pending = waitedFindingReads === 1;
    response.end(JSON.stringify({
      id: "finding_wait",
      status: pending ? "needs_review" : "open",
      reproValidationStatus: pending ? "pending" : "passed",
      latestReproRun: {
        id: "repro_wait",
        runnerStatus: pending ? "running" : "finished",
        outcome: pending ? null : "reproduced"
      }
    }));
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/findings/finding_published") {
    response.end(JSON.stringify({
      id: "finding_published",
      title: "Published bug",
      status: "open",
      reproValidationStatus: "passed",
      reproSteps: ["Open Settings", "Click Save", "Observe the empty modal"],
      artifacts: [],
      reproRuns: []
    }));
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/findings/finding_withdrawn") {
    response.end(JSON.stringify({
      id: "finding_withdrawn",
      publicNumber: 248,
      status: "needs_review",
      reproValidationStatus: "action_required",
      archivedAt: "2026-08-04T18:01:50.784Z"
    }));
    return;
  }
  if (request.method === "DELETE" && url.pathname === "/api/findings/finding_1/validation-draft") {
    withdrawnFindingIds.push("finding_1");
    response.end(JSON.stringify({ id: "finding_1", withdrawn: true }));
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/findings/replacement_action") {
    response.end(JSON.stringify({
      id: "replacement_action",
      title: "Published bug with a rejected candidate",
      reproValidationStatus: "passed",
      reproReplacementStatus: "rejected"
    }));
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/ingestion-stats") {
    response.end(JSON.stringify({ total: 1, successes: 1, errors: 0 }));
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/auth-profiles") {
    response.end(JSON.stringify({
      authProfiles: [{
        id: "auth_member",
        name: "Dev member",
        verifyUrl: "https://app.example.com/settings",
        status: "ready",
        automaticReauthConfigured: true,
        automaticReauthBlockedUntil: null,
        statePath: "/secret/auth.json"
      }]
    }));
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/mcp-activity") {
    let submittedBody = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { submittedBody += chunk; });
    request.on("end", () => {
      activityBodies.push(submittedBody);
      response.writeHead(201).end(JSON.stringify({ id: `mcp_${activityBodies.length}`, received: true }));
    });
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/agent-feedback") {
    let submittedBody = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { submittedBody += chunk; });
    request.on("end", () => {
      submittedFeedbackBodies.push(submittedBody);
      response.writeHead(201).end(JSON.stringify({ id: "feedback_1", received: true }));
    });
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/agent-feedback/feedback_1") {
    response.writeHead(200).end(JSON.stringify({
      id: "feedback_1",
      feedback: "The schema error did not identify the rejected field.",
      status: "addressed",
      resolution: "Improved schema diagnostics.",
      pullRequestUrl: "https://github.com/SynclyUS/bugspray/pull/118"
    }));
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/findings") {
    let submittedBody = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { submittedBody += chunk; });
    request.on("end", () => {
      submittedBodies.push(submittedBody);
      if (submittedBody.includes("MCP API rejection")) {
        response.writeHead(400).end(JSON.stringify({
          error: "metadata does not match the finding schema.",
          details: ["metadata.title is reserved for the API error self-check."]
        }));
        return;
      }
      response.writeHead(201).end(JSON.stringify({
        id: "finding_2",
        status: "needs_review",
        reproValidationStatus: submittedBody.includes('"reproValidationRequired":true') ? "pending" : "not_required"
      }));
    });
    return;
  }
  if (request.method === "PATCH" && url.pathname === "/api/findings/finding_1") {
    let submittedBody = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { submittedBody += chunk; });
    request.on("end", () => {
      updatedFindingBodies.push(submittedBody);
      response.end(JSON.stringify({ id: "finding_1", ...JSON.parse(submittedBody) }));
    });
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/findings/finding_1/repro-validation") {
    let submittedBody = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { submittedBody += chunk; });
    request.on("end", () => {
      retriedBodies.push(submittedBody);
      response.writeHead(202).end(JSON.stringify({
        id: "finding_1",
        reproValidationStatus: "pending",
        reproRunId: "repro_2",
        validationAttempt: 2
      }));
    });
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/findings/finding_platform/repro-validation") {
    let submittedBody = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { submittedBody += chunk; });
    request.on("end", () => {
      platformRetriedBodies.push(submittedBody);
      response.writeHead(202).end(JSON.stringify({
        id: "finding_platform",
        reproValidationStatus: "pending",
        reproRunId: "repro_platform_retry",
        validationAttempt: 1
      }));
    });
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/findings/finding_published/repro-script") {
    let submittedBody = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { submittedBody += chunk; });
    request.on("end", () => {
      replacementBodies.push(submittedBody);
      response.writeHead(202).end(JSON.stringify({
        id: "finding_published",
        reproRunId: "repro_replacement",
        reproReplacementStatus: "pending",
        validationAttempt: 1,
        expectedOutcome: "reproduced",
        candidateReproScriptArtifactId: "artifact_candidate",
        activeReproScriptArtifactId: "artifact_active"
      }));
    });
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/findings/finding_1/repro") {
    response.writeHead(202).end(JSON.stringify({ reproRunId: "repro_canonical", status: "queued" }));
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/slack-retests") {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      assert.deepEqual(JSON.parse(body), { findingId: "finding_1",
        slackMessage: { team_id: "TACME", channel_id: "CISSUES", message_ts: "123.456" } });
      response.writeHead(202).end(JSON.stringify({ reproRunId: "repro_slack", status: "queued", completionDelivery: "original_slack_thread" }));
    });
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/findings/finding_1/fix-verifications") {
    let submittedBody = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { submittedBody += chunk; });
    request.on("end", () => {
      fixVerificationBodies.push(submittedBody);
      const submission = JSON.parse(submittedBody) as { targetUrl?: string };
      response.writeHead(202).end(JSON.stringify(submission.targetUrl
        ? { reproRunId: "repro_fix", status: "queued" }
        : { reproRunId: "repro_link", status: "not_run" }));
    });
    return;
  }
  response.writeHead(404).end(JSON.stringify({ error: "not found" }));
});

await new Promise<void>((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
const address = apiServer.address();
assert.ok(address && typeof address === "object");

const transport = new StdioClientTransport({
  command: "pnpm",
  args: ["exec", "tsx", "apps/server/src/mcp.ts"],
  cwd: rootDir,
  env: {
    ...getDefaultEnvironment(),
    BUGSPRAY_URL: `http://127.0.0.1:${address.port}`,
    CF_ACCESS_CLIENT_ID: "test-client-id",
    CF_ACCESS_CLIENT_SECRET: "test-client-secret",
    QA_SUITE_TOKEN: "test-token"
  },
  stderr: "pipe"
});
const client = new Client({ name: "bugspray-mcp-self-check", version: "1.0.0" });

try {
  await client.connect(transport);
  const instructions = client.getInstructions() || "";
  assert.equal(instructions, "Call get_reporting_guide before using Bugspray.");
  assert.ok(Buffer.byteLength(instructions, "utf8") < 64, "MCP instructions must stay tiny because clients repeat them per tool.");

  const tools = await client.listTools();
  assert.deepEqual(
    tools.tools.map((tool) => tool.name).sort(),
    [...expectedRemoteMcpToolNames, "authenticate_profile"].sort()
  );
  const submitTool = tools.tools.find((tool) => tool.name === "submit_finding");
  const reportingGuideTool = tools.tools.find((tool) => tool.name === "get_reporting_guide");
  const assignTool = tools.tools.find((tool) => tool.name === "assign_finding");
  const severityTool = tools.tools.find((tool) => tool.name === "update_finding_severity");
  const updateTool = tools.tools.find((tool) => tool.name === "update_finding_status");
  assert.match(JSON.stringify(assignTool?.inputSchema), /assigneeEmail/);
  assert.match(JSON.stringify(assignTool?.inputSchema), /null/);
  assert.match(JSON.stringify(severityTool?.inputSchema), /severity/);
  assert.match(severityTool?.description || "", /Critical to Urgent/);
  assert.match(severityTool?.description || "", /GitHub replaces one Bugspray-managed priority label/);
  assert.match(reportingGuideTool?.description || "", /call this before new discovery/i);
  assert.match(JSON.stringify(updateTool?.inputSchema), /fixed/);
  assert.match(JSON.stringify(updateTool?.inputSchema), /dismissed/);
  assert.match(JSON.stringify(updateTool?.inputSchema), /duplicate/);
  assert.match(JSON.stringify(updateTool?.inputSchema), /falsePositiveFeedback/);
  assert.match(JSON.stringify(updateTool?.inputSchema), /null/);
  assert.match(updateTool?.description || "", /reverse a false-positive decision/i);
  assert.match(updateTool?.description || "", /linked GitHub issue/i);
  assert.doesNotMatch(JSON.stringify(updateTool?.inputSchema), /addressed/);
  assert.match(submitTool?.description || "", /do not materially impair a workflow/i);
  assert.match(submitTool?.description || "", /Reproduction proves occurrence, not defect/i);
  assert.match(submitTool?.description || "", /Source code.*does not by itself prove product intent/i);
  assert.match(submitTool?.description || "", /accessible name.*visible product label/i);
  assert.match(submitTool?.description || "", /rendered and readable in the recorded viewport/i);
  assert.match(submitTool?.description || "", /passing locator assertion does not establish the reporting bar/i);
  assert.match(submitTool?.description || "", /every required precondition must be reachable/i);
  assert.match(submitTool?.description || "", /hidden fixture, database, DevTools, or raw internal API state/i);
  assert.match(submitTool?.description || "", /plausible user goal/i);
  assert.match(submitTool?.description || "", /name or force an internal tool or implementation detail/i);
  assert.match(submitTool?.description || "", /Deterministic does not mean synthetic/i);
  assert.match(submitTool?.description || "", /use a fixed natural value/i);
  assert.match(submitTool?.description || "", /exact runtime model name and configured reasoning effort/i);
  assert.match(submitTool?.description || "", /inspect.*runtime metadata.*immediately before submission/i);
  assert.match(submitTool?.description || "", /Unless the current user explicitly requests a Slack override/i);
  assert.match(submitTool?.description || "", /omit suppressSlackNotification/i);
  assert.ok(submitTool?.inputSchema.required?.includes("finalStateVerified"));
  assert.ok(submitTool?.inputSchema.required?.includes("analysis"));
  assert.ok(submitTool?.inputSchema.required?.includes("analysisConfidence"));
  assert.ok(submitTool?.inputSchema.required?.includes("duplicateCheck"));
  assert.ok(submitTool?.inputSchema.required?.includes("modelName"));
  assert.ok(submitTool?.inputSchema.required?.includes("reasoningEffort"));
  assert.ok(!submitTool?.inputSchema.properties?.agentName);
  assert.match(JSON.stringify(submitTool?.inputSchema.properties?.analysis), /checks performed/i);
  assert.match(JSON.stringify(submitTool?.inputSchema.properties?.analysis), /unknown/i);
  assert.match(JSON.stringify(submitTool?.inputSchema.properties?.analysisConfidence), /explanation/i);
  assert.ok(!submitTool?.inputSchema.required?.includes("visualEvidence"));
  assert.ok(submitTool?.inputSchema.required?.includes("automation"));
  assert.ok(submitTool?.inputSchema.required?.includes("authentication"));
  assert.ok(!submitTool?.inputSchema.required?.includes("screenshotPaths"));
  assert.match(JSON.stringify(submitTool?.inputSchema), /Follow the reproduction-step style assigned by get_reporting_guide/);
  assert.doesNotMatch(JSON.stringify(submitTool?.inputSchema), /visualEvidence|screenshotPaths|videoPath|not_automatable/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /attached/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /at most 2 MB/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /cosmetic or minor usability problem/);
  const severitySchemaText = JSON.stringify(submitTool?.inputSchema.properties?.severity);
  assert.match(severitySchemaText, /one-decimal score/i);
  assertSeverityRubric(severitySchemaText);
  assert.match(severitySchemaText, /lower end.*isolated.*upper end.*widespread.*reliable.*costly-to-recover/i);
  assert.match(severitySchemaText, /Do not increase severity.*implementation looks complex.*logs are noisy.*artifacts were captured/i);
  const reproStepsSchemaText = JSON.stringify(submitTool?.inputSchema.properties?.reproSteps);
  assert.match(reproStepsSchemaText, /exactly one sequential Repro N block/);
  assert.ok(reproStepsSchemaText.includes("[`typed text`](copy)"));
  assert.match(reproStepsSchemaText, /dropdown options.*ordinary backticks/i);
  assert.match(JSON.stringify(submitTool?.inputSchema), /verified ready state/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /stable data-testid values/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /selected authentication profile/);
  const modelNameSchema = submitTool?.inputSchema.properties?.modelName as { description?: string } | undefined;
  assert.match(modelNameSchema?.description || "", /exact runtime model name/i);
  assert.match(modelNameSchema?.description || "", /Do not use a task, role, client, or invented persona/i);
  const reasoningEffortSchema = submitTool?.inputSchema.properties?.reasoningEffort as { description?: string } | undefined;
  assert.match(reasoningEffortSchema?.description || "", /configured reasoning effort/i);
  const slackSuppressionSchema = submitTool?.inputSchema.properties?.suppressSlackNotification as {
    const?: boolean;
    description?: string;
  } | undefined;
  assert.equal(slackSuppressionSchema?.const, true);
  assert.match(slackSuppressionSchema?.description || "", /only when the current user explicitly requests/i);
  assert.equal(submitTool?.inputSchema.properties?.notifySlack, undefined);
  assert.match(JSON.stringify(submitTool?.inputSchema), /Readiness and precondition proof \(required\)/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /Shared-state restoration \(required when mutating existing data\)/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /QA_REPRO_RUN_ID/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /rely on a product-assigned number for identity when available/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /Add a suffix only when the product requires unique names/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /Never expose the full QA_REPRO_RUN_ID in a user-visible name/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /Never hardcode amounts, counts, dates, or timestamps/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /runtime, value-agnostic invariant/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /quoted generated values as examples, not stable selectors/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /Explicitly set every stateful filter, scope, period, and sort/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /both the bug and healthy terminal states/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /positive visible healthy signal/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /fixture_changed:/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /not_reproduced/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /failed_to_run is runner-owned/);
  const retryTool = tools.tools.find((tool) => tool.name === "retry_repro_validation");
  assert.match(retryTool?.description || "", /reuse the existing script/i);
  assert.match(retryTool?.description || "", /Keep repairing action_required drafts before new discovery/i);
  assert.ok(!retryTool?.inputSchema.required?.includes("reproScriptPath"));
  assert.match(JSON.stringify(retryTool?.inputSchema), /Readiness and precondition proof \(required\)/);
  assert.match(JSON.stringify(retryTool?.inputSchema), /Shared-state restoration \(required when mutating existing data\)/);
  assert.match(JSON.stringify(retryTool?.inputSchema), /Never hardcode amounts, counts, dates, or timestamps/);
  const runReproTool = tools.tools.find((tool) => tool.name === "run_finding_repro");
  assert.match(runReproTool?.description || "", /pull-request-verified fixed finding fixed until.*confirmed merged/i);
  const replacementTool = tools.tools.find((tool) => tool.name === "replace_repro_script");
  assert.match(replacementTool?.description || "", /current script and latest canonical result stay unchanged/i);
  assert.match(replacementTool?.description || "", /exactly two matching conclusive outcomes/i);
  assert.match(replacementTool?.description || "", /fixed regression candidate.*run_finding_repro/i);
  assert.match(JSON.stringify(replacementTool?.inputSchema), /Never hardcode amounts, counts, dates, or timestamps/);
  const preflightTool = tools.tools.find((tool) => tool.name === "validate_repro_script");
  assert.match(preflightTool?.description || "", /does not create a finding or queue a browser run/i);
  assert.match(preflightTool?.description || "", /absence-only healthy outcomes/i);
  assert.match(preflightTool?.description || "", /aggregate or opaque terminal evidence/i);
  assert.match(preflightTool?.description || "", /warnings for hard-coded counts/i);
  assert.match(preflightTool?.description || "", /synthetic user-visible inputs/i);
  assert.match(preflightTool?.description || "", /form controls used as terminal evidence/i);
  assert.ok(preflightTool?.inputSchema.required?.includes("reproSteps"));
  assert.match(JSON.stringify(preflightTool?.inputSchema), /literal await test\.step/);
  const fixVerificationTool = tools.tools.find((tool) => tool.name === "submit_fix_verification");
  assert.match(fixVerificationTool?.description || "", /structured recommendation to mark it in progress/i);
  assert.match(JSON.stringify(fixVerificationTool?.inputSchema), /pullRequestUrl/);
  assert.match(JSON.stringify(fixVerificationTool?.inputSchema), /commitSha/);
  assert.match(JSON.stringify(fixVerificationTool?.inputSchema), /targetUrl/);
  assert.match(JSON.stringify(fixVerificationTool?.inputSchema), /reproScriptPath/);
  assert.match(JSON.stringify(fixVerificationTool?.inputSchema), /Never hardcode amounts, counts, dates, or timestamps/);
  assert.ok(!fixVerificationTool?.inputSchema.required?.includes("targetUrl"));
  assert.ok(!fixVerificationTool?.inputSchema.required?.includes("reproScriptPath"));

  const resources = await client.listResources();
  assert.deepEqual(resources.resources.map((resource) => resource.uri).sort(), [
    "bugspray://ingestion-schema",
    "bugspray://reporting-guide"
  ]);
  const guide = await client.readResource({ uri: "bugspray://reporting-guide" });
  const guideText = JSON.stringify(guide.contents);
  assert.ok(guideText.includes("[`typed text`](copy)"));
  const videoCaptureSection = guideText.match(
    /## Readable Playwright video capture.*## Deterministic Playwright repros/s
  )?.[0] || "";
  assert.match(videoCaptureSection, /expect\(evidence\)\.toBeInViewport\(\{ ratio: 1 \}\)/);
  assert.match(videoCaptureSection, /DOM visibility alone does not prove.*recording/i);
  assert.match(videoCaptureSection, /holds the verified final state/i);
  assert.match(videoCaptureSection, /passed validation.*authoritative visual evidence.*finding/i);
  assert.match(videoCaptureSection, /unsuccessful-run video.*diagnostics/i);
  const deterministicReproSection = guideText.match(
    /## Deterministic Playwright repros.*Minimal shape:/s
  )?.[0] || "";
  assert.match(
    deterministicReproSection,
    /Run the repro before attaching it when the environment supports the runner\. Otherwise verify that every locator is scoped to the actual symptom and cannot match persistent page copy or unrelated controls\./
  );
  for (const expected of [
    /Finding bar/,
    /observed behavior contradicts intended behavior/,
    /Reproduction proves occurrence, not defect/,
    /If intent remains unclear or evidence conflicts, investigate further or do not submit/,
    /Do not publish findings attributable only to model quality/,
    /Require evidence of an application-owned failure/,
    /Repetition alone is insufficient/,
    /Security and privacy failures remain reportable under the existing rules/,
    /A stronger model avoiding the symptom does not establish that the application is correct/,
    /every required precondition must be reachable/,
    /raw internal GraphQL or API calls/,
    /plausible user goal/,
    /main purpose is to name or force an internal tool or implementation detail/,
    /Reproduce the issue through natural user intent before submission/,
    /Do not report behavior whose only trigger is direct URL navigation/,
    /Direct routes may set up a repro/,
    /fresh reload or refresh verification/,
    /Direct URL navigation must not appear in a Repro N block/,
    /Deterministic does not mean synthetic/,
    /use a fixed natural value and assert it exactly/,
    /Do not spend time collecting evidence for them/,
    /Accessibility remains in scope when it prevents or materially impairs completing a workflow/,
    /accessible name.*aria-label.*title.*automation locator text.*visible product label/i,
    /passing locator assertion does not establish the reporting bar/i,
    /Never use waitForTimeout/,
    /Assigned reproduction-step style: interaction-level/,
    /Repro N/,
    /Initial page\.goto navigation and readiness checks belong in setup before Repro 1/,
    /Every navigation, interaction, or observation described by a reproSteps item must execute inside its matching Repro N block/,
    /Do not attach discovery screenshots or video/,
    /Bugspray generates the authoritative visual evidence/,
    /Record only the final deterministic Playwright repro run/,
    /smooth jumbo cursor/,
    /2048x1152/,
    /native Chrome 125% zoom/,
    /1638x922 CSS-pixel viewport/,
    /500ms delay between Playwright operations/,
    /Use Playwright locator actions such as click, dragTo, fill, check, press, and selectOption/,
    /Do not add waitForTimeout calls between steps just to make the recording readable/,
    /short final pause of at most one second/,
    /browser-tool state as product behavior/,
    /about:blank/,
    /cannot submit blocked or not_automatable findings/,
    /Bugspray reserves failed_to_run for runner and platform failures/,
    /handle validation drafts returned by get_reporting_guide/,
    /Only passed findings are published and may be described as submitted/,
    /Never sample isVisible immediately after an action/,
    /Do not use zero or dynamic toHaveCount assertions anywhere in canonical repro scripts/,
    /For setup or cleanup absence checks, use locator\.waitFor.*detached/,
    /Define both terminal states/,
    /Never wait only for the bug symptom/,
    /positive visible healthy signal/,
    /separate rendered label, row, or status/,
    /select the rendered evidence locator for the winning outcome/,
    /runtime, value-agnostic invariant/,
    /no claim-level invariant can still test the original symptom/,
    /toBeInViewport\(\{ ratio: 1 \}\)/,
    /review the retained video/,
    /fixture_changed:/,
    /replace-with-healthy-result/,
    /readiness timeout/,
    /30_000/,
    /Readiness and precondition proof \(required\)/,
    /Shared-state restoration \(required when mutating existing data\)/,
    /in_progress when work starts.*submit_fix_verification.*not_reproduced sets fixed.*preserves active in_progress ownership.*remains fixed until.*confirmed merged/is,
    /links the PR as not verified without requiring a deployment/,
    /reuses the finding's canonical attached script/,
    /replace_repro_script/,
    /current script active/,
    /no deterministic final-state signal/,
    /catastrophic system-wide loss or compromise/,
    /at most 2 MB/,
    /replace-with-loading-indicator/,
    /Protected findings without a matching profile are out of scope/,
    /retry once/,
    /schema_error, upload_error, or server_error/
  ]) assert.match(guideText, expected);
  assertSeverityRubric(guideText);
  assert.doesNotMatch(guideText, /scroll the exact terminal locator/i);
  const liveSchema = await client.readResource({ uri: "bugspray://ingestion-schema" });
  assert.match(JSON.stringify(liveSchema.contents), /POST \/api\/findings/);

  const prompts = await client.listPrompts();
  assert.deepEqual(prompts.prompts.map((prompt) => prompt.name), ["report_verified_bug"]);
  const prompt = await client.getPrompt({ name: "report_verified_bug", arguments: { candidate: "Save opens an empty modal." } });
  assert.match(JSON.stringify(prompt.messages), /settled final state/);

  const search = await client.callTool({ name: "search_findings", arguments: { query: "modal", status: "fixed", sort: "updatedAt" } });
  assert.match(JSON.stringify(search.content), /finding_1/);
  assert.match(JSON.stringify(search.content), /retry_repro_validation/);
  assert.match(JSON.stringify(search.content), /withdraw_validation_draft/);
  assert.match(JSON.stringify(search.content), /exact match in fixed status is a regression candidate/i);
  assert.match(JSON.stringify(search.content), /remains fixed until.*pull request.*confirmed merged/i);
  assert.match(JSON.stringify(search.content), /exact original user-visible claim/i);
  assert.match(JSON.stringify(search.content), /after.*activates.*run_finding_repro/i);
  assert.match(JSON.stringify(search.content), /similar but different.*separate finding/i);
  assert.match(
    JSON.stringify(search.content),
    /Reading or triaging a finding does not change its status.*submit_fix_verification/is
  );
  assert.equal(searchedStatuses.at(-1), "fixed");
  assert.equal(searchedSorts.at(-1), "updatedAt");
  const finding = await client.callTool({ name: "get_finding", arguments: { id: "finding_1" } });
  assert.match(JSON.stringify(finding.content), /Existing modal bug/);
  assert.match(JSON.stringify(finding.content), /retry_repro_validation/);
  assert.match(JSON.stringify(finding.content), /withdraw_validation_draft/);
  assert.match(JSON.stringify(finding.content), /not a submitted finding/);
  assert.match(
    JSON.stringify(finding.content),
    /Reading or triaging a finding does not change its status.*submit_fix_verification/is
  );
  const withdrawnFinding = await client.callTool({
    name: "get_finding",
    arguments: { id: "finding_withdrawn", view: "status" }
  });
  const withdrawnContent = withdrawnFinding.structuredContent as Record<string, unknown>;
  assert.equal(withdrawnContent.id, "finding_withdrawn");
  assert.equal(withdrawnContent.publicNumber, 248);
  assert.equal(withdrawnContent.publicationStatus, "withdrawn");
  assert.equal(withdrawnContent.archivedAt, "2026-08-04T18:01:50.784Z");
  assert.equal(withdrawnContent.requiredAction, undefined);
  const videoDownload = await client.callTool({
    name: "get_finding_video_download",
    arguments: { findingId: "finding_1" }
  });
  const videoDownloadContent = videoDownload.structuredContent as Record<string, unknown>;
  assert.equal(videoDownloadContent.reproRunId, "repro_proof");
  assert.equal(videoDownloadContent.filename, "repro-video.mp4");
  assert.equal(videoDownloadContent.mimeType, "video/mp4");
  assert.equal(videoDownloadContent.sizeBytes, 1024);
  const downloadUrl = new URL(String(videoDownloadContent.downloadUrl));
  const expires = Number(downloadUrl.searchParams.get("expires"));
  assert.equal(videoDownloadContent.expiresAt, new Date(expires).toISOString());
  assert.equal(downloadUrl.pathname, "/mcp/artifacts/artifact_download_video");
  assert.equal(downloadUrl.searchParams.get("download"), "1");
  assert.ok(downloadUrl.searchParams.get("signature"));
  findingReproRuns = [
    {
      id: "repro_newer_raw",
      outcome: "reproduced",
      artifacts: [{
        id: "artifact_newer_raw",
        kind: "video",
        filename: "newer-proof.webm",
        mimeType: "video/webm",
        sizeBytes: 4096
      }]
    },
    {
      id: "repro_older_mp4",
      outcome: "reproduced",
      artifacts: [{
        id: "artifact_older_mp4",
        kind: "download_video",
        filename: "older-proof.mp4",
        mimeType: "video/mp4",
        sizeBytes: 1024
      }]
    }
  ];
  const rawVideoDownload = await client.callTool({
    name: "get_finding_video_download",
    arguments: { findingId: "finding_1" }
  });
  assert.equal((rawVideoDownload.structuredContent as Record<string, unknown>).reproRunId, "repro_newer_raw");
  assert.equal((rawVideoDownload.structuredContent as Record<string, unknown>).filename, "newer-proof.webm");
  findingReproRuns = [];
  const missingVideoDownload = await client.callTool({
    name: "get_finding_video_download",
    arguments: { findingId: "finding_1" }
  });
  assert.equal(missingVideoDownload.isError, true);
  assert.match(JSON.stringify(missingVideoDownload.content), /no retained reproduced runner video/i);
  const findingStatus = await client.callTool({
    name: "get_finding",
    arguments: { id: "finding_1", view: "status" }
  });
  assert.equal(findingViews.at(-1), "status");
  assert.match(JSON.stringify(findingStatus.content), /repro_1/);
  assert.match(JSON.stringify(findingStatus.content), /action_required/);
  assert.doesNotMatch(
    JSON.stringify(findingStatus.content),
    /Existing modal bug|artifacts|reproRuns|remediationGuidance|requiredAction|queuedAt|startedAt|finishedAt/
  );
  const statusContent = findingStatus.structuredContent as {
    publicNumber?: number;
    latestReproRun?: { error?: unknown; queuePosition?: unknown; platformRetry?: unknown; retryAt?: unknown };
  };
  assert.equal(statusContent.publicNumber, 247);
  assert.equal(String(statusContent.latestReproRun?.error).length, 500);
  assert.deepEqual(statusContent.latestReproRun, {
    id: "repro_1",
    runnerStatus: "queued",
    error: `${"x".repeat(497)}...`,
    retryAt: "2026-07-22T00:02:00.000Z",
    queuePosition: 3,
    platformRetry: 1
  });
  const waitedFindings = await client.callTool({
    name: "wait_for_findings",
    arguments: { findingIds: ["finding_wait", "finding_published"], timeoutSeconds: 1 }
  });
  const waitedContent = waitedFindings.structuredContent as {
    completed?: unknown;
    timedOut?: unknown;
    pendingFindingIds?: unknown;
    findings?: Array<Record<string, unknown>>;
  };
  assert.equal(waitedContent.completed, true);
  assert.equal(waitedContent.timedOut, false);
  assert.deepEqual(waitedContent.pendingFindingIds, []);
  assert.ok(waitedFindingReads >= 2);
  assert.deepEqual(waitedContent.findings?.find((candidate) => candidate.id === "finding_wait"), {
    id: "finding_wait",
    status: "open",
    reproValidationStatus: "passed",
    publicationStatus: "published",
    latestReproRun: {
      id: "repro_wait",
      runnerStatus: "finished",
      outcome: "reproduced"
    }
  });
  assert.doesNotMatch(JSON.stringify(waitedFindings.content), /remediationGuidance|requiredAction|queuedAt/);
  const invalidStatusUpdate = await client.callTool({
    name: "update_finding_status",
    arguments: { findingId: "finding_1", status: "dismissed" }
  });
  assert.equal(invalidStatusUpdate.isError, true);
  assert.equal(updatedFindingBodies.length, 0);
  const dismissedFinding = await client.callTool({
    name: "update_finding_status",
    arguments: {
      findingId: "finding_1",
      status: "dismissed",
      falsePositiveFeedback: "  The reported state is expected here.  "
    }
  });
  assert.match(JSON.stringify(dismissedFinding.content), /dismissed/);
  assert.deepEqual(JSON.parse(updatedFindingBodies[0]), {
    status: "dismissed",
    falsePositiveFeedback: "The reported state is expected here."
  });
  const reopenedFinding = await client.callTool({
    name: "update_finding_status",
    arguments: { findingId: "finding_1", status: "open", falsePositiveFeedback: null }
  });
  assert.match(JSON.stringify(reopenedFinding.content), /open/);
  assert.deepEqual(JSON.parse(updatedFindingBodies[1]), { status: "open", falsePositiveFeedback: null });
  const updatedFinding = await client.callTool({
    name: "update_finding_status",
    arguments: { findingId: "finding_1", status: "fixed" }
  });
  assert.match(JSON.stringify(updatedFinding.content), /fixed/);
  assert.deepEqual(JSON.parse(updatedFindingBodies[2]), { status: "fixed" });
  const duplicateFinding = await client.callTool({
    name: "update_finding_status",
    arguments: { findingId: "finding_1", status: "duplicate" }
  });
  assert.match(JSON.stringify(duplicateFinding.content), /duplicate/);
  assert.deepEqual(JSON.parse(updatedFindingBodies[3]), { status: "duplicate" });
  const assignedFinding = await client.callTool({
    name: "assign_finding",
    arguments: { findingId: "finding_1", assigneeEmail: "REVIEWER@example.com" }
  });
  assert.match(JSON.stringify(assignedFinding.content), /reviewer@example.com/);
  assert.deepEqual(JSON.parse(updatedFindingBodies[4]), { assigneeEmail: "reviewer@example.com" });
  await client.callTool({
    name: "assign_finding",
    arguments: { findingId: "finding_1", assigneeEmail: null }
  });
  assert.deepEqual(JSON.parse(updatedFindingBodies[5]), { assigneeEmail: null });
  const reprioritizedFinding = await client.callTool({
    name: "update_finding_severity",
    arguments: { findingId: "finding_1", severity: 9 }
  });
  assert.match(JSON.stringify(reprioritizedFinding.content), /severity/);
  assert.deepEqual(JSON.parse(updatedFindingBodies[6]), { severity: 9 });
  const canonicalRepro = await client.callTool({
    name: "run_finding_repro",
    arguments: { findingId: "finding_1" }
  });
  assert.match(JSON.stringify(canonicalRepro.content), /repro_canonical/);
  const slackRepro = await client.callTool({
    name: "retest_slack_finding",
    arguments: { findingId: "finding_1", slackMessage: { team_id: "TACME", channel_id: "CISSUES", message_ts: "123.456" } }
  });
  assert.equal(slackRepro.isError, undefined, "Slack retests must be registered, with durable completion delivery");
  assert.match(JSON.stringify(slackRepro.content), /repro_slack/);
  const missingSlackOrigin = await client.callTool({ name: "retest_slack_finding", arguments: { findingId: "finding_1" } });
  assert.equal(missingSlackOrigin.isError, true, "The Slack tool must reject calls without the verified request identifiers");
  const linkedFix = await client.callTool({
    name: "submit_fix_verification",
    arguments: {
      findingId: "finding_1",
      pullRequestUrl: "https://github.com/SynclyUS/bugspray/pull/122",
      commitSha: "1123456789abcdef0123456789abcdef01234567"
    }
  });
  assert.match(JSON.stringify(linkedFix.content), /repro_link/);
  assert.match(JSON.stringify(linkedFix.content), /linked but not verified/);
  assert.deepEqual((linkedFix.structuredContent as Record<string, unknown> | undefined)?.recommendedNextAction, {
    tool: "update_finding_status",
    arguments: { findingId: "finding_1", status: "in_progress" },
    reason: "This finding is still open. Mark it in progress now that implementation work has started."
  });
  assert.deepEqual(JSON.parse(fixVerificationBodies[0]), {
    pullRequestUrl: "https://github.com/SynclyUS/bugspray/pull/122",
    commitSha: "1123456789abcdef0123456789abcdef01234567"
  });
  const fixVerification = await client.callTool({
    name: "submit_fix_verification",
    arguments: {
      findingId: "finding_1",
      pullRequestUrl: "https://github.com/SynclyUS/bugspray/pull/123",
      commitSha: "0123456789abcdef0123456789abcdef01234567",
      targetUrl: "https://pr-123.example.com",
      reproScriptPath
    }
  });
  assert.match(JSON.stringify(fixVerification.content), /repro_fix/);
  assert.match(JSON.stringify(fixVerification.content), /not_reproduced means the fix passed/);
  assert.deepEqual(JSON.parse(fixVerificationBodies[1]), {
    pullRequestUrl: "https://github.com/SynclyUS/bugspray/pull/123",
    commitSha: "0123456789abcdef0123456789abcdef01234567",
    targetUrl: "https://pr-123.example.com",
    reproScript: {
      filename: "repro.spec.ts",
      dataBase64: Buffer.from(validReproScript).toString("base64")
    }
  });
  const reportingGuide = await client.callTool({ name: "get_reporting_guide", arguments: {} });
  assert.equal((reportingGuide.structuredContent as { reportMissingFeatures?: boolean }).reportMissingFeatures, false);
  assert.match(JSON.stringify(reportingGuide.content), /Missing or unimplemented capabilities are product ideas, not bugs/);
  assert.match(JSON.stringify(reportingGuide.content), /authoritative visual evidence/i);
  assert.match(JSON.stringify(reportingGuide.content), /Never hardcode amounts, counts, dates, or timestamps/);
  assert.match(JSON.stringify(reportingGuide.content), /Never expose the full QA_REPRO_RUN_ID in a user-visible name/);
  assert.match(JSON.stringify(reportingGuide.content), /continue when the required preconditions still hold/);
  assert.match(JSON.stringify(reportingGuide.content), /quoted generated values as examples, not stable selectors/);
  assert.match(JSON.stringify(reportingGuide.content), /runs the exact uploaded script twice sequentially/);
  assert.match(JSON.stringify(reportingGuide.content), /exact runtime model name and configured reasoning effort/);
  assert.match(JSON.stringify(reportingGuide.content), /inspect.*runtime metadata.*immediately before submission/i);
  assert.equal((reportingGuide.structuredContent as { reproStepStyle?: string }).reproStepStyle, "interaction");
  assert.match(JSON.stringify(reportingGuide.content), /exactly one required visible user action/);
  assert.match(JSON.stringify(reportingGuide.content), /submit_finding\.duplicateCheck/);
  assert.match(JSON.stringify(reportingGuide.content), /exact match in fixed status is a regression candidate/i);
  assert.match(JSON.stringify(reportingGuide.content), /remains fixed until.*pull request.*confirmed merged/i);
  assert.match(JSON.stringify(reportingGuide.content), /Unless the current user explicitly requests a Slack override/i);
  assert.match(JSON.stringify(reportingGuide.content), /Never suppress Slack merely because the user did not request a notification/i);
  assert.match(JSON.stringify(reportingGuide.content), /validationDrafts/);
  assert.equal((reportingGuide.structuredContent as Record<string, unknown>).draftRecoveryBlocksDiscovery, true);
  assert.match(JSON.stringify(reportingGuide.content), /finding_1/);
  assert.match(JSON.stringify(reportingGuide.content), /finding_platform/);
  assert.doesNotMatch(JSON.stringify(reportingGuide.content), /finding_published/);
  failReportingGuideRequests = true;
  const fallbackGuide = await client.callTool({ name: "get_reporting_guide", arguments: {} });
  const fallbackContent = JSON.stringify(fallbackGuide.content);
  const fallbackStructured = fallbackGuide.structuredContent as Record<string, unknown>;
  assert.match(fallbackContent, /Reporting findings with bugspray/);
  assert.match(String(fallbackStructured.connectionError), /503/);
  assert.equal(fallbackStructured.validationDrafts, undefined);
  assert.equal(fallbackStructured.draftRecoveryBlocksDiscovery, true);
  failReportingGuideRequests = false;
  reportMissingFeatures = true;
  const featureGapGuide = await client.callTool({ name: "get_reporting_guide", arguments: {} });
  assert.equal((featureGapGuide.structuredContent as { reportMissingFeatures?: boolean }).reportMissingFeatures, true);
  assert.match(JSON.stringify(featureGapGuide.content), /Prefix the title with `\[Feature gap\]`/);
  assert.match(JSON.stringify(featureGapGuide.content), /Do not publish findings attributable only to model quality/);
  assert.doesNotMatch(JSON.stringify(featureGapGuide.content), /product ideas, not bugs/);
  assert.match(JSON.stringify((await client.readResource({ uri: "bugspray://reporting-guide" })).contents), /\[Feature gap\]/);
  assert.match(JSON.stringify((await client.getPrompt({
    name: "report_verified_bug",
    arguments: { candidate: "A material capability is missing." }
  })).messages), /\[Feature gap\]/);
  const ingestionStats = await client.callTool({ name: "get_ingestion_stats", arguments: {} });
  assert.match(JSON.stringify(ingestionStats.content), /successes/);
  const authProfiles = await client.callTool({ name: "list_auth_profiles", arguments: {} });
  assert.match(JSON.stringify(authProfiles.content), /auth_member/);
  assert.match(JSON.stringify(authProfiles.content), /automaticReauthConfigured/);
  assert.match(JSON.stringify(authProfiles.content), /previewOriginPatterns/);
  assert.doesNotMatch(JSON.stringify(authProfiles.content), /statePath|secret\/auth|username|password/);

  const cleanPreflight = await client.callTool({
    name: "validate_repro_script",
    arguments: { reproScriptPath, reproSteps: validSubmission().reproSteps }
  });
  assert.deepEqual(cleanPreflight.structuredContent, {
    accepted: true,
    errors: [],
    warnings: [],
    requiredAction: "Static preflight passed. Submit this exact script for recorded validation."
  });
  const riskyPreflight = await client.callTool({
    name: "validate_repro_script",
    arguments: { reproScriptPath: riskyReproScriptPath, reproSteps: validSubmission().reproSteps }
  });
  assert.match(JSON.stringify(riskyPreflight.content), /list-order-locator/);
  assert.match(JSON.stringify(riskyPreflight.content), /hardcoded-displayed-value/);
  const invalidPreflight = await client.callTool({
    name: "validate_repro_script",
    arguments: { reproScriptPath: invalidReproScriptPath, reproSteps: validSubmission().reproSteps }
  });
  assert.equal(invalidPreflight.isError, true);
  assert.match(JSON.stringify(invalidPreflight.content), /unsupported-import/);

  const invalidFeedback = await client.callTool({ name: "submit_feedback", arguments: { feedback: "   " } });
  assert.equal(invalidFeedback.isError, true);
  const feedback = await client.callTool({
    name: "submit_feedback",
    arguments: {
      feedback: "  The schema error did not identify the rejected field.  ",
      agentName: "  mcp-self-check  ",
      sourceRunId: "run_feedback"
    }
  });
  assert.match(JSON.stringify(feedback.content), /feedback_1/);
  assert.deepEqual(JSON.parse(submittedFeedbackBodies[0]), {
    feedback: "The schema error did not identify the rejected field.",
    agentName: "mcp-self-check",
    sourceRunId: "run_feedback"
  });
  const feedbackStatus = await client.callTool({ name: "get_feedback", arguments: { feedbackId: "feedback_1" } });
  assert.match(JSON.stringify(feedbackStatus.content), /addressed/);
  assert.match(JSON.stringify(feedbackStatus.content), /pull\/118/);

  const withdrawn = await client.callTool({
    name: "withdraw_validation_draft",
    arguments: { findingId: "finding_1" }
  });
  assert.match(JSON.stringify(withdrawn.content), /withdrawn/);
  assert.deepEqual(withdrawnFindingIds, ["finding_1"]);

  const missingDuplicateCheckArguments: Record<string, unknown> = validSubmission();
  delete missingDuplicateCheckArguments.duplicateCheck;
  const missingDuplicateCheck = await client.callTool({
    name: "submit_finding",
    arguments: missingDuplicateCheckArguments
  });
  assert.equal(missingDuplicateCheck.isError, true);
  assert.match(JSON.stringify(missingDuplicateCheck.content), /duplicateCheck/);

  const missingModelNameArguments: Record<string, unknown> = validSubmission();
  delete missingModelNameArguments.modelName;
  const missingModelName = await client.callTool({
    name: "submit_finding",
    arguments: missingModelNameArguments
  });
  assert.equal(missingModelName.isError, true);
  assert.match(JSON.stringify(missingModelName.content), /modelName/);

  const missingReasoningEffortArguments: Record<string, unknown> = validSubmission();
  delete missingReasoningEffortArguments.reasoningEffort;
  const missingReasoningEffort = await client.callTool({
    name: "submit_finding",
    arguments: missingReasoningEffortArguments
  });
  assert.equal(missingReasoningEffort.isError, true);
  assert.match(JSON.stringify(missingReasoningEffort.content), /reasoningEffort/);

  const oversizedRuntimeIdentity = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({ modelName: "M".repeat(49), reasoningEffort: "R".repeat(50) })
  });
  assert.equal(oversizedRuntimeIdentity.isError, true);
  assert.match(JSON.stringify(oversizedRuntimeIdentity.content), /Combined runtime identity must be 100 characters or fewer/);

  const legacyAgentName = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({ agentName: "Codex" })
  });
  assert.equal(legacyAgentName.isError, true);
  assert.match(JSON.stringify(legacyAgentName.content), /agentName/);

  const unconfirmedDuplicateCheck = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({
      duplicateCheck: {
        confirmed: false,
        queries: ["settings empty modal"],
        result: "No matching findings returned."
      }
    })
  });
  assert.equal(unconfirmedDuplicateCheck.isError, true);
  assert.match(JSON.stringify(unconfirmedDuplicateCheck.content), /duplicateCheck|confirmed/);

  const missingDescriptionSections = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({ description: "Save opened an empty modal." })
  });
  assert.equal(missingDescriptionSections.isError, true);
  assert.match(JSON.stringify(missingDescriptionSections.content), /What happened/);
  assert.equal(submittedBodies.length, 0);

  const invalidLoadingFinding = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({ failureToLoad: true })
  });
  assert.equal(invalidLoadingFinding.isError, true);

  const unassignedAuthentication = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({ authentication: { mode: "required" } })
  });
  assert.equal(unassignedAuthentication.isError, true);

  const missingReproScript = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({ automation: { status: "attached" } })
  });
  assert.equal(missingReproScript.isError, true);

  const blockedSubmission = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({ automation: { status: "blocked", omissionReason: "Runner unavailable." } })
  });
  assert.equal(blockedSubmission.isError, true);

  const legacySlackOverride = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({ notifySlack: false })
  });
  assert.equal(legacySlackOverride.isError, true);

  const invalidSlackSuppression = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({ suppressSlackNotification: false })
  });
  assert.equal(invalidSlackSuppression.isError, true);

  const defaultSubmission = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({ title: "Default Slack policy finding" })
  });
  assert.match(JSON.stringify(defaultSubmission.content), /finding_2/);
  const defaultMetadata = submittedFindingMetadata(submittedBodies[0]);
  assert.equal(Object.hasOwn(defaultMetadata, "notifySlack"), false);

  const submission = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({ suppressSlackNotification: true })
  });
  assert.match(JSON.stringify(submission.content), /finding_2/);
  assert.match(JSON.stringify(submission.content), /Validation draft only/);
  assert.match(JSON.stringify(submission.content), /not a submitted finding/);
  assert.match(JSON.stringify(submission.content), /reproPreflight/);

  const submittedBeforeStaticRejection = submittedBodies.length;
  const staticRejection = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({ automation: { status: "attached", reproScriptPath: invalidReproScriptPath } })
  });
  assert.equal(staticRejection.isError, true);
  assert.match(JSON.stringify(staticRejection.content), /No finding or browser run was created/);
  assert.equal(submittedBodies.length, submittedBeforeStaticRejection);

  const validationRetry = await client.callTool({
    name: "retry_repro_validation",
    arguments: { findingId: "finding_1", reproScriptPath }
  });
  assert.match(JSON.stringify(validationRetry.content), /repro_2/);
  assert.match(JSON.stringify(validationRetry.content), /wait_for_findings/);
  assert.match(retriedBodies[0] || "", /repro\.spec\.ts/);
  assert.ok((retriedBodies[0] || "").includes(Buffer.from(validReproScript).toString("base64")));

  const platformValidationRetry = await client.callTool({
    name: "retry_repro_validation",
    arguments: { findingId: "finding_platform" }
  });
  assert.match(JSON.stringify(platformValidationRetry.content), /repro_platform_retry/);
  assert.deepEqual(JSON.parse(platformRetriedBodies[0]), {});

  const repairedSteps = ["Open Settings", "Click Save", "Observe the empty modal"];
  const repairedPlatformRetry = await client.callTool({
    name: "retry_repro_validation",
    arguments: { findingId: "finding_platform", reproScriptPath, reproSteps: repairedSteps }
  });
  assert.notEqual(repairedPlatformRetry.isError, true);
  assert.deepEqual(JSON.parse(platformRetriedBodies.at(-1)!), {
    reproScript: { filename: "repro.spec.ts", dataBase64: Buffer.from(validReproScript).toString("base64") },
    reproSteps: repairedSteps
  });
  const retriedBeforeMismatchedSteps = platformRetriedBodies.length;
  const mismatchedRepair = await client.callTool({
    name: "retry_repro_validation",
    arguments: { findingId: "finding_platform", reproScriptPath, reproSteps: ["Observe the empty modal"] }
  });
  assert.equal(mismatchedRepair.isError, true);
  assert.equal(platformRetriedBodies.length, retriedBeforeMismatchedSteps);
  const stepsWithoutScript = await client.callTool({
    name: "retry_repro_validation",
    arguments: { findingId: "finding_platform", reproSteps: repairedSteps }
  });
  assert.equal(stepsWithoutScript.isError, true);
  assert.equal(platformRetriedBodies.length, retriedBeforeMismatchedSteps);

  const replacement = await client.callTool({
    name: "replace_repro_script",
    arguments: { findingId: "finding_published", reproScriptPath }
  });
  assert.match(JSON.stringify(replacement.content), /repro_replacement/);
  assert.match(JSON.stringify(replacement.content), /current canonical script and latest result remain active/i);
  assert.match(JSON.stringify(replacement.content), /exactly two matching conclusive outcomes with non-empty video/i);
  assert.match(JSON.stringify(replacement.content), /after it activates.*run_finding_repro/i);
  assert.deepEqual(JSON.parse(replacementBodies[0]), {
    reproScript: {
      filename: "repro.spec.ts",
      dataBase64: Buffer.from(validReproScript).toString("base64")
    }
  });

  const replacementAction = await client.callTool({ name: "get_finding", arguments: { id: "replacement_action" } });
  assert.match(JSON.stringify(replacementAction.content), /failed live pre-attach validation and was not activated/i);
  assert.match(JSON.stringify(replacementAction.content), /latest result remain active/i);
  assert.match(JSON.stringify(replacementAction.content), /Archive the finding.*preserves its evidence/i);

  const apiRejection = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({ title: "MCP API rejection" })
  });
  assert.equal(apiRejection.isError, true);
  assert.match(JSON.stringify(apiRejection.content), /metadata\.title is reserved for the API error self-check/);

  const submittedBody = submittedBodies.join("\n");
  assert.doesNotMatch(submittedBody, /name="(?:screenshot|video)"/);
  assert.match(submittedBody, /repro\.spec\.ts/);
  assert.match(submittedBody, /MCP self-check finding/);
  assert.match(submittedBody, /"analysis":"The settled modal contradicts/);
  assert.match(submittedBody, /"analysisConfidence":"medium"/);
  assert.match(submittedBody, /"agentName":"GPT-5\.6 Sol, xhigh"/);
  assert.doesNotMatch(submittedBody, /"modelName"|"reasoningEffort"/);
  assert.match(submittedBody, /requiresAuth/);
  assert.match(submittedBody, /reproValidationRequired/);
  const suppressedMetadata = submittedFindingMetadata(submittedBodies[1]);
  assert.equal(suppressedMetadata.notifySlack, false);
  assert.match(submittedBody, /auth_member/);
  assert.doesNotMatch(submittedBody, /finalStateVerified/);
  assert.doesNotMatch(submittedBody, /duplicateCheck/);
  const activity = activityBodies.map((body) => JSON.parse(body) as Record<string, unknown>);
  const scriptSha256 = createHash("sha256").update(validReproScript).digest("hex");
  assert.ok(activity.some((event) => event.toolName === "validate_repro_script" &&
    event.status === "success" && event.scriptSha256 === scriptSha256));
  assert.ok(activity.some((event) => event.toolName === "submit_finding" &&
    event.status === "success" && event.findingId === "finding_2" && event.scriptSha256 === scriptSha256 &&
    event.agentName === "GPT-5.6 Sol, xhigh"));
  assert.ok(activity.some((event) => event.toolName === "validate_repro_script" &&
    event.status === "error" && Array.isArray(event.validationErrors) && event.validationErrors.length > 0));
  assert.ok(activity.some((event) => event.toolName === "submit_feedback" && event.status === "error"));
  assert.ok(activity.some((event) => event.toolName === "run_finding_repro" &&
    event.findingId === "finding_1" && event.reproRunId === "repro_canonical"));
  assert.ok(activity.some((event) => event.toolName === "replace_repro_script" &&
    event.findingId === "finding_published" && event.reproRunId === "repro_replacement" &&
    event.scriptSha256 === scriptSha256));
  assert.ok(activity.some((event) => event.clientName === "bugspray-mcp-self-check" && event.clientVersion === "1.0.0"));
  assert.doesNotMatch(JSON.stringify(activity), /test-password|dataBase64|The schema error did not identify/);
} finally {
  await client.close();
  await new Promise<void>((resolve, reject) => apiServer.close((error) => error ? reject(error) : resolve()));
  await rm(tempDir, { recursive: true, force: true });
}

const inlineApiRequests: Array<{ pathname: string; init?: RequestInit }> = [];
const discoveryWaitStates = new Map<string, Array<Record<string, unknown>>>();
const [discoveryClientTransport, discoveryServerTransport] = linkedTransports();
const discoveryServer = createBugsprayMcpServer({
  apiToken: "",
  apiRequest: async (pathname, init) => {
    inlineApiRequests.push({ pathname, init });
    const waitStates = discoveryWaitStates.get(pathname);
    if (waitStates && !init?.method) {
      return waitStates.length > 1 ? waitStates.shift()! : waitStates[0];
    }
    if (pathname === "/discovery-sessions/discovery_wait_read_error") throw new Error("Discovery status read failed.");
    if (pathname === "/discovery-sessions" && init?.method === "POST") {
      return { id: "discovery_inline", status: "queued", ready: false };
    }
    if (pathname === "/discovery-sessions/discovery_inline" && !init?.method) {
      return { id: "discovery_inline", status: "running", ready: true };
    }
    if (pathname === "/discovery-sessions/discovery_inline" && init?.method === "DELETE") {
      return { id: "discovery_inline", status: "finished", ready: false };
    }
    if (pathname === "/findings") return { id: "finding_inline", reproValidationStatus: "pending" };
    if (pathname === "/findings/finding_inline") {
      return {
        id: "finding_inline",
        reproRuns: [{
          id: "repro_inline",
          outcome: "reproduced",
          artifacts: [{
            id: "artifact_inline_video",
            kind: "video",
            filename: "inline-proof.webm",
            mimeType: "video/webm",
            sizeBytes: 512
          }]
        }]
      };
    }
    return {};
  },
  artifactMode: "inline",
  localAuthentication: false,
  authenticatedDiscovery: true,
  publicBaseUrl: "http://127.0.0.1:3737"
});
const discoveryClient = new Client({ name: "bugspray-discovery-self-check", version: "1.0.0" });
await discoveryServer.connect(discoveryServerTransport);
try {
  await discoveryClient.connect(discoveryClientTransport);
  const discoveryTools = await discoveryClient.listTools();
  for (const tool of [
    "start_authenticated_discovery",
    "get_discovery_session",
    "wait_for_discovery_session",
    "browser_snapshot",
    "browser_click",
    "browser_drag",
    "browser_set_environment",
    "browser_tap",
    "browser_upload_files",
    "browser_list_downloads",
    "browser_read_download",
    "get_test_tenant_capabilities",
    "setup_test_tenant",
    "reset_test_tenant",
    "release_test_tenant",
    "browser_take_screenshot",
    "browser_start_recording",
    "browser_stop_recording",
    "stop_discovery_session"
  ]) assert.ok(discoveryTools.tools.some((candidate) => candidate.name === tool), `${tool} is missing`);
  const startedDiscovery = await discoveryClient.callTool({
    name: "start_authenticated_discovery",
    arguments: {
      profileId: "auth_member",
      sourceRunId: "prompt-contract-self-check",
      applicationUrl: "https://pr-1234.next.syncly-dev.net"
    }
  });
  const discoveryId = String((startedDiscovery.structuredContent as Record<string, unknown>).id);
  assert.equal(discoveryId, "discovery_inline");
  const discoveryStatus = await discoveryClient.callTool({
    name: "get_discovery_session",
    arguments: { sessionId: discoveryId }
  });
  assert.equal((discoveryStatus.structuredContent as Record<string, unknown>).ready, true);
  for (const scenario of [
    { id: "discovery_wait_progress", statuses: ["queued", "starting", "running"], error: null },
    { id: "discovery_wait_ready", statuses: ["running"], error: null },
    { id: "discovery_wait_finished", statuses: ["finished"], error: "The browser could not sign in." }
  ]) {
    const snapshots = scenario.statuses.map((status) => ({
      id: scenario.id, status, ready: status === "running", error: scenario.error
    }));
    discoveryWaitStates.set(`/discovery-sessions/${scenario.id}`, [...snapshots]);
    const requestsBeforeWait = inlineApiRequests.length;
    const waited = await discoveryClient.callTool({
      name: "wait_for_discovery_session", arguments: { sessionId: scenario.id }
    });
    assert.deepEqual(waited.structuredContent, {
      ready: snapshots.at(-1)!.ready, timedOut: false, session: snapshots.at(-1)
    });
    const requests = inlineApiRequests.slice(requestsBeforeWait).filter(({ pathname }) => pathname.startsWith("/discovery-sessions"));
    assert.equal(requests.length, snapshots.length);
    assert.ok(requests.every(({ pathname, init }) => pathname === `/discovery-sessions/${scenario.id}` && !init?.method));
    console.log(`PASS discovery wait: ${scenario.statuses.join(" -> ")}`);
  }
  const pendingSession = { id: "discovery_wait_pending", status: "starting", ready: false };
  discoveryWaitStates.set(`/discovery-sessions/${pendingSession.id}`, [pendingSession]);
  const requestsBeforeTimeout = inlineApiRequests.length;
  const timedOut = await discoveryClient.callTool({
    name: "wait_for_discovery_session", arguments: { sessionId: pendingSession.id, timeoutSeconds: 1 }
  });
  assert.deepEqual(timedOut.structuredContent, { ready: false, timedOut: true, session: pendingSession });
  assert.ok(inlineApiRequests.slice(requestsBeforeTimeout)
    .filter(({ pathname }) => pathname.startsWith("/discovery-sessions"))
    .every(({ pathname, init }) => pathname.endsWith(pendingSession.id) && !init?.method));
  assert.deepEqual(discoveryWaitStates.get(`/discovery-sessions/${pendingSession.id}`), [pendingSession]);
  console.log("PASS discovery wait: timeout preserves the pending session");
  const readFailure = await discoveryClient.callTool({
    name: "wait_for_discovery_session", arguments: { sessionId: "discovery_wait_read_error" }
  });
  assert.equal(readFailure.isError, true);
  assert.match(JSON.stringify(readFailure.content), /Discovery status read failed/);
  console.log("PASS discovery wait: read failure remains an error");
  for (const timeoutSeconds of [0, 56, 1.5]) {
    const invalidWait = await discoveryClient.callTool({
      name: "wait_for_discovery_session", arguments: { sessionId: pendingSession.id, timeoutSeconds }
    });
    assert.equal(invalidWait.isError, true);
    console.log(`PASS discovery wait: rejects timeout ${timeoutSeconds}`);
  }
  const drag = await discoveryClient.callTool({
    name: "browser_drag",
    arguments: {
      sessionId: discoveryId,
      source: { by: "testId", value: "card" },
      target: { by: "testId", value: "dashboard-grid" },
      sourcePosition: { x: 12, y: 8 },
      targetPosition: { x: 320, y: 180 }
    }
  });
  assert.equal(drag.isError, undefined);
  const dragRequest = inlineApiRequests.filter(({ pathname }) => pathname.endsWith("/action")).at(-1);
  assert.deepEqual(JSON.parse(String(dragRequest?.init?.body)), {
    action: "drag",
    source: { by: "testId", value: "card" },
    target: { by: "testId", value: "dashboard-grid" },
    sourcePosition: { x: 12, y: 8 },
    targetPosition: { x: 320, y: 180 }
  });
  await discoveryClient.callTool({ name: "setup_test_tenant", arguments: {
    sessionId: discoveryId, scenarioId: "empty", requestId: "setup-idempotency-1"
  } });
  const fixtureRequest = inlineApiRequests.find(({ pathname }) => pathname.endsWith("/test-tenant/setup"));
  assert.deepEqual(JSON.parse(String(fixtureRequest?.init?.body)), { scenarioId: "empty", requestId: "setup-idempotency-1" });
  const badReset = await discoveryClient.callTool({ name: "reset_test_tenant", arguments: {
    sessionId: discoveryId, workspaceId: "someone-else", requestId: "bad-reset"
  } });
  assert.equal(badReset.isError, true);
  const escapedFile = "\u0000".repeat(MAX_DISCOVERY_UPLOAD_BYTES);
  const uploaded = await discoveryClient.callTool({ name: "browser_upload_files", arguments: {
    sessionId: discoveryId, locator: { by: "label", value: "Accounts file" },
    files: [{ name: "escaped.csv", mimeType: "text/csv", content: escapedFile }]
  } });
  assert.ok(!uploaded.isError);
  const uploadBody = String(inlineApiRequests.filter(({ pathname }) => pathname.endsWith("/action")).at(-1)?.init?.body);
  assert.ok(Buffer.byteLength(uploadBody) < MAX_DISCOVERY_ACTION_BYTES, "every accepted file fits the browser proxy even when JSON escaping expands UTF-8 text");
  assert.equal(Buffer.from(JSON.parse(uploadBody).files[0].content, "base64").toString("utf8"), escapedFile);
  const stoppedDiscovery = await discoveryClient.callTool({
    name: "stop_discovery_session",
    arguments: { sessionId: discoveryId }
  });
  assert.equal((stoppedDiscovery.structuredContent as Record<string, unknown>).status, "finished");
  const localVideoDownload = await discoveryClient.callTool({
    name: "get_finding_video_download",
    arguments: { findingId: "finding_inline" }
  });
  const localVideoDownloadContent = localVideoDownload.structuredContent as Record<string, unknown>;
  assert.equal(
    localVideoDownloadContent.downloadUrl,
    "http://127.0.0.1:3737/api/artifacts/artifact_inline_video?download=1"
  );
  assert.equal(localVideoDownloadContent.expiresAt, null);
  const hostedSubmit = discoveryTools.tools.find((tool) => tool.name === "submit_finding");
  assert.doesNotMatch(JSON.stringify(hostedSubmit?.inputSchema), /uploadId|visualEvidence/);
  const inlineSubmission = await discoveryClient.callTool({
    name: "submit_finding",
    arguments: validSubmission({
      authentication: { mode: "none" },
      automation: {
        status: "attached",
        reproScript: { filename: "repro.spec.ts", source: validReproScript }
      }
    })
  });
  assert.match(JSON.stringify(inlineSubmission.content), /finding_inline/);
  const inlineRequest = inlineApiRequests.find(({ pathname }) => pathname === "/findings");
  const inlineBody = JSON.parse(String(inlineRequest?.init?.body)) as {
    inlineFiles: Array<Record<string, unknown>>;
  };
  assert.deepEqual(inlineBody.inlineFiles.find(({ field }) => field === "reproScript"), {
    field: "reproScript",
    filename: "repro.spec.ts",
    dataBase64: Buffer.from(validReproScript).toString("base64")
  });
} finally {
  await discoveryClient.close();
  await discoveryServer.close();
}

const [remoteClientTransport, remoteServerTransport] = linkedTransports();
const remoteTokenlessServer = createBugsprayMcpServer({
  apiToken: "",
  apiRequest: async () => ({
    id: "finding_remote",
    reproRuns: [{
      id: "repro_remote",
      outcome: "reproduced",
      artifacts: [{
        id: "artifact_remote_video",
        kind: "video",
        filename: "remote-proof.webm",
        mimeType: "video/webm",
        sizeBytes: 512
      }]
    }]
  }),
  artifactMode: "inline",
  localAuthentication: false,
  publicBaseUrl: "https://syncly.bugspray.io"
});
const remoteTokenlessClient = new Client({ name: "bugspray-remote-tokenless-check", version: "1.0.0" });
await remoteTokenlessServer.connect(remoteServerTransport);
try {
  await remoteTokenlessClient.connect(remoteClientTransport);
  const remoteDownload = await remoteTokenlessClient.callTool({
    name: "get_finding_video_download",
    arguments: { findingId: "finding_remote" }
  });
  assert.equal(remoteDownload.isError, true);
  assert.match(JSON.stringify(remoteDownload.content), /QA_SUITE_TOKEN is required/i);
} finally {
  await remoteTokenlessClient.close();
  await remoteTokenlessServer.close();
}

// A blocked inherited draft stays visible without becoming a prerequisite for unrelated QA.
const [draftClientTransport, draftServerTransport] = linkedTransports();
let draftSettingsUnavailable = false;
const draftPolicyServer = createBugsprayMcpServer({ artifactMode: "inline", authenticatedDiscovery: true,
  surfaceCoverageEnabled: false, draftRecoveryBlocksDiscovery: false, apiToken: "",
  apiRequest: async (pathname) => {
    if (pathname === "/settings") {
      if (draftSettingsUnavailable) throw new Error("Fixture settings unavailable");
      return { reportMissingFeatures: false };
    }
    if (pathname.startsWith("/findings?")) return { findings: [
      { id: "blocked-draft", reproValidationStatus: "action_required" },
      { id: "published-finding", reproValidationStatus: "passed" }
    ] };
    return {};
  }
});
const draftPolicyClient = new Client({ name: "draft-policy-check", version: "1" });
await draftPolicyServer.connect(draftServerTransport);
try {
  await draftPolicyClient.connect(draftClientTransport);
  const tools = (await draftPolicyClient.listTools()).tools;
  for (const name of ["start_authenticated_discovery", "submit_finding", "retry_repro_validation", "withdraw_validation_draft"]) {
    assert.ok(tools.some(tool => tool.name === name));
  }
  for (const name of ["get_reporting_guide", "retry_repro_validation"]) {
    assert.doesNotMatch(tools.find(tool => tool.name === name)?.description || "", /resolve action_required drafts first|Keep repairing.*before new discovery/);
  }
  for (const args of [{}, { profileId: "fixture-profile" }]) {
    const result = await draftPolicyClient.callTool({ name: "get_reporting_guide", arguments: args });
    const policy = result.structuredContent as { guide: string; draftRecoveryBlocksDiscovery: boolean; validationDrafts: Array<{ id: string }> };
    assert.equal(policy.draftRecoveryBlocksDiscovery, false);
    assert.deepEqual(policy.validationDrafts.map(draft => draft.id), ["blocked-draft"]);
    assert.match(policy.guide, /Unresolved validation drafts do not block unrelated discovery/);
    assert.match(policy.guide, /Repair a matching draft instead of submitting a duplicate/);
    assert.match(policy.guide, /Only passed findings are published/);
    assert.match(policy.guide, /runs the exact uploaded script twice sequentially/);
    assert.match(policy.guide, /Do not publish findings attributable only to model quality/);
    assert.doesNotMatch(policy.guide, /Before new discovery, handle validation drafts/);
  }
  const resource = await draftPolicyClient.readResource({ uri: "bugspray://reporting-guide" });
  assert.match(JSON.stringify(resource.contents), /Unresolved validation drafts do not block unrelated discovery/);
  const prompt = await draftPolicyClient.getPrompt({ name: "report_verified_bug", arguments: { candidate: "A saved setting reverted after reload." } });
  assert.match(JSON.stringify(prompt.messages), /Unresolved validation drafts do not block unrelated discovery/);
  assert.doesNotMatch(JSON.stringify(prompt.messages), /Before new discovery, handle validation drafts/);
  draftSettingsUnavailable = true;
  const fallback = (await draftPolicyClient.callTool({ name: "get_reporting_guide", arguments: {} })).structuredContent as Record<string, unknown>;
  assert.equal(fallback.draftRecoveryBlocksDiscovery, false);
  assert.match(String(fallback.guide), /Unresolved validation drafts do not block unrelated discovery/);
  assert.doesNotMatch(String(fallback.guide), /Before new discovery, handle validation drafts/);
  assert.match(String(fallback.connectionError), /Fixture settings unavailable/);
} finally {
  await draftPolicyClient.close();
  await draftPolicyServer.close();
}

console.log("mcp self-check passed");

function linkedTransports(): [Transport, Transport] {
  const first: Transport = {
    async start() {},
    async send(message) { second.onmessage?.(structuredClone(message) as JSONRPCMessage); },
    async close() { first.onclose?.(); }
  };
  const second: Transport = {
    async start() {},
    async send(message) { first.onmessage?.(structuredClone(message) as JSONRPCMessage); },
    async close() { second.onclose?.(); }
  };
  return [first, second];
}

function validSubmission(overrides: Record<string, unknown> = {}) {
  return {
    title: "MCP self-check finding",
    description: [
      "What happened:\nSave opened an empty modal.",
      "Expected behavior:\nThe modal explains the save result.",
      "Actual behavior:\nThe modal was empty.",
      "User impact:\nUsers cannot confirm the save.",
      "Evidence:\nThe settled failure was inspected before scripting the repro."
    ].join("\n\n"),
    analysis: "The settled modal contradicts the expected save result. The request and implementation path were not inspected, so an alternative product-intent explanation remains possible.",
    analysisConfidence: "medium",
    url: "http://localhost:8080/settings",
    severity: 5,
    modelName: "GPT-5.6 Sol",
    reasoningEffort: "xhigh",
    reproSteps: ["Open Settings", "Click Save", "Observe the empty modal"],
    duplicateCheck: {
      confirmed: true,
      queries: ["settings empty modal", "save modal blank"],
      result: "No matching findings returned."
    },
    finalStateVerified: true,
    automation: { status: "attached", reproScriptPath },
    authentication: { mode: "profile", profileId: "auth_member" },
    ...overrides
  };
}
