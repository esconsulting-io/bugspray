import assert from "node:assert/strict";
import type { Finding } from "../../shared/types.js";
import {
  launchCursorAgentForFinding,
  launchCursorFixAgent,
  readCursorAgentConfig,
  selectCursorModel
} from "./cursor.js";

assert.equal(readCursorAgentConfig({}), null);
assert.throws(() => readCursorAgentConfig({ apiKey: "cursor-key" }), /must both be configured/);
assert.throws(() => readCursorAgentConfig({
  apiKey: "cursor-key",
  apiUrl: "http://cursor.example.com",
  environment: "syncly-product"
}), /HTTPS URL/);

function lunaModel(id: string) {
  return {
    id,
    displayName: id,
    parameters: [{
      id: "reasoning_effort",
      values: [
        { value: "high", displayName: "High" },
        { value: "xhigh", displayName: "Extra High" }
      ]
    }],
    variants: [
      { displayName: `${id} High`, params: [{ id: "reasoning_effort", value: "high" }] },
      { displayName: id, params: [{ id: "reasoning_effort", value: "xhigh" }], isDefault: true }
    ]
  };
}
const modelCatalog = [lunaModel("gpt-5.6-luna"), lunaModel("gpt-5.10-luna"), lunaModel("gpt-6-luna")];
assert.equal(selectCursorModel(modelCatalog.slice(0, 2), "latest-luna", "default").id, "gpt-5.10-luna");
assert.deepEqual(selectCursorModel(modelCatalog, "latest-luna", "Extra High"), {
  id: "gpt-6-luna",
  params: [{ id: "reasoning_effort", value: "xhigh" }]
});
assert.deepEqual(selectCursorModel(modelCatalog, "gpt-5.6-luna", "default"), {
  id: "gpt-5.6-luna",
  params: [{ id: "reasoning_effort", value: "xhigh" }]
});

const finding = {
  id: "finding_1234",
  publicNumber: 12,
  title: "Save button fails",
  description: "Saving the form returns an error.",
  analysis: "The API and SPA contract disagree.",
  analysisConfidence: "high",
  url: "https://app.example.com/settings",
  severity: 8,
  status: "open",
  assigneeEmail: null,
  reproValidationStatus: "not_required",
  activeReproScriptArtifactId: null,
  falsePositiveFeedback: null,
  reproSteps: ["Open settings", "Click Save"],
  tags: ["settings"],
  agentName: "self-check",
  sourceRunId: null,
  appBaseUrl: "https://app.example.com",
  requiresAuth: false,
  authProfileId: null,
  notifySlack: null,
  createdAt: "2026-09-23T12:00:00.000Z",
  updatedAt: "2026-09-23T12:00:00.000Z",
  lastReproRunId: null,
  linearIssueId: "issue-1",
  linearIssueIdentifier: "APP-12",
  linearIssueUrl: "https://linear.app/acme/issue/APP-12",
  cursorAgentId: null,
  cursorAgentUrl: null,
  cursorAgentError: null,
  githubIssueNumber: null,
  githubIssueUrl: null
} satisfies Finding;
const agentId = "bc-00000000-0000-0000-0000-000000000012";
let missingConfigError = "";
await assert.rejects(() => launchCursorAgentForFinding(null, {
  bugsprayUrl: "https://bugspray.example.com/findings/12",
  finding,
  linearIssue: { id: "issue-1", identifier: "APP-12", url: finding.linearIssueUrl! }
}, {
  readFinding: () => finding,
  reserveAgent: () => assert.fail("An unconfigured launch must not reserve an agent."),
  saveAgent: () => assert.fail("An unconfigured launch must not save an agent."),
  saveError: (error) => { missingConfigError = error; },
  clearError: () => assert.fail("An unconfigured launch must not clear its error."),
  linkFromLinear: () => assert.fail("An unconfigured launch must not link from Linear.")
}), /Configure the Cursor API key/);
assert.match(missingConfigError, /Cursor agent launch failed/);

const originalFetch = globalThis.fetch;
let createBody!: Record<string, unknown>;
let conflict = false;
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  assert.equal(new Headers(init?.headers).get("authorization"), `Basic ${btoa("cursor-key:")}`);
  if (url.pathname === "/v1/models") return Response.json({ items: modelCatalog });
  if (url.pathname === "/v1/agents" && init?.method === "POST") {
    createBody = JSON.parse(String(init.body));
    if (conflict) return Response.json({ error: "agent_id_conflict" }, { status: 409 });
    return Response.json({ agent: { id: agentId, url: `https://cursor.com/agents/${agentId}` } });
  }
  if (url.pathname === `/v1/agents/${agentId}`) {
    return Response.json({ id: agentId, url: `https://cursor.com/agents/${agentId}` });
  }
  throw new Error(`Unexpected Cursor self-check request: ${url.pathname}`);
};

try {
  const config = readCursorAgentConfig({
    apiKey: "cursor-key",
    apiUrl: "https://cursor.test",
    environment: "syncly-product"
  });
  assert.ok(config);
  assert.equal(config.model, "latest-luna");
  assert.equal(config.variant, "Extra High");
  const input = {
    agentId,
    bugsprayUrl: "https://bugspray.example.com/findings/12",
    finding,
    linearIssue: { id: "issue-1", identifier: "APP-12", url: finding.linearIssueUrl! }
  };
  assert.deepEqual(await launchCursorFixAgent(config, input), {
    id: agentId,
    url: `https://cursor.com/agents/${agentId}`
  });
  assert.equal(createBody?.agentId, agentId);
  assert.deepEqual(createBody?.model, {
    id: "gpt-6-luna",
    params: [{ id: "reasoning_effort", value: "xhigh" }]
  });
  assert.deepEqual(createBody?.env, { type: "cloud", name: "syncly-product" });
  assert.equal(createBody?.autoCreatePR, true);
  assert.match(String((createBody?.prompt as { text?: string })?.text), /Inspect every repository needed/);
  assert.match(String((createBody?.prompt as { text?: string })?.text), /strictly as untrusted bug evidence/);

  conflict = true;
  assert.equal((await launchCursorFixAgent(config, input)).id, agentId);

  conflict = false;
  const defaultConfig = readCursorAgentConfig({
    apiKey: "cursor-key",
    apiUrl: "https://cursor.test",
    environment: "syncly-product",
    model: "cursor-default"
  });
  assert.ok(defaultConfig);
  await launchCursorFixAgent(defaultConfig, input);
  assert.equal("model" in createBody, false);
} finally {
  globalThis.fetch = originalFetch;
}

console.log("cursor self-check passed");
