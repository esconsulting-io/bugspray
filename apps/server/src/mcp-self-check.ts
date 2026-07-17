import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createBugsprayMcpServer } from "./mcp.js";

const rootDir = path.resolve(import.meta.dirname, "../../..");
const tempDir = await mkdtemp(path.join(tmpdir(), "bugspray-mcp-"));
const screenshotPath = path.join(tempDir, "final-state.png");
const videoPath = path.join(tempDir, "interaction.webm");
const emptyVideoPath = path.join(tempDir, "empty.webm");
const reproScriptPath = path.join(tempDir, "repro.spec.ts");
await Promise.all([
  writeFile(screenshotPath, "verified screenshot"),
  writeFile(videoPath, "verified video"),
  writeFile(emptyVideoPath, ""),
  writeFile(reproScriptPath, "// deterministic repro")
]);

const submittedBodies: string[] = [];
const retriedBodies: string[] = [];
const submittedFeedbackBodies: string[] = [];
const updatedFindingBodies: string[] = [];
const searchedStatuses: Array<string | null> = [];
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
  if (request.method === "GET" && url.pathname === "/api/findings/schema") {
    response.end(JSON.stringify({ endpoint: "POST /api/findings" }));
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/findings") {
    searchedStatuses.push(url.searchParams.get("status"));
    response.end(JSON.stringify({ findings: [
      { id: "finding_1", title: "Existing modal bug", reproValidationStatus: "action_required" },
      { id: "finding_published", title: "Published bug", reproValidationStatus: "passed" }
    ] }));
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/findings/finding_1") {
    response.end(JSON.stringify({
      id: "finding_1",
      title: "Existing modal bug",
      reproValidationStatus: "action_required",
      artifacts: [],
      reproRuns: [{ outcome: "inconclusive", summary: "The expected locator was missing." }]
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
      response.end(JSON.stringify({ id: "finding_1", status: JSON.parse(submittedBody).status }));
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
  assert.match(client.getInstructions() || "", /never report a transient loading state/i);
  assert.match(client.getInstructions() || "", /minor accessibility or keyboard-navigation gaps/i);
  assert.match(client.getInstructions() || "", /before investigating or collecting evidence/i);
  assert.match(client.getInstructions() || "", /handle its validationDrafts before new discovery/i);
  assert.match(client.getInstructions() || "", /not a submitted finding/i);

  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), [
    "authenticate_profile",
    "get_finding",
    "get_ingestion_stats",
    "get_reporting_guide",
    "list_auth_profiles",
    "retry_repro_validation",
    "search_findings",
    "submit_feedback",
    "submit_finding",
    "update_finding_status"
  ]);
  const submitTool = tools.tools.find((tool) => tool.name === "submit_finding");
  const updateTool = tools.tools.find((tool) => tool.name === "update_finding_status");
  assert.match(JSON.stringify(updateTool?.inputSchema), /fixed/);
  assert.doesNotMatch(JSON.stringify(updateTool?.inputSchema), /addressed/);
  assert.match(submitTool?.description || "", /do not materially impair a workflow/i);
  assert.ok(submitTool?.inputSchema.required?.includes("finalStateVerified"));
  assert.ok(submitTool?.inputSchema.required?.includes("visualEvidence"));
  assert.ok(submitTool?.inputSchema.required?.includes("automation"));
  assert.ok(submitTool?.inputSchema.required?.includes("authentication"));
  assert.ok(!submitTool?.inputSchema.required?.includes("screenshotPaths"));
  assert.match(JSON.stringify(submitTool?.inputSchema), /shortest deterministic sequence/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /static/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /temporal/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /not_automatable/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /at most 2 MB/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /cosmetic or minor usability problem/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /verified ready state/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /stable data-testid values/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /selected authentication profile/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /QA_REPRO_RUN_ID/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /Existing observed shared data is acceptable/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /both the bug and healthy terminal states/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /Potential future staleness alone does not justify blocked/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /attempting the shortest viable script/);
  assert.match(JSON.stringify(submitTool?.inputSchema), /not_reproduced/);
  const retryTool = tools.tools.find((tool) => tool.name === "retry_repro_validation");
  assert.match(retryTool?.description || "", /without counting it as an agent attempt/i);
  assert.match(retryTool?.description || "", /Keep repairing action_required drafts before new discovery/i);

  const resources = await client.listResources();
  assert.deepEqual(resources.resources.map((resource) => resource.uri).sort(), [
    "bugspray://ingestion-schema",
    "bugspray://reporting-guide"
  ]);
  const guide = await client.readResource({ uri: "bugspray://reporting-guide" });
  const guideText = JSON.stringify(guide.contents);
  for (const expected of [
    /Finding bar/,
    /Do not spend time collecting evidence for them/,
    /Accessibility remains in scope when it prevents or materially impairs completing a workflow/,
    /Never use waitForTimeout/,
    /shortest deterministic sequence/,
    /Use static only when a persistent settled symptom/,
    /A screenshot of a missing dialog, menu, or toast cannot show/,
    /Review the recorded video before submission/,
    /video-only report must visibly reach and hold the settled final state/,
    /Record only the final deterministic Playwright repro run/,
    /smooth jumbo cursor/,
    /1280x720/,
    /500ms delay between Playwright operations/,
    /launchOptions.*slowMo.*500/,
    /Use Playwright locator actions such as click, fill, check, press, and selectOption/,
    /Do not add waitForTimeout calls between steps just to make the recording readable/,
    /short final pause of at most one second/,
    /browser-tool state as product behavior/,
    /about:blank/,
    /Do not use it merely to save time/,
    /Shared-data brittleness or possible future deletion alone is not a blocker/,
    /handle validation drafts returned by get_reporting_guide/,
    /Only passed findings are published and may be described as submitted/,
    /Never sample isVisible immediately after an action/,
    /Define both terminal states/,
    /Never wait only for the bug symptom/,
    /replace-with-healthy-result/,
    /no deterministic final-state signal/,
    /catastrophic system-wide loss or compromise/,
    /at most 2 MB/,
    /replace-with-loading-indicator/,
    /Protected findings without a matching profile are out of scope/,
    /retry once/,
    /schema_error, upload_error, or server_error/
  ]) assert.match(guideText, expected);
  const liveSchema = await client.readResource({ uri: "bugspray://ingestion-schema" });
  assert.match(JSON.stringify(liveSchema.contents), /POST \/api\/findings/);

  const prompts = await client.listPrompts();
  assert.deepEqual(prompts.prompts.map((prompt) => prompt.name), ["report_verified_bug"]);
  const prompt = await client.getPrompt({ name: "report_verified_bug", arguments: { candidate: "Save opens an empty modal." } });
  assert.match(JSON.stringify(prompt.messages), /settled final state/);

  const search = await client.callTool({ name: "search_findings", arguments: { query: "modal", status: "fixed" } });
  assert.match(JSON.stringify(search.content), /finding_1/);
  assert.match(JSON.stringify(search.content), /retry_repro_validation/);
  assert.equal(searchedStatuses.at(-1), "fixed");
  const finding = await client.callTool({ name: "get_finding", arguments: { id: "finding_1" } });
  assert.match(JSON.stringify(finding.content), /Existing modal bug/);
  assert.match(JSON.stringify(finding.content), /retry_repro_validation/);
  assert.match(JSON.stringify(finding.content), /not a submitted finding/);
  const invalidStatusUpdate = await client.callTool({
    name: "update_finding_status",
    arguments: { findingId: "finding_1", status: "dismissed" }
  });
  assert.equal(invalidStatusUpdate.isError, true);
  assert.equal(updatedFindingBodies.length, 0);
  const updatedFinding = await client.callTool({
    name: "update_finding_status",
    arguments: { findingId: "finding_1", status: "fixed" }
  });
  assert.match(JSON.stringify(updatedFinding.content), /fixed/);
  assert.deepEqual(JSON.parse(updatedFindingBodies[0]), { status: "fixed" });
  const reportingGuide = await client.callTool({ name: "get_reporting_guide", arguments: {} });
  assert.match(JSON.stringify(reportingGuide.content), /action annotations/i);
  assert.match(JSON.stringify(reportingGuide.content), /validationDrafts/);
  assert.match(JSON.stringify(reportingGuide.content), /finding_1/);
  assert.doesNotMatch(JSON.stringify(reportingGuide.content), /finding_published/);
  const ingestionStats = await client.callTool({ name: "get_ingestion_stats", arguments: {} });
  assert.match(JSON.stringify(ingestionStats.content), /successes/);
  const authProfiles = await client.callTool({ name: "list_auth_profiles", arguments: {} });
  assert.match(JSON.stringify(authProfiles.content), /auth_member/);
  assert.match(JSON.stringify(authProfiles.content), /automaticReauthConfigured/);
  assert.doesNotMatch(JSON.stringify(authProfiles.content), /statePath|secret\/auth|username|password/);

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

  const missingVisualEvidence = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({ visualEvidence: undefined })
  });
  assert.equal(missingVisualEvidence.isError, true);

  const unassignedAuthentication = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({ authentication: { mode: "required" } })
  });
  assert.equal(unassignedAuthentication.isError, true);

  const staticWithoutScreenshot = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({ visualEvidence: { basis: "static" } })
  });
  assert.equal(staticWithoutScreenshot.isError, true);

  const staticWithUnreviewedVideo = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({
      visualEvidence: { basis: "static", screenshotPaths: [screenshotPath], videoPath }
    })
  });
  assert.equal(staticWithUnreviewedVideo.isError, true);

  const temporalWithoutVideo = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({ visualEvidence: { basis: "temporal" } })
  });
  assert.equal(temporalWithoutVideo.isError, true);

  const temporalWithoutReview = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({ visualEvidence: { basis: "temporal", videoPath } })
  });
  assert.equal(temporalWithoutReview.isError, true);

  const emptyTemporalVideo = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({
      visualEvidence: {
        basis: "temporal",
        videoPath: emptyVideoPath,
        videoReviewed: true,
        observedSequence: "The dialog opens and then disappears."
      }
    })
  });
  assert.equal(emptyTemporalVideo.isError, true);
  assert.match(JSON.stringify(emptyTemporalVideo.content), /video file is empty/);

  const missingReproScript = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({ automation: { status: "attached" } })
  });
  assert.equal(missingReproScript.isError, true);

  const missingOmissionReason = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({ automation: { status: "blocked" } })
  });
  assert.equal(missingOmissionReason.isError, true);

  const screenshotSubmission = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission()
  });
  assert.match(JSON.stringify(screenshotSubmission.content), /finding_2/);
  assert.match(JSON.stringify(screenshotSubmission.content), /Validation draft only/);
  assert.match(JSON.stringify(screenshotSubmission.content), /not a submitted finding/);

  const videoSubmission = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({
      title: "MCP video finding",
      visualEvidence: {
        basis: "temporal",
        videoPath,
        videoReviewed: true,
        observedSequence: "The control appears, receives focus, and then disappears before the user can act."
      },
      automation: {
        status: "not_automatable",
        omissionReason: "The symptom depends on OS-native focus outside the browser page."
      }
    })
  });
  assert.match(JSON.stringify(videoSubmission.content), /finding_2/);

  const combinedSubmission = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({
      title: "MCP combined evidence finding",
      visualEvidence: {
        basis: "temporal",
        screenshotPaths: [screenshotPath],
        videoPath,
        videoReviewed: true,
        observedSequence: "The dialog opens briefly, closes without input, and the settled page shows the original form."
      },
      automation: {
        status: "blocked",
        omissionReason: "The required third-party sandbox is unavailable in this environment."
      }
    })
  });
  assert.match(JSON.stringify(combinedSubmission.content), /finding_2/);

  const validationRetry = await client.callTool({
    name: "retry_repro_validation",
    arguments: { findingId: "finding_1", reproScriptPath }
  });
  assert.match(JSON.stringify(validationRetry.content), /repro_2/);
  assert.match(JSON.stringify(validationRetry.content), /Poll get_finding/);
  assert.match(retriedBodies[0] || "", /repro\.spec\.ts/);
  assert.match(retriedBodies[0] || "", /Ly8gZGV0ZXJtaW5pc3RpYyByZXBybw==/);

  const apiRejection = await client.callTool({
    name: "submit_finding",
    arguments: validSubmission({ title: "MCP API rejection" })
  });
  assert.equal(apiRejection.isError, true);
  assert.match(JSON.stringify(apiRejection.content), /metadata\.title is reserved for the API error self-check/);

  const submittedBody = submittedBodies.join("\n");
  assert.match(submittedBody, /final-state\.png/);
  assert.match(submittedBody, /interaction\.webm/);
  assert.match(submittedBody, /repro\.spec\.ts/);
  assert.match(submittedBody, /MCP self-check finding/);
  assert.match(submittedBody, /requiresAuth/);
  assert.match(submittedBody, /reproValidationRequired/);
  assert.match(submittedBody, /auth_member/);
  assert.match(submittedBody, /not_automatable: The symptom depends on OS-native focus/);
  assert.match(submittedBody, /blocked: The required third-party sandbox is unavailable/);
  assert.match(submittedBody, /Temporal evidence review/);
  assert.match(submittedBody, /dialog opens briefly, closes without input/);
  assert.doesNotMatch(submittedBody, /finalStateVerified/);
} finally {
  await client.close();
  await new Promise<void>((resolve, reject) => apiServer.close((error) => error ? reject(error) : resolve()));
  await rm(tempDir, { recursive: true, force: true });
}

const [discoveryClientTransport, discoveryServerTransport] = linkedTransports();
const discoveryServer = createBugsprayMcpServer({
  apiRequest: async () => ({}),
  artifactMode: "inline",
  localAuthentication: false,
  authenticatedDiscovery: true,
  publicBaseUrl: "https://www.bugspray.io"
});
const discoveryClient = new Client({ name: "bugspray-discovery-self-check", version: "1.0.0" });
await discoveryServer.connect(discoveryServerTransport);
try {
  await discoveryClient.connect(discoveryClientTransport);
  const discoveryTools = await discoveryClient.listTools();
  for (const tool of [
    "start_authenticated_discovery",
    "get_discovery_session",
    "browser_snapshot",
    "browser_click",
    "browser_take_screenshot",
    "browser_start_recording",
    "browser_stop_recording",
    "stop_discovery_session"
  ]) assert.ok(discoveryTools.tools.some((candidate) => candidate.name === tool), `${tool} is missing`);
  const hostedSubmit = discoveryTools.tools.find((tool) => tool.name === "submit_finding");
  assert.match(JSON.stringify(hostedSubmit?.inputSchema), /uploadId/);
} finally {
  await discoveryClient.close();
  await discoveryServer.close();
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
      "Evidence:\nSee final-state.png."
    ].join("\n\n"),
    url: "http://localhost:8080/settings",
    severity: 5,
    reproSteps: ["Open Settings", "Click Save", "Observe the empty modal"],
    finalStateVerified: true,
    visualEvidence: { basis: "static", screenshotPaths: [screenshotPath] },
    automation: { status: "attached", reproScriptPath },
    authentication: { mode: "profile", profileId: "auth_member" },
    ...overrides
  };
}
