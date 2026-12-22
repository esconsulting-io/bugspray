import { videoFixture } from "./catalog-video-self-check.js";
import { requestHasReadAccess } from "./access.js";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  RUNNER_ACTIVE_LIMIT,
  type FindingDetail,
  type FindingAnalysisConfidence
} from "../../shared/types.js";
import {
  artifactDownloadTarget,
  createArtifactDownloadUrl,
  createMcpArtifactDownloadUrl,
  isMcpArtifactDownloadPath
} from "./access.js";
import {
  claimRunnerSlot,
  deferRunnerForCapacity,
  deferRunnerForClaimRecovery,
  decryptJson,
  encryptJson,
  hashToken,
  releaseRunnerClaim,
  resetRunnerClaimForRetry,
  RUNNER_CLAIM_TTL_SECONDS,
  runnerCapacityAvailable,
  runnerClaimExpiration,
  runnerClaimIsCurrent,
  runnerQueueState,
  runnerTokenExpiration,
  type BugsprayBindings,
  type RunnerQueueMessage
} from "./cloudflare-storage.js";
import { authenticateManagedServiceToken } from "./service-tokens.js";
import {
  isLinearAssigneeOrPriorityMutation,
  linearIssueUpdateSucceeded,
  linearWorkflowStates
} from "./self-check-utils.js";
import { createSqliteD1 } from "./sqlite-d1-self-check.js";
import { createD1CatalogStore } from "./catalog-d1.js";
import { rememberSlackRetestOrigin } from "./slack-retests.js";
import { assertSeverityFilters, seedSeverityFilterFindings } from "./severity-filter-self-check-helpers.js";
import { findingSeverityScoreLabel } from "../../shared/severity.js";
import { assertNextOpenFindingNavigation } from "./finding-navigation-self-check-helpers.js";
import { isPlaywrightReadinessTimeout } from "./repro-retry.js";
import {
  backfillHistoricalReproMedia,
  cancelWorkerRepro,
  completeWorkerReproValidation,
  createWorkerArtifactResponse,
  createWorkerApp,
  createWorkerMcpApiRequest,
  markDiscoverySessionRunning,
  pruneExpiredReproLogs,
  resolveTenantMember,
  workerSlackRetests
} from "./worker-app.js";

for (const error of [
  "page.reload: Timeout 30000ms exceeded.",
  "Timed out 30000ms waiting for expect(page).toHaveURL()",
  "expect.poll: Timeout: 30000ms"
]) {
  assert.equal(isPlaywrightReadinessTimeout(error), true, error);
}
assert.equal(isPlaywrightReadinessTimeout("Database operation timed out 30000ms"), false);

const rootDir = path.resolve(import.meta.dirname, "../../..");
const database = new DatabaseSync(":memory:");
database.exec("PRAGMA foreign_keys = ON");
// Every migration, in order: a hand-listed subset drifts, and the worker reads tables this
// check does not exercise directly.
for (const file of (await readdir(path.join(rootDir, "migrations"))).filter((name) => name.endsWith(".sql")).sort()) {
  database.exec(await readFile(path.join(rootDir, "migrations", file), "utf8"));
}

const sqliteD1 = createSqliteD1(database, { maxBindParameters: 100 });
let assigneeLookupGate: { entered: () => void; release: Promise<void> } | null = null;
let failNextBatch = false;
const db = {
  prepare(sql: string) {
    const prepared = sqliteD1.prepare(sql);
    return {
      bind(...values: Parameters<typeof prepared.bind>) {
        const bound = prepared.bind(...values);
        if (!sql.includes("SELECT role FROM tenant_memberships WHERE email = ? COLLATE NOCASE")) return bound;
        return {
          ...bound,
          async first() {
            const gate = assigneeLookupGate;
            if (gate) {
              gate.entered();
              await gate.release;
            }
            return bound.first();
          }
        };
      }
    };
  },
  async batch(statements: Parameters<typeof sqliteD1.batch>[0]) {
    if (failNextBatch) {
      failNextBatch = false;
      throw new Error("Injected finding batch failure");
    }
    return sqliteD1.batch(statements);
  }
};

const objects = new Map<string, Uint8Array>();
const artifacts = {
  async put(key: string, value: ArrayBuffer | ArrayBufferView | string) {
    const bytes = typeof value === "string"
      ? new TextEncoder().encode(value)
      : value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    objects.set(key, Uint8Array.from(bytes));
    return {};
  },
  async delete(keys: string | string[]) {
    for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
  },
  async get(key: string, options?: { range?: { offset: number; length: number } }) {
    const bytes = objects.get(key);
    if (!bytes) return null;
    const range = options?.range;
    const body = range ? bytes.slice(range.offset, range.offset + range.length) : bytes;
    return {
      body: new Blob([body]).stream(),
      httpEtag: '"self-check"',
      size: bytes.length,
      async arrayBuffer() { return Uint8Array.from(body).buffer; },
      async text() { return new TextDecoder().decode(body); }
    };
  }
};
const queuedJobs: RunnerQueueMessage[] = [];
const queuedJobDelays: number[] = [];
let queueSendFailure = false;

const bindings = {
  ARTIFACTS: artifacts,
  DB: db,
  REPRO_QUEUE: { async send(message: RunnerQueueMessage, options?: { delaySeconds?: number }) {
    if (queueSendFailure) throw new Error("Recovery queue is unavailable.");
    queuedJobs.push(message);
    queuedJobDelays.push(options?.delaySeconds || 0);
  } },
  BUGSPRAY_ADMIN_PASSWORD: "local-cloudflare-password",
  BUGSPRAY_BOOTSTRAP_OWNER_EMAIL: "owner@example.com",
  BUGSPRAY_DATA_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  BUGSPRAY_TENANT_ID: "self-check",
  BUGSPRAY_TENANT_NAME: "Worker self-check",
  QA_SUITE_PUBLIC_URL: "https://syncly.bugspray.io",
  QA_SUITE_TOKEN: "local-cloudflare-token-at-least-32-characters"
} as unknown as BugsprayBindings;
assert.deepEqual(await resolveTenantMember(bindings, {
  id: "access-owner",
  email: "owner@example.com",
  name: "Owner"
}), {
  id: "access-owner",
  email: "owner@example.com",
  name: "Owner",
  role: "owner"
});
await assert.rejects(() => resolveTenantMember(bindings, {
  id: "access-outsider",
  email: "outsider@example.com",
  name: null
}), (error: unknown) => {
  assert.ok(error instanceof Error);
  assert.match(error.message, /not a member/);
  assert.equal((error as Error & { email: string }).email, "outsider@example.com",
    "membership rejection retains the already verified email for sign-in recovery");
  return true;
});
database.prepare(
  "INSERT INTO tenant_memberships (email, role, created_at, updated_at) VALUES (?, 'reviewer', ?, ?)"
).run("reviewer@example.com", new Date().toISOString(), new Date().toISOString());
database.prepare(
  "INSERT INTO tenant_memberships (email, role, created_at, updated_at) VALUES (?, 'reviewer', ?, ?)"
).run("second-reviewer@example.com", new Date().toISOString(), new Date().toISOString());
assert.equal((await resolveTenantMember(bindings, {
  id: "access-reviewer",
  email: "reviewer@example.com",
  name: null
})).role, "reviewer");
const managedPlaintext = "bs_self_check_1234567890123456789012345678901234567890";
database.prepare(
  `INSERT INTO service_tokens (id, name, token_hash, scopes, expires_at, created_by, created_at)
   VALUES (?, ?, ?, ?, ?, ?, ?)`
).run(
  "token_managed",
  "Managed self-check",
  await hashToken(managedPlaintext),
  '["read"]',
  new Date(Date.now() + 60_000).toISOString(),
  "owner@example.com",
  new Date().toISOString()
);
assert.equal(
  (await authenticateManagedServiceToken(bindings, managedPlaintext, "GET", "/api/findings"))?.id,
  "token_managed"
);
assert.equal(await authenticateManagedServiceToken(bindings, managedPlaintext, "POST", "/mcp"), null);
database.prepare("UPDATE service_tokens SET revoked_at = ? WHERE id = ?").run(new Date().toISOString(), "token_managed");
assert.equal(await authenticateManagedServiceToken(bindings, managedPlaintext, "GET", "/api/findings"), null);
const managedMcpPlaintext = "bs_mcp_self_check_1234567890123456789012345678901234567890";
database.prepare(
  `INSERT INTO service_tokens (id, name, token_hash, scopes, expires_at, created_by, created_at)
   VALUES (?, ?, ?, ?, ?, ?, ?)`
).run(
  "token_mcp",
  "MCP automation self-check",
  await hashToken(managedMcpPlaintext),
  '["mcp"]',
  new Date(Date.now() + 60_000).toISOString(),
  "owner@example.com",
  new Date().toISOString()
);
assert.equal(
  (await authenticateManagedServiceToken(bindings, managedMcpPlaintext, "POST", "/mcp"))?.id,
  "token_mcp"
);
database.prepare(
  "UPDATE settings SET slack_access_token = ?, slack_channel_id = ?, slack_channel_name = ? WHERE id = 1"
).run(await encryptJson(bindings.BUGSPRAY_DATA_KEY, "xoxb-worker-test"), "CWORKER", "worker-bugs");
let stoppedDiscoverySession = "";
let discoveryUnavailable = false;
const discoveryActions: Array<Record<string, unknown>> = [];
let discoveryStorageState: Record<string, unknown> = { cookies: [], origins: [] };
const api = createWorkerMcpApiRequest(bindings, {
  async request(_sessionId, pathname, init) {
    if (pathname === "/action") discoveryActions.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    if (discoveryUnavailable) return new Response("Container suddenly disconnected, try again", { status: 500 });
    if (pathname === "/health") {
      return new Response(JSON.stringify({ ok: true, ready: true }), {
        headers: { "Content-Type": "application/json" }
      });
    }
    if (pathname === "/screenshot") {
      return new Response(Uint8Array.from([137, 80, 78, 71]), {
        headers: { "Content-Type": "image/png", "Content-Length": "4" }
      });
    }
    if (pathname === "/storage-state") {
      return new Response(JSON.stringify(discoveryStorageState), {
        headers: { "Content-Type": "application/json" }
      });
    }
    return new Response(JSON.stringify({ url: "https://app.example.com/settings", title: "Settings", snapshot: "- heading Settings" }), {
      headers: { "Content-Type": "application/json" }
    });
  },
  async stop(sessionId) {
    stoppedDiscoverySession = sessionId;
  }
}, undefined, { type: "service", id: "mcp-self-check", name: "MCP self-check" });
database.prepare(
  `INSERT INTO auth_profiles
    (id, name, login_url, verify_url, status, automatic_reauth_credentials,
     automatic_reauth_origins, created_at, updated_at)
   VALUES (?, ?, ?, ?, 'not_authenticated', ?, ?, ?, ?)`
).run(
  "profile_discovery",
  "Discovery profile",
  "https://app.example.com/login",
  "https://app.example.com/settings",
  await encryptJson(bindings.BUGSPRAY_DATA_KEY, {
    username: "test@example.com",
    password: "test-password"
  }),
  '["https://auth.example.com"]',
  "2026-01-01T00:00:00.000Z",
  "2026-01-01T00:00:00.000Z"
);
const listedProfiles = await api("/auth-profiles") as {
  authProfiles: Array<Record<string, unknown>>;
};
assert.equal(listedProfiles.authProfiles[0]?.automaticReauthConfigured, true);
assert.deepEqual(listedProfiles.authProfiles[0]?.automaticReauthOrigins, ["https://auth.example.com"]);
assert.doesNotMatch(JSON.stringify(listedProfiles), /test@example|test-password|automatic_reauth_credentials/);
const activeCooldown = new Date(Date.now() + 60_000).toISOString();
database.prepare("UPDATE auth_profiles SET reauth_blocked_until = ? WHERE id = 'profile_discovery'").run(activeCooldown);
assert.equal((await api("/auth-profiles") as { authProfiles: Array<Record<string, unknown>> })
  .authProfiles[0]?.automaticReauthBlockedUntil, activeCooldown);
database.prepare("UPDATE auth_profiles SET reauth_blocked_until = ? WHERE id = 'profile_discovery'")
  .run(new Date(Date.now() - 60_000).toISOString());
assert.equal((await api("/auth-profiles") as { authProfiles: Array<Record<string, unknown>> })
  .authProfiles[0]?.automaticReauthBlockedUntil, null);
const discovery = await api("/discovery-sessions", {
  method: "POST",
  body: JSON.stringify({ profileId: "profile_discovery", sourceRunId: "run_discovery" })
}) as { id: string; status: string; ready: boolean; idleExpiresAt: string; hardExpiresAt: string };
assert.match(discovery.id, /^discovery_/);
assert.equal(discovery.status, "queued");
assert.equal(discovery.ready, false);
assert.equal(discovery.idleExpiresAt, discovery.hardExpiresAt, "queued time must not consume the idle lifetime");
assert.equal(queuedJobs[0]?.jobId, discovery.id);
assert.equal(queuedJobs[0]?.tenantId, "self-check");
assert.ok(queuedJobs[0]?.token);
const siblingDiscovery = await api("/discovery-sessions", {
  method: "POST",
  body: JSON.stringify({ profileId: "profile_discovery", sourceRunId: "run_sibling" })
}) as { id: string; status: string };
assert.equal(siblingDiscovery.status, "queued");
assert.notEqual(siblingDiscovery.id, discovery.id);
await api(`/discovery-sessions/${siblingDiscovery.id}`, { method: "DELETE" });
database.prepare("UPDATE discovery_sessions SET status = 'starting' WHERE id = ?").run(discovery.id);
const expiredClaimExpiresAt = runnerClaimExpiration(Date.parse(discovery.hardExpiresAt));
database.prepare("UPDATE discovery_sessions SET claim_expires_at = ? WHERE id = ?")
  .run(expiredClaimExpiresAt, discovery.id);
const expiredStart = await markDiscoverySessionRunning(
  bindings,
  discovery.id,
  expiredClaimExpiresAt,
  Date.parse(discovery.hardExpiresAt)
);
assert.equal(Number(expiredStart.meta.changes || 0), 0, "an expired queued session must not become usable");
const discoveryStartedAt = Date.now();
const discoveryClaimExpiresAt = runnerClaimExpiration(discoveryStartedAt);
database.prepare("UPDATE discovery_sessions SET claim_expires_at = ? WHERE id = ?")
  .run(discoveryClaimExpiresAt, discovery.id);
const lostDiscoveryClaim = await markDiscoverySessionRunning(
  bindings,
  discovery.id,
  runnerClaimExpiration(discoveryStartedAt + 1),
  discoveryStartedAt
);
assert.equal(Number(lostDiscoveryClaim.meta.changes || 0), 0, "a stale delivery cannot publish another claim");
await markDiscoverySessionRunning(bindings, discovery.id, discoveryClaimExpiresAt, discoveryStartedAt);
assert.deepEqual({ ...database.prepare(
  `SELECT started_at, last_active_at, idle_expires_at, hard_expires_at, claim_expires_at
     FROM discovery_sessions WHERE id = ?`
).get(discovery.id) }, {
  started_at: new Date(discoveryStartedAt).toISOString(),
  last_active_at: new Date(discoveryStartedAt).toISOString(),
  idle_expires_at: new Date(discoveryStartedAt + 15 * 60_000).toISOString(),
  hard_expires_at: discovery.hardExpiresAt,
  claim_expires_at: discoveryClaimExpiresAt
});
assert.equal(Number((await releaseRunnerClaim(
  bindings.DB,
  discovery.id,
  true,
  discoveryClaimExpiresAt
)).meta.changes || 0), 1);
assert.equal(database.prepare("SELECT claim_expires_at FROM discovery_sessions WHERE id = ?")
  .get(discovery.id)?.claim_expires_at, null);
const browserSnapshot = await api(`/discovery-sessions/${discovery.id}/action`, {
  method: "POST",
  body: JSON.stringify({ action: "snapshot" })
}) as { title: string };
assert.equal(browserSnapshot.title, "Settings");
const discoveryScreenshot = await api(`/discovery-sessions/${discovery.id}/screenshot`, {
  method: "POST"
}) as { uploadId: string; dataBase64: string };
assert.match(discoveryScreenshot.uploadId, /^upload_/);
assert.equal(discoveryScreenshot.dataBase64, Buffer.from([137, 80, 78, 71]).toString("base64"));
assert.equal(
  database.prepare("SELECT status FROM staged_uploads WHERE id = ?").get(discoveryScreenshot.uploadId)?.status,
  "completed"
);
assert.deepEqual(await api(`/discovery-sessions/${discovery.id}`, { method: "DELETE" }), {
  stopped: true,
  sessionId: discovery.id
});
assert.equal(stoppedDiscoverySession, discovery.id);
const recoveringDiscovery = await api("/discovery-sessions", {
  method: "POST",
  body: JSON.stringify({ profileId: "profile_discovery", sourceRunId: "run_recovering" })
}) as { id: string };
database.prepare("UPDATE discovery_sessions SET status = 'running', started_at = ? WHERE id = ?")
  .run("2026-01-01T00:00:02.000Z", recoveringDiscovery.id);
await api(`/discovery-sessions/${recoveringDiscovery.id}/action`, {
  method: "POST",
  body: JSON.stringify({ action: "fill", locator: { role: "textbox", name: "Search" }, value: "revenue" })
});
discoveryUnavailable = true;
const queuedBeforeRecovery = queuedJobs.length;
await assert.rejects(
  () => api(`/discovery-sessions/${recoveringDiscovery.id}/action`, {
    method: "POST",
    body: JSON.stringify({ action: "click", locator: { role: "link", name: "Go to KPI" } })
  }),
  /recovering.*may have completed.*not replayed.*get_discovery_session.*browser_snapshot/i
);
assert.equal(discoveryActions.filter((action) => action.action === "click").length, 1);
assert.equal(queuedJobs.length, queuedBeforeRecovery + 1);
const recoveryJob = queuedJobs.at(-1);
assert.equal(recoveryJob?.jobId, recoveringDiscovery.id);
assert.ok(recoveryJob?.token);
assert.equal(
  database.prepare("SELECT token_hash FROM discovery_sessions WHERE id = ?").get(recoveringDiscovery.id)?.token_hash,
  await hashToken(String(recoveryJob?.token))
);
assert.equal(
  database.prepare("SELECT status FROM discovery_sessions WHERE id = ?").get(recoveringDiscovery.id)?.status,
  "queued"
);
const queuedRecoveryLifetime = database.prepare(
  "SELECT idle_expires_at, hard_expires_at FROM discovery_sessions WHERE id = ?"
).get(recoveringDiscovery.id);
assert.equal(
  queuedRecoveryLifetime?.idle_expires_at,
  queuedRecoveryLifetime?.hard_expires_at,
  "recovery queue time must not consume the idle lifetime"
);
discoveryUnavailable = false;
const recoveryClaimExpiresAt = runnerClaimExpiration();
database.prepare(
  "UPDATE discovery_sessions SET status = 'starting', error = NULL, claim_expires_at = ? WHERE id = ?"
).run(recoveryClaimExpiresAt, recoveringDiscovery.id);
await markDiscoverySessionRunning(bindings, recoveringDiscovery.id, recoveryClaimExpiresAt);
const recoveredStatus = await api(`/discovery-sessions/${recoveringDiscovery.id}`) as {
  status: string;
  ready: boolean;
  error: string | null;
};
assert.equal(recoveredStatus.status, "running");
assert.equal(recoveredStatus.ready, true);
assert.equal(recoveredStatus.error, null);
assert.deepEqual(
  database.prepare(
    "SELECT event FROM discovery_container_events WHERE discovery_session_id = ? ORDER BY created_at, rowid"
  ).all(recoveringDiscovery.id).map((row) => row.event),
  ["transport_error", "recovery_started"]
);
await api(`/discovery-sessions/${recoveringDiscovery.id}`, { method: "DELETE" });
const unavailableDiscovery = await api("/discovery-sessions", {
  method: "POST",
  body: JSON.stringify({ profileId: "profile_discovery", sourceRunId: "run_unavailable" })
}) as { id: string };
database.prepare("UPDATE discovery_sessions SET status = 'running', started_at = ? WHERE id = ?")
  .run("2026-01-01T00:00:03.000Z", unavailableDiscovery.id);
discoveryUnavailable = true;
queueSendFailure = true;
const unavailableStatus = await api(`/discovery-sessions/${unavailableDiscovery.id}`) as {
  status: string;
  ready: boolean;
  error: string;
};
discoveryUnavailable = false;
queueSendFailure = false;
assert.equal(unavailableStatus.status, "finished");
assert.equal(unavailableStatus.ready, false);
assert.match(unavailableStatus.error, /container suddenly disconnected/i);
assert.match(unavailableStatus.error, /recovery queue is unavailable/i);
const feedback = await api("/agent-feedback", {
  method: "POST",
  body: JSON.stringify({
    feedback: "The submission error did not identify the rejected field.",
    agentName: "worker-self-check",
    sourceRunId: "run_feedback"
  })
}) as { id: string; received: boolean };
assert.match(feedback.id, /^feedback_/);
assert.equal(feedback.received, true);
const storedFeedback = database.prepare(
  "SELECT feedback, agent_name, source_run_id, status FROM agent_feedback WHERE id = ?"
).get(feedback.id);
assert.equal(storedFeedback?.feedback, "The submission error did not identify the rejected field.");
assert.equal(storedFeedback?.agent_name, "worker-self-check");
assert.equal(storedFeedback?.source_run_id, "run_feedback");
assert.equal(storedFeedback?.status, "open");
assert.equal((await api(`/agent-feedback/${feedback.id}`) as { id: string }).id, feedback.id);
const mcpActivity = await api("/mcp-activity", {
  method: "POST",
  body: JSON.stringify({
    toolName: "validate_repro_script",
    status: "error",
    durationMs: 12,
    serviceTokenId: "token_managed",
    serviceTokenName: "Managed self-check",
    sourceRunId: "run_validation",
    scriptSha256: "a".repeat(64),
    validationErrors: [{ ruleId: "unsupported-import", line: 2, message: "Unsupported import." }]
  })
}) as { id: string; received: boolean };
assert.match(mcpActivity.id, /^mcp_/);
assert.equal(mcpActivity.received, true);
assert.deepEqual({ ...database.prepare(
  `SELECT tool_name, status, service_token_name, source_run_id, script_sha256, validation_errors
   FROM mcp_activity WHERE id = ?`
).get(mcpActivity.id) }, {
  tool_name: "validate_repro_script",
  status: "error",
  service_token_name: "Managed self-check",
  source_run_id: "run_validation",
  script_sha256: "a".repeat(64),
  validation_errors: '[{"ruleId":"unsupported-import","line":2,"message":"Unsupported import."}]'
});
await assert.rejects(() => api("/mcp-activity", {
  method: "POST",
  body: JSON.stringify({ toolName: "browser_fill", status: "success", durationMs: 1, rawArguments: { password: "secret" } })
}), /MCP activity schema/);
const metadata = {
  title: "Worker MCP adapter self-check",
  description: [
    "What happened:\nThe control stayed disabled.",
    "Expected behavior:\nThe control becomes enabled.",
    "Actual behavior:\nThe control remained disabled.",
    "User impact:\nUsers cannot complete the workflow.",
    "Evidence:\nSee final-state.png."
  ].join("\n\n"),
  analysis: "The settled control state contradicts the documented workflow. The implementation path was not inspected, so the root cause remains unknown.",
  analysisConfidence: "medium" as const,
  url: "https://app.example.com/settings",
  severity: 5,
  reproSteps: ["Open Settings", "Observe the disabled control"],
  tags: ["worker"],
  requiresAuth: false,
  authProfileId: null
};
database.prepare("UPDATE settings SET slack_channel_id = NULL WHERE id = 1").run();
const stagedFinding = await api("/findings", {
  method: "POST",
  body: JSON.stringify({ metadata: { ...metadata, title: "Staged discovery evidence" }, uploadIds: [discoveryScreenshot.uploadId] })
}) as { id: string; publicNumber: number; artifactCount: number };
assert.equal(stagedFinding.artifactCount, 1);
const stagedFindingByNumber = await api(`/findings/${stagedFinding.publicNumber}`) as {
  id: string;
  publicNumber: number;
};
assert.equal(stagedFindingByNumber.id, stagedFinding.id);
assert.equal(stagedFindingByNumber.publicNumber, stagedFinding.publicNumber);
assert.equal(database.prepare("SELECT status FROM staged_uploads WHERE id = ?").get(discoveryScreenshot.uploadId)?.status, "consumed");
const stagedDiscoveryObject = database.prepare("SELECT object_key FROM artifacts WHERE finding_id = ?")
  .get(stagedFinding.id)?.object_key;
database.prepare("DELETE FROM findings WHERE id = ?").run(stagedFinding.id);
database.prepare("DELETE FROM ingestion_events WHERE finding_id = ?").run(stagedFinding.id);
await artifacts.delete(String(stagedDiscoveryObject));
database.prepare("UPDATE settings SET slack_channel_id = 'CWORKER' WHERE id = 1").run();
const artifactBytes = Uint8Array.from({ length: 12 * 1024 }, (_, index) => index % 251);
const inlineFiles = [{
  field: "screenshot",
  filename: "final-state.png",
  dataBase64: Buffer.from(artifactBytes).toString("base64")
}];

await assert.rejects(
  () => api("/findings", {
    method: "POST",
    body: JSON.stringify({ metadata: { ...metadata, requiresAuth: true }, inlineFiles })
  }),
  (error: unknown) => (error as { details?: string[] }).details?.[0] ===
    "metadata.authProfileId is required when metadata.requiresAuth is true."
);

const originalFetch = globalThis.fetch;
const slackRequests: Array<{ authorization: string | null; body: Record<string, unknown> }> = [];
globalThis.fetch = async (_input, init) => {
  slackRequests.push({
    authorization: new Headers(init?.headers).get("authorization"),
    body: JSON.parse(String(init?.body)) as Record<string, unknown>
  });
  return new Response(JSON.stringify({ ok: true, channel: "CWORKER", ts: "123.456" }), {
    headers: { "Content-Type": "application/json" }
  });
};
let created: { id: string; publicNumber: number; status: string };
let mutedFinding: { id: string };
try {
  created = await api("/findings", {
    method: "POST",
    body: JSON.stringify({ metadata, inlineFiles })
  }) as { id: string; publicNumber: number; status: string };
  mutedFinding = await api("/findings", {
    method: "POST",
    body: JSON.stringify({ metadata: { ...metadata, title: "Muted worker finding", notifySlack: false }, inlineFiles })
  }) as { id: string };
} finally {
  globalThis.fetch = originalFetch;
}
assert.match(created.id, /^finding_/);
assert.equal(created.status, "needs_review");
assert.equal(objects.size, 2);
assert.equal(slackRequests.length, 1);
const slackRequest = slackRequests[0];
assert.equal(slackRequest?.authorization, "Bearer xoxb-worker-test");
assert.equal(slackRequest?.body.channel, "CWORKER");
assert.match(String(slackRequest?.body.text), /Worker MCP adapter self-check/);

const detail = await api(`/findings/${created.id}`) as {
  title: string;
  analysis: string | null;
  analysisConfidence: FindingAnalysisConfidence | null;
  notifySlack: boolean | null;
  artifacts: Array<{ id: string; filename: string }>;
};
assert.equal(detail.title, metadata.title);
assert.equal(detail.analysis, metadata.analysis);
assert.equal(detail.analysisConfidence, metadata.analysisConfidence);
assert.equal(detail.notifySlack, null);
assert.deepEqual(detail.artifacts.map((artifact) => artifact.filename), ["final-state.png"]);
await assertNextOpenFindingNavigation(database, async (identifier) => await api(`/findings/${identifier}`) as {
  nextOpenFinding: { publicNumber: number; title: string } | null;
});
const list = await api("/findings") as {
  findings: Array<{
    id: string;
    publicNumber: number;
    analysis: string | null;
    analysisConfidence: FindingAnalysisConfidence | null;
  }>;
};
const listedFinding = list.findings.find((finding) => finding.id === created.id);
assert.equal(listedFinding?.publicNumber, created.publicNumber);
assert.equal(listedFinding?.analysis, null);
assert.equal(listedFinding?.analysisConfidence, null);
const mutedDetail = await api(`/findings/${mutedFinding.id}`) as { notifySlack: boolean | null };
assert.equal(mutedDetail.notifySlack, false);
const mutedObjectKey = database.prepare("SELECT object_key FROM artifacts WHERE finding_id = ?")
  .get(mutedFinding.id)?.object_key;
database.prepare("DELETE FROM findings WHERE id = ?").run(mutedFinding.id);
database.prepare("DELETE FROM ingestion_events WHERE finding_id = ?").run(mutedFinding.id);
await artifacts.delete(String(mutedObjectKey));
assert.equal(objects.size, 1);
const inProgress = await api(`/findings/${created.publicNumber}`, {
  method: "PATCH",
  body: JSON.stringify({ status: "in_progress" })
}) as { assigneeEmail: string | null; id: string; status: string };
assert.equal(inProgress.id, created.id);
assert.equal(inProgress.status, "in_progress");
assert.equal(inProgress.assigneeEmail, null, "service actors do not claim findings");
assert.equal(database.prepare("SELECT status FROM findings WHERE id = ?").get(created.id)?.status, "in_progress");
assert.deepEqual({ ...database.prepare(`SELECT kind, actor_type, actor_id, actor_name, from_value, to_value
  FROM finding_activity WHERE finding_id = ? ORDER BY created_at DESC LIMIT 1`).get(created.id) }, {
  kind: "status_changed",
  actor_type: "service",
  actor_id: "mcp-self-check",
  actor_name: "MCP self-check",
  from_value: "needs_review",
  to_value: "in_progress"
});
await api(`/findings/${created.publicNumber}`, {
  method: "PATCH",
  body: JSON.stringify({ status: "in_progress" })
});
assert.equal(
  database.prepare("SELECT COUNT(*) AS count FROM finding_activity WHERE finding_id = ? AND kind = 'status_changed'")
    .get(created.id)?.count,
  1,
  "a no-op MCP status update does not create duplicate activity"
);
  database.prepare(
    `UPDATE settings SET linear_oauth_tokens = ?, linear_workspace_id = 'workspace-1' WHERE id = 1`
  ).run(await encryptJson(bindings.BUGSPRAY_DATA_KEY, {
  accessToken: "linear-access",
  refreshToken: "linear-refresh",
    expiresAt: Date.now() + 3_600_000
  }));
  const findingSyncGitHubKey = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey
    .export({ type: "pkcs8", format: "pem" }).toString();
  bindings.GITHUB_API_URL = "https://github.finding-sync.test";
  bindings.BUGSPRAY_GITHUB_APP_ID = "123";
  bindings.BUGSPRAY_GITHUB_APP_SLUG = "bugspray-test";
  bindings.BUGSPRAY_GITHUB_APP_PRIVATE_KEY = findingSyncGitHubKey;
  database.prepare(`UPDATE settings SET github_installation_id = 123, github_repository_id = 456,
    github_repository = 'acme/widgets' WHERE id = 1`).run();
  database.prepare(`UPDATE findings SET linear_issue_id = 'issue-1', github_issue_number = 42,
    github_issue_url = 'https://github.com/acme/widgets/issues/42' WHERE id = ?`).run(created.id);
  bindings.LINEAR_API_URL = "https://linear.test/graphql";
const linearAssignmentRequests: Array<{
  query: string;
  variables?: {
    email?: string;
    id?: string;
    input?: { assigneeId?: string | null; priority?: number; stateId?: string };
  };
}> = [];
  let heldLinearAssignment: {
  assigneeId: string;
  started: () => void;
  release: Promise<void>;
  } | null = null;
  const githubIssueUpdates: Array<{
    state?: string;
    state_reason?: string;
    labels?: string[];
  }> = [];
  let githubIssueLabels = ["bug", "priority: medium"];
  const fetchBeforeLinearAssignment = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method || "GET").toUpperCase();
    if (url.origin === "https://github.finding-sync.test") {
      if (url.pathname === "/app/installations/123/access_tokens") {
        return Response.json({ token: "installation-token" }, { status: 201 });
      }
      if (url.pathname === "/repos/acme/widgets/issues/42" && method === "GET") {
        return Response.json({ labels: githubIssueLabels.map((name) => ({ name })) });
      }
      if (url.pathname.startsWith("/repos/acme/widgets/labels/")) {
        return Response.json({ name: decodeURIComponent(url.pathname.split("/").at(-1) || "") });
      }
      if (url.pathname === "/repos/acme/widgets/issues/42" && method === "PATCH") {
        const update = JSON.parse(String(init?.body)) as (typeof githubIssueUpdates)[number];
        githubIssueUpdates.push(update);
        githubIssueLabels = update.labels || githubIssueLabels;
        return Response.json({ number: 42 });
      }
      throw new Error(`Unexpected GitHub request: ${method} ${url.pathname}`);
    }
    const request = JSON.parse(String(init?.body)) as (typeof linearAssignmentRequests)[number];
  linearAssignmentRequests.push(request);
  if (request.query.includes("BugsprayLinearUser")) {
    const email = request.variables?.email || "";
    return Response.json({ data: { users: {
      nodes: [{
        id: email === "second-reviewer@example.com" ? "linear-user-second-reviewer" : "linear-user-reviewer",
        email
      }]
    } } });
  }
  if (request.query.includes("BugsprayAssignIssue")) {
    const heldAssignment = heldLinearAssignment;
    if (heldAssignment && heldAssignment.assigneeId === request.variables?.input?.assigneeId) {
      heldAssignment.started();
      await heldAssignment.release;
    }
    return Response.json(linearIssueUpdateSucceeded());
  }
  if (request.query.includes("BugsprayIssueWorkflowStates")) {
    return Response.json(linearWorkflowStates("state-backlog"));
  }
  if (request.query.includes("BugsprayUpdateIssueStatus")) return Response.json(linearIssueUpdateSucceeded());
  if (request.query.includes("BugsprayUpdateIssuePriority")) return Response.json(linearIssueUpdateSucceeded());
  return Response.json({ errors: [{ message: "Unexpected Linear request" }] }, { status: 400 });
};
try {
  const assignedByAgent = await api(`/findings/${created.id}`, {
    method: "PATCH",
    body: JSON.stringify({ assigneeEmail: "REVIEWER@example.com" })
  }) as { assigneeEmail: string };
  assert.equal(assignedByAgent.assigneeEmail, "reviewer@example.com");
  const unassignedByAgent = await api(`/findings/${created.id}`, {
    method: "PATCH",
    body: JSON.stringify({ assigneeEmail: null })
  }) as { assigneeEmail: string | null };
  assert.equal(unassignedByAgent.assigneeEmail, null);
  failNextBatch = true;
  await assert.rejects(api(`/findings/${created.id}`, {
    method: "PATCH",
    body: JSON.stringify({ assigneeEmail: "reviewer@example.com" })
  }), /Injected finding batch failure/);
  assert.equal(
    database.prepare("SELECT assignee_email FROM findings WHERE id = ?").get(created.id)?.assignee_email,
    null
  );
  assert.deepEqual(linearAssignmentRequests.at(-1)?.variables, {
    id: "issue-1",
    input: { assigneeId: null }
  }, "a failed local write restores Linear to the persisted owner");
  await api(`/findings/${created.id}`, {
    method: "PATCH",
    body: JSON.stringify({ assigneeEmail: "reviewer@example.com" })
  });
  const assigneeActivityCountBeforeRace = Number(database.prepare(
    "SELECT COUNT(*) AS count FROM finding_activity WHERE finding_id = ? AND kind = 'assignee_changed'"
  ).get(created.id)?.count || 0);
  let markHeldAssignmentStarted!: () => void;
  let releaseHeldAssignment!: () => void;
  const heldAssignmentStarted = new Promise<void>((resolve) => { markHeldAssignmentStarted = resolve; });
  const heldAssignmentRelease = new Promise<void>((resolve) => { releaseHeldAssignment = resolve; });
  heldLinearAssignment = {
    assigneeId: "linear-user-reviewer",
    started: markHeldAssignmentStarted,
    release: heldAssignmentRelease
  };
  const firstConcurrentAssignment = assert.rejects(api(`/findings/${created.id}`, {
    method: "PATCH",
    body: JSON.stringify({ assigneeEmail: "reviewer@example.com" })
  }), /changed concurrently/);
  await heldAssignmentStarted;
  const winningAssignment = await api(`/findings/${created.id}`, {
    method: "PATCH",
    body: JSON.stringify({ assigneeEmail: "second-reviewer@example.com" })
  }) as { assigneeEmail: string };
  assert.equal(winningAssignment.assigneeEmail, "second-reviewer@example.com");
  releaseHeldAssignment();
  await firstConcurrentAssignment;
  heldLinearAssignment = null;
  assert.equal(
    database.prepare("SELECT assignee_email FROM findings WHERE id = ?").get(created.id)?.assignee_email,
    "second-reviewer@example.com"
  );
  assert.deepEqual(linearAssignmentRequests.at(-1)?.variables, {
    id: "issue-1",
    input: { assigneeId: "linear-user-second-reviewer" }
  }, "a racing same-value repair leaves Linear on the persisted owner");
  assert.equal(Number(database.prepare(
    "SELECT COUNT(*) AS count FROM finding_activity WHERE finding_id = ? AND kind = 'assignee_changed'"
  ).get(created.id)?.count || 0), assigneeActivityCountBeforeRace + 1);
  assert.deepEqual({ ...database.prepare(`SELECT from_value, to_value FROM finding_activity
    WHERE finding_id = ? AND kind = 'assignee_changed' ORDER BY rowid DESC LIMIT 1`).get(created.id) }, {
    from_value: "reviewer@example.com",
    to_value: "second-reviewer@example.com"
  });
  const reviewerApi = createWorkerMcpApiRequest(
    bindings,
    undefined,
    "reviewer",
    { type: "user", id: "reviewer@example.com", email: "reviewer@example.com", name: "Review User" }
  );
  const reprioritizedByAgent = await reviewerApi(`/findings/${created.id}`, {
    method: "PATCH",
    body: JSON.stringify({ severity: 9 })
  }) as { severity: number };
  assert.equal(reprioritizedByAgent.severity, 9);
  assert.equal(linearAssignmentRequests.filter(({ query }) =>
    query.includes("BugsprayUpdateIssuePriority")
  ).at(-1)?.variables?.input?.priority, 1);
  assert.deepEqual(githubIssueUpdates.at(-1)?.labels, ["bug", "priority: critical"]);
  await reviewerApi(`/findings/${created.id}`, {
    method: "PATCH",
    body: JSON.stringify({ severity: 5 })
  });
  const claimedByRequestingUser = await reviewerApi(`/findings/${created.id}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "in_progress" })
  }) as { assigneeEmail: string; status: string };
  assert.deepEqual(
    { assigneeEmail: claimedByRequestingUser.assigneeEmail, status: claimedByRequestingUser.status },
    { assigneeEmail: "reviewer@example.com", status: "in_progress" }
  );
  assert.equal(linearAssignmentRequests.filter(({ query }) =>
    query.includes("BugsprayUpdateIssueStatus")
  ).at(-1)?.variables?.input?.stateId, "state-started");
  assert.deepEqual(githubIssueUpdates.at(-1), {
    state: "open",
    state_reason: "reopened",
    labels: ["bug", "priority: medium"]
  });
  for (const [status, stateId, stateReason, falsePositiveFeedback] of [
    ["fixed", "state-completed", "completed", undefined],
    ["dismissed", "state-canceled", "not_planned", "Expected behavior."],
    ["duplicate", "state-canceled", "not_planned", undefined],
    ["open", "state-backlog", "reopened", null]
  ] as const) {
    await reviewerApi(`/findings/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ status, ...(falsePositiveFeedback !== undefined ? { falsePositiveFeedback } : {}) })
    });
    assert.equal(linearAssignmentRequests.filter(({ query }) =>
      query.includes("BugsprayUpdateIssueStatus")
    ).at(-1)?.variables?.input?.stateId, stateId);
    assert.equal(githubIssueUpdates.at(-1)?.state, status === "open" ? "open" : "closed");
    assert.equal(githubIssueUpdates.at(-1)?.state_reason, stateReason);
  }
  failNextBatch = true;
  await assert.rejects(reviewerApi(`/findings/${created.id}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "fixed" })
  }), /Injected finding batch failure/);
  assert.equal(database.prepare("SELECT status FROM findings WHERE id = ?").get(created.id)?.status, "open");
  assert.equal(linearAssignmentRequests.filter(({ query }) =>
    query.includes("BugsprayUpdateIssueStatus")
  ).at(-1)?.variables?.input?.stateId, "state-backlog", "a failed local write restores Linear status");
  assert.equal(githubIssueUpdates.at(-1)?.state, "open", "a failed local write restores GitHub status");
} finally {
  globalThis.fetch = fetchBeforeLinearAssignment;
  delete bindings.GITHUB_API_URL;
  delete bindings.BUGSPRAY_GITHUB_APP_ID;
  delete bindings.BUGSPRAY_GITHUB_APP_SLUG;
  delete bindings.BUGSPRAY_GITHUB_APP_PRIVATE_KEY;
  database.prepare(`UPDATE settings SET github_installation_id = NULL, github_repository_id = NULL,
    github_repository = '' WHERE id = 1`).run();
}
assert.deepEqual(linearAssignmentRequests.filter(({ query }) =>
  query.includes("BugsprayAssignIssue")
).at(-1)?.variables, {
  id: "issue-1",
  input: { assigneeId: "linear-user-reviewer" }
});
database.prepare("UPDATE findings SET linear_issue_id = NULL, github_issue_number = NULL, github_issue_url = NULL WHERE id = ?")
  .run(created.id);
await assert.rejects(() => api(`/findings/${created.id}`, {
  method: "PATCH",
  body: JSON.stringify({ status: "dismissed" })
}), /dismissed with non-empty falsePositiveFeedback/);
const dismissed = await api(`/findings/${created.id}`, {
  method: "PATCH",
  body: JSON.stringify({
    status: "dismissed",
    falsePositiveFeedback: "  The reported state is expected here.  "
  })
}) as { status: string; falsePositiveFeedback: string };
assert.equal(dismissed.status, "dismissed");
assert.equal(dismissed.falsePositiveFeedback, "The reported state is expected here.");
const reopened = await api(`/findings/${created.id}`, {
  method: "PATCH",
  body: JSON.stringify({ status: "open", falsePositiveFeedback: null })
}) as { status: string; falsePositiveFeedback: string | null };
assert.equal(reopened.status, "open");
assert.equal(reopened.falsePositiveFeedback, null);
assert.equal(database.prepare("SELECT false_positive_feedback FROM findings WHERE id = ?")
  .get(created.id)?.false_positive_feedback, "The reported state is expected here.");
assert.equal(typeof database.prepare("SELECT false_positive_feedback_deleted_at FROM findings WHERE id = ?")
  .get(created.id)?.false_positive_feedback_deleted_at, "string");
const redismissed = await api(`/findings/${created.id}`, {
  method: "PATCH",
  body: JSON.stringify({ status: "dismissed", falsePositiveFeedback: "The corrected explanation." })
}) as { falsePositiveFeedback: string };
assert.equal(redismissed.falsePositiveFeedback, "The corrected explanation.");
const duplicate = await api(`/findings/${created.id}`, {
  method: "PATCH",
  body: JSON.stringify({ status: "duplicate" })
}) as { status: string };
assert.equal(duplicate.status, "duplicate");
const artifactUrl = `https://syncly.bugspray.io/api/artifacts/${detail.artifacts[0].id}`;
const authorization = { Authorization: `Bearer ${bindings.QA_SUITE_TOKEN}` };
const unauthorizedResponse = await createWorkerArtifactResponse(new Request(artifactUrl), bindings);
assert.equal(unauthorizedResponse.status, 401);
const signedDownload = createMcpArtifactDownloadUrl(
  bindings.QA_SUITE_PUBLIC_URL,
  detail.artifacts[0].id,
  bindings.QA_SUITE_TOKEN
);
assert.match(new URL(signedDownload.downloadUrl).pathname, /^\/mcp\/artifacts\//);
const signedResponse = await createWorkerArtifactResponse(new Request(signedDownload.downloadUrl), bindings);
assert.equal(signedResponse.status, 200);
assert.match(signedResponse.headers.get("Content-Disposition") || "", /attachment/);
assert.deepEqual(new Uint8Array(await signedResponse.arrayBuffer()), artifactBytes);
const signedHeadResponse = await createWorkerArtifactResponse(
  new Request(signedDownload.downloadUrl, { method: "HEAD" }),
  bindings
);
assert.equal(signedHeadResponse.status, 200);
assert.equal(signedHeadResponse.headers.get("Cache-Control"), "no-store");
assert.equal((await signedHeadResponse.arrayBuffer()).byteLength, 0);
const tamperedDownload = new URL(signedDownload.downloadUrl);
tamperedDownload.searchParams.set("signature", "tampered");
assert.equal((await createWorkerArtifactResponse(new Request(tamperedDownload), bindings)).status, 401);
const apiSignedDownload = new URL(createArtifactDownloadUrl(
  bindings.QA_SUITE_PUBLIC_URL,
  detail.artifacts[0].id,
  bindings.QA_SUITE_TOKEN
).downloadUrl);
const apiExpires = Number(apiSignedDownload.searchParams.get("expires"));
assert.equal(
  apiSignedDownload.searchParams.get("signature"),
  crypto.createHmac("sha256", bindings.QA_SUITE_TOKEN)
    .update(`${detail.artifacts[0].id}:${apiExpires}`)
    .digest("base64url")
);
const reboundDownload = new URL(apiSignedDownload);
reboundDownload.pathname = new URL(signedDownload.downloadUrl).pathname;
assert.equal((await createWorkerArtifactResponse(new Request(reboundDownload), bindings)).status, 401);
const expiredSignedDownload = createMcpArtifactDownloadUrl(
  bindings.QA_SUITE_PUBLIC_URL,
  detail.artifacts[0].id,
  bindings.QA_SUITE_TOKEN,
  Date.now() - 5 * 60 * 1000 - 1
);
assert.equal((await createWorkerArtifactResponse(new Request(expiredSignedDownload.downloadUrl), bindings)).status, 401);
const unsupportedMethodResponse = await createWorkerArtifactResponse(
  new Request(signedDownload.downloadUrl, { method: "POST" }),
  bindings
);
assert.equal(unsupportedMethodResponse.status, 405);
assert.equal(unsupportedMethodResponse.headers.get("Allow"), "GET, HEAD");
for (const pathname of [
  "/mcp/artifacts",
  "/mcp/artifacts/",
  "/mcp/artifacts/artifact/nested",
  "/mcp/artifacts/%2F",
  "/mcp/artifacts/%E0%A4%A",
  "/mcp/artifacts-extra/artifact"
]) {
  assert.equal(artifactDownloadTarget(pathname), null);
}
assert.deepEqual(artifactDownloadTarget("/mcp/artifacts/artifact%20encoded"), {
  artifactId: "artifact encoded",
  pathPrefix: "/mcp/artifacts"
});
assert.equal(isMcpArtifactDownloadPath("/mcp/artifacts"), true);
assert.equal(isMcpArtifactDownloadPath("/mcp/artifacts/%E0%A4%A"), true);
assert.equal(isMcpArtifactDownloadPath("/mcp/artifacts-extra/artifact"), false);
const malformedPathResponse = await createWorkerArtifactResponse(new Request(
  `${bindings.QA_SUITE_PUBLIC_URL}/mcp/artifacts/%E0%A4%A`,
  { headers: authorization }
), bindings);
assert.equal(malformedPathResponse.status, 400);
const fullResponse = await createWorkerArtifactResponse(new Request(artifactUrl, { headers: authorization }), bindings);
assert.equal(fullResponse.status, 200);
assert.deepEqual(new Uint8Array(await fullResponse.arrayBuffer()), artifactBytes);
database.prepare("UPDATE artifacts SET kind = 'video', filename = 'legacy.webm', mime_type = 'application/octet-stream' WHERE id = ?")
  .run(detail.artifacts[0].id);
const legacyVideoResponse = await createWorkerArtifactResponse(new Request(artifactUrl, { headers: authorization }), bindings);
assert.equal(legacyVideoResponse.headers.get("Content-Type"), "video/webm");
const rangeResponse = await createWorkerArtifactResponse(new Request(artifactUrl, {
  headers: { ...authorization, Range: "bytes=4090-8199" }
}), bindings);
assert.equal(rangeResponse.status, 206);
assert.equal(rangeResponse.headers.get("Content-Range"), `bytes 4090-8199/${artifactBytes.length}`);
assert.deepEqual(new Uint8Array(await rangeResponse.arrayBuffer()), artifactBytes.slice(4090, 8200));
const originalConsoleError = console.error;
const originalGetArtifact = artifacts.get;
let loggedArtifactError: Record<string, unknown> | undefined;
console.error = (message) => { loggedArtifactError = message as Record<string, unknown>; };
artifacts.get = async () => { throw new Error("R2 unavailable"); };
try {
  const failedResponse = await createWorkerArtifactResponse(new Request(artifactUrl, { headers: authorization }), bindings);
  assert.equal(failedResponse.status, 500);
  assert.deepEqual(await failedResponse.json(), { error: "Bugspray could not load this artifact." });
  assert.equal(loggedArtifactError?.event, "http_request_failed");
  assert.equal((loggedArtifactError?.error as { message?: string })?.message, "R2 unavailable");
} finally {
  artifacts.get = originalGetArtifact;
  console.error = originalConsoleError;
}
const search = await api("/findings?q=worker") as { findings: Array<{ id: string }> };
assert.deepEqual(search.findings.map((finding) => finding.id), [created.id]);
database.prepare(`INSERT INTO findings
  (id, title, description, url, tags, severity, status, repro_steps, created_at, updated_at)
  VALUES
    ('finding_search_exact', 'Account Emails exposes unassociated threads', '', '', '["duplicate"]', 5, 'open', '[]', '2026-01-01', '2026-01-01'),
    ('finding_search_reordered', 'Emails exposes', 'unassociated threads', 'https://example.test/Account', '["duplicate"]', 5, 'open', '[]', '2026-01-02', '2026-01-02'),
    ('finding_search_nine', 'one two three four five six seven eight nine', '', '', '[]', 5, 'open', '[]', '2026-01-03', '2026-01-03')`).run();
const reorderedSearch = await api(`/findings?${new URLSearchParams({ q: "unassociated Emails Account duplicate" })}`) as {
  findings: Array<{ id: string }>;
};
assert.deepEqual(
  new Set(reorderedSearch.findings.map(({ id }) => id)),
  new Set(["finding_search_exact", "finding_search_reordered"])
);
const exactPhraseFirst = await api(`/findings?${new URLSearchParams({ q: "Account Emails exposes" })}`) as {
  findings: Array<{ id: string }>;
};
assert.deepEqual(
  exactPhraseFirst.findings.map(({ id }) => id),
  ["finding_search_exact", "finding_search_reordered"]
);
const nineWordExactSearch = await api(`/findings?${new URLSearchParams({
  q: "one two three four five six seven eight nine"
})}`) as { findings: Array<{ id: string }> };
assert.deepEqual(nineWordExactSearch.findings.map(({ id }) => id), ["finding_search_nine"]);
const bindBoundarySearch = new URLSearchParams({
  q: "a b c d e f g h",
  status: "open",
  minSeverity: "0",
  maxSeverity: "10",
  lastRepro: "reproduced",
  page: "1"
});
for (let index = 0; index < 50; index += 1) {
  bindBoundarySearch.append("includeTag", `include-${index}`);
  bindBoundarySearch.append("excludeTag", `exclude-${index}`);
}
const bindBoundaryResult = await api(`/findings?${bindBoundarySearch}`) as { findings: Array<{ id: string }> };
assert.deepEqual(bindBoundaryResult.findings, []);
database.prepare("DELETE FROM findings WHERE id LIKE 'finding_search_%'").run();
const createdStatus = await api(`/findings/${created.publicNumber}?view=status`) as Record<string, unknown>;
assert.equal(createdStatus.id, created.id);
assert.equal(createdStatus.publicNumber, created.publicNumber);
assert.equal(createdStatus.reproValidationStatus, "not_required");
assert.equal("artifacts" in createdStatus, false);
assert.equal("reproRuns" in createdStatus, false);
assert.equal("description" in createdStatus, false);
await assert.rejects(() => api(`/findings/${created.id}?view=history`), /view must be "full" or "status"/);
database.prepare(`INSERT INTO findings
  (id, title, description, severity, status, repro_steps, created_at, updated_at)
  VALUES ('finding_legacy', 'Legacy worker finding', '', 5, 'open', '[]', '2026-01-01', '2026-01-01')`).run();
const legacyWorkerDetail = await api("/findings/finding_legacy") as {
  analysis: string | null;
  analysisConfidence: FindingAnalysisConfidence | null;
};
assert.equal(legacyWorkerDetail.analysis, null);
assert.equal(legacyWorkerDetail.analysisConfidence, null);
const workerInitialList = await api("/findings") as {
  findings: Array<{
    id: string;
    analysis: string | null;
    analysisConfidence: FindingAnalysisConfidence | null;
  }>;
};
const listedLegacyWorkerFinding = workerInitialList.findings.find((finding) => finding.id === "finding_legacy");
assert.equal(listedLegacyWorkerFinding?.analysis, null);
assert.equal(listedLegacyWorkerFinding?.analysisConfidence, null);
const insertPageFinding = database.prepare(`INSERT INTO findings
  (id, title, description, severity, status, repro_steps, created_at, updated_at)
  VALUES (?, ?, '', 5, 'open', '[]', ?, ?)`);
for (let index = 0; index < 51; index += 1) {
  const timestamp = `2025-01-01T00:00:${String(index).padStart(2, "0")}Z`;
  insertPageFinding.run(`finding_page_${index}`, `Pagination finding ${index}`, timestamp, timestamp);
}
const workerFirstPage = await api("/findings?page=1") as {
  findings: Array<{ id: string }>;
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
};
const workerSecondPage = await api("/findings?page=2") as typeof workerFirstPage;
assert.deepEqual(workerFirstPage.pagination, {
  page: 1,
  pageSize: 50,
  total: workerInitialList.findings.length + 51,
  totalPages: Math.ceil((workerInitialList.findings.length + 51) / 50)
});
assert.equal(workerFirstPage.findings.length, 50);
assert.equal(workerSecondPage.findings.length, workerFirstPage.pagination.total - 50);
await assert.rejects(() => api("/findings?page=0"), /page must be a positive integer/);
await assert.rejects(
  () => api(`/findings?${new URLSearchParams({ q: "workflow conversation not found no longer accessible" })}`),
  /Search query is too long/
);
database.prepare("DELETE FROM findings WHERE id LIKE 'finding_page_%'").run();
database.prepare(`INSERT INTO findings
  (id, title, description, severity, status, repro_steps, created_at, updated_at)
  VALUES ('finding_sort_older', 'Older repro', '', 5, 'open', '[]', '2026-01-02', '2026-01-02')`).run();
database.prepare(`INSERT INTO findings
  (id, title, description, severity, status, repro_steps, created_at, updated_at)
  VALUES ('finding_sort_never', 'Never reproduced', '', 5, 'open', '[]', '2026-01-03', '2026-01-03')`).run();
database.prepare(`INSERT INTO findings
  (id, title, description, severity, status, repro_steps, created_at, updated_at)
  VALUES ('finding_updated_older', 'Updated sort sample', '', 5, 'open', '[]', '2026-01-05', '2026-02-01')`).run();
database.prepare(`INSERT INTO findings
  (id, title, description, severity, status, repro_steps, created_at, updated_at)
  VALUES ('finding_updated_newer', 'Updated sort sample', '', 5, 'open', '[]', '2026-01-04', '2026-03-01')`).run();
seedSeverityFilterFindings(database);
database.prepare(`INSERT INTO repro_runs (id, finding_id, started_at)
  VALUES ('repro_sort_older', 'finding_sort_older', '2026-02-01')`).run();
database.prepare(`INSERT INTO repro_runs (id, finding_id, started_at)
  VALUES ('repro_sort_newer', ?, '2026-03-01')`).run(created.id);
database.prepare("UPDATE findings SET last_repro_run_id = 'repro_sort_older' WHERE id = 'finding_sort_older'").run();
database.prepare("UPDATE findings SET last_repro_run_id = 'repro_sort_newer' WHERE id = ?").run(created.id);
const newestRepros = await api("/findings?sort=lastRepro&direction=desc") as { findings: Array<{ id: string; latestReproAt: string | null; latestRunnerStatus: string | null }> };
const oldestRepros = await api("/findings?sort=lastRepro&direction=asc") as { findings: Array<{ id: string; latestReproAt: string | null }> };
assert.deepEqual(newestRepros.findings.slice(0, 2).map(({ id }) => id), [created.id, "finding_sort_older"]);
assert.deepEqual(oldestRepros.findings.slice(0, 2).map(({ id }) => id), ["finding_sort_older", created.id]);
assert.equal(newestRepros.findings[0].latestReproAt, "2026-03-01");
assert.equal(newestRepros.findings[0].latestRunnerStatus, "queued");
assert.ok(oldestRepros.findings.findIndex(({ id }) => id === "finding_sort_never") > 1, "findings without repros stay last");
const recentlyUpdated = await api("/findings?q=Updated%20sort%20sample&sort=updatedAt&direction=desc") as {
  findings: Array<{ id: string }>;
};
assert.deepEqual(recentlyUpdated.findings.map(({ id }) => id), ["finding_updated_newer", "finding_updated_older"]);
const filteredPage = await api("/findings?page=1&severityLevel=Medium&includeTag=worker&lastRepro=queued") as {
  findings: Array<{ id: string }>;
  pagination: { total: number };
};
assert.deepEqual(filteredPage.findings.map(({ id }) => id), [created.id]);
assert.equal(filteredPage.pagination.total, 1);
await assertSeverityFilters((params) => api(`/findings?${params}`) as Promise<{ findings: Array<{ id: string }> }>);
const stats = await api("/ingestion-stats") as { successes: number; errors: number };
assert.deepEqual({ successes: stats.successes, errors: stats.errors }, { successes: 1, errors: 1 });

await assert.rejects(() => api("/findings", {
  method: "POST",
  body: JSON.stringify({ metadata: { ...metadata, title: "" }, inlineFiles })
}), /finding schema/);
assert.equal(objects.size, 1, "a rejected submission should remove its uploaded R2 object");
const statsAfterFailure = await api("/ingestion-stats") as { successes: number; errors: number };
assert.deepEqual({ successes: statsAfterFailure.successes, errors: statsAfterFailure.errors }, { successes: 1, errors: 2 });

const validationMetadata = {
  ...metadata,
  title: "Validation-gated worker finding",
  reproValidationRequired: true
};
const validValidationScript = `import { expect, test } from "@playwright/test";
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
    const bugVisible = await bug.isVisible();
    const healthyVisible = await healthy.isVisible();
    if (bugVisible) {
      writeFileSync(resultPath, JSON.stringify({ outcome: "reproduced" }));
    } else if (healthyVisible) {
      writeFileSync(resultPath, JSON.stringify({ outcome: "not_reproduced" }));
    }
  });
});`;
const validationFiles = [
  {
    field: "reproScript",
    filename: "first-attempt.spec.ts",
    dataBase64: Buffer.from(validValidationScript).toString("base64")
  }
];
await assert.rejects(() => api("/findings", {
  method: "POST",
  body: JSON.stringify({ metadata: validationMetadata, inlineFiles: [...inlineFiles, ...validationFiles] })
}), /cannot include video or screenshot uploads/);
const queuedBeforeValidation = queuedJobs.length;
await assert.rejects(() => api("/findings", {
  method: "POST",
  body: JSON.stringify({
    metadata: { ...validationMetadata, title: "Rejected static repro" },
    inlineFiles: [{
      ...validationFiles[0],
      dataBase64: Buffer.from("await page.waitForTimeout(2_000)").toString("base64")
    }]
  })
}), /failed deterministic preflight/);
assert.equal(queuedJobs.length, queuedBeforeValidation);
assert.equal(objects.size, 1, "a static repro rejection should remove its uploaded R2 object");
database.prepare("UPDATE settings SET slack_channel_id = NULL WHERE id = 1").run();
const directScriptFinding = await api("/findings", {
  method: "POST",
  body: JSON.stringify({
    metadata: { ...metadata, title: "Direct finding with canonical repro" },
    inlineFiles: [...inlineFiles, {
      field: "reproScript",
      filename: "direct-repro.spec.ts",
      dataBase64: Buffer.from(validValidationScript).toString("base64")
    }]
  })
}) as { id: string };
const directScriptArtifactId = database.prepare(`SELECT id FROM artifacts
  WHERE finding_id = ? AND kind = 'repro_script'`).get(directScriptFinding.id)?.id;
assert.equal(database.prepare("SELECT active_repro_script_artifact_id FROM findings WHERE id = ?")
  .get(directScriptFinding.id)?.active_repro_script_artifact_id, directScriptArtifactId);
database.prepare("UPDATE settings SET slack_channel_id = 'CWORKER' WHERE id = 1").run();
const validationDraft = await api("/findings", {
  method: "POST",
  body: JSON.stringify({ metadata: validationMetadata, inlineFiles: validationFiles })
}) as { id: string; publicNumber: number; reproValidationStatus: string; reproRunId: string };
assert.equal(validationDraft.reproValidationStatus, "pending");
assert.equal(queuedJobs.length, queuedBeforeValidation + 1);
const hiddenDrafts = await api("/findings?q=validation-gated") as { findings: Array<{ id: string }> };
assert.deepEqual(hiddenDrafts.findings, []);
const searchableDrafts = await api("/findings?q=validation-gated&includeValidationDrafts=true") as {
  findings: Array<{ id: string }>;
};
assert.deepEqual(searchableDrafts.findings.map(({ id }) => id), [validationDraft.id]);
const firstRun = database.prepare("SELECT * FROM repro_runs WHERE id = ?").get(validationDraft.reproRunId) as Record<string, unknown>;
assert.equal(firstRun.validation_attempt, 1);
assert.equal(firstRun.platform_retry, 0);
assert.equal(firstRun.validation_purpose, "submission");
assert.equal(firstRun.validation_expected_outcome, "reproduced");
assert.ok(firstRun.repro_script_artifact_id);
assert.equal(database.prepare("SELECT active_repro_script_artifact_id FROM findings WHERE id = ?")
  .get(validationDraft.id)?.active_repro_script_artifact_id, null);
database.prepare("UPDATE repro_runs SET outcome = 'inconclusive' WHERE id = ?").run(validationDraft.reproRunId);
await completeWorkerReproValidation(bindings, firstRun, "inconclusive");
assert.equal(database.prepare("SELECT repro_validation_status FROM findings WHERE id = ?").get(validationDraft.id)?.repro_validation_status, "action_required");

let confirmationIndex = 0;
async function completeValidationConfirmation(sourceRun: Record<string, unknown>, outcome: "reproduced" | "not_reproduced") {
  const sourceRunId = String(sourceRun.id);
  const confirmation = database.prepare(`SELECT * FROM repro_runs
    WHERE finding_id = ? AND repro_script_artifact_id = ? AND validation_attempt = ?
      AND validation_purpose = ? AND id != ? AND runner_status = 'queued'
    ORDER BY rowid DESC LIMIT 1`).get(
    String(sourceRun.finding_id),
    String(sourceRun.repro_script_artifact_id),
    Number(sourceRun.validation_attempt),
    String(sourceRun.validation_purpose),
    sourceRunId
  ) as Record<string, unknown>;
  assert.ok(confirmation?.id, "a successful first validation must queue a confirmation run");
  assert.equal(confirmation.platform_retry, 0);
  const confirmationId = String(confirmation.id);
  confirmationIndex += 1;
  const artifactId = `artifact_validation_confirmation_${confirmationIndex}`;
  const objectKey = `runs/validation-confirmation-${confirmationIndex}/video.webm`;
  database.prepare(`INSERT INTO artifacts
    (id, repro_run_id, kind, filename, mime_type, size_bytes, object_key, created_at)
    VALUES (?, ?, 'video', 'video.webm', 'video/webm', 1, ?, ?)`
  ).run(artifactId, confirmationId, objectKey, new Date().toISOString());
  await artifacts.put(objectKey, Uint8Array.of(1));
  const sourceSummary = database.prepare("SELECT summary FROM repro_runs WHERE id = ?").get(sourceRunId)?.summary;
  database.prepare(`UPDATE repro_runs
    SET outcome = ?, summary = ?, runner_status = 'finished', finished_at = ? WHERE id = ?`
  ).run(outcome, sourceSummary ? String(sourceSummary) : null, new Date().toISOString(), confirmationId);
  const deduped = Boolean(sourceRun.validation_purpose);
  if (deduped) {
    database.prepare("DELETE FROM artifacts WHERE id = ?").run(artifactId);
    await artifacts.delete(objectKey);
  }
  await completeWorkerReproValidation(bindings, confirmation, outcome, null, deduped || undefined);
  if (deduped) {
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM artifacts WHERE repro_run_id = ? AND kind = 'video'")
      .get(confirmationId)?.count, 0);
    assert.equal(objects.has(objectKey), false);
  }
  return confirmation;
}

const revised = await api(`/findings/${validationDraft.id}/repro-validation`, {
  method: "POST",
  body: JSON.stringify({
    reproScript: {
      filename: "second-attempt.spec.ts",
      dataBase64: Buffer.from(validValidationScript).toString("base64")
    }
  })
}) as { reproRunId: string; validationAttempt: number; reproValidationStatus: string };
assert.equal(revised.validationAttempt, 2);
assert.equal(revised.reproValidationStatus, "pending");
assert.equal(queuedJobs.length, queuedBeforeValidation + 2);
const secondRun = database.prepare("SELECT * FROM repro_runs WHERE id = ?").get(revised.reproRunId) as Record<string, unknown>;
assert.notEqual(secondRun.repro_script_artifact_id, firstRun.repro_script_artifact_id);
database.prepare(`INSERT INTO artifacts
  (id, repro_run_id, kind, filename, mime_type, size_bytes, object_key, created_at)
  VALUES ('artifact_validation_video', ?, 'video', 'video.webm', 'video/webm', 1, 'runs/validation/video.webm', ?)`
).run(revised.reproRunId, new Date().toISOString());
await artifacts.put("runs/validation/video.webm", Uint8Array.of(1));
database.prepare("UPDATE repro_runs SET outcome = 'reproduced', summary = ? WHERE id = ?")
  .run("The agent chat reply completed successfully.", revised.reproRunId);
const validationSlackRequests: Array<{ url: string; body: string }> = [];
const validationLinearStatusRequests: Array<{ query: string; variables?: { input?: { stateId?: string } } }> = [];
database.prepare(`UPDATE findings
  SET linear_issue_id = 'issue-validation', linear_issue_identifier = 'BUG-VALIDATION',
      linear_issue_url = 'https://linear.test/BUG-VALIDATION'
  WHERE id = ?`).run(validationDraft.id);
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url === bindings.LINEAR_API_URL) {
    const request = JSON.parse(String(init?.body)) as (typeof validationLinearStatusRequests)[number];
    validationLinearStatusRequests.push(request);
    if (request.query.includes("BugsprayIssueWorkflowStates")) {
      return Response.json(linearWorkflowStates("state-started"));
    }
    if (request.query.includes("BugsprayUpdateIssueStatus")) {
      return Response.json(linearIssueUpdateSucceeded());
    }
    return Response.json({ errors: [{ message: "Unexpected Linear request" }] }, { status: 400 });
  }
  const body = await new Response(init?.body).text();
  validationSlackRequests.push({ url, body });
  if (url.endsWith("/files.getUploadURLExternal")) {
    return new Response(JSON.stringify({
      ok: true,
      upload_url: "https://files.slack.test/upload/v1/video",
      file_id: "FVALIDATION"
    }), { headers: { "Content-Type": "application/json" } });
  }
  if (url === "https://files.slack.test/upload/v1/video") return new Response("OK");
  return new Response(JSON.stringify({ ok: true, files: [{ id: "FVALIDATION" }] }), {
    headers: { "Content-Type": "application/json" }
  });
};
try {
  await completeWorkerReproValidation(bindings, secondRun, "reproduced");
  assert.equal(database.prepare("SELECT repro_validation_status FROM findings WHERE id = ?")
    .get(validationDraft.id)?.repro_validation_status, "pending");
  await completeValidationConfirmation(secondRun, "reproduced");
} finally {
  globalThis.fetch = originalFetch;
  database.prepare(`UPDATE findings
    SET linear_issue_id = NULL, linear_issue_identifier = NULL, linear_issue_url = NULL
    WHERE id = ?`).run(validationDraft.id);
}
assert.match(validationSlackRequests[0]?.body || "", /filename=video.webm&length=1/);
assert.equal(validationSlackRequests[1]?.body, String.fromCharCode(1));
assert.match(validationSlackRequests[2]?.body || "", /"channel_id":"CWORKER"/);
assert.match(validationSlackRequests[2]?.body || "", /Repro summary: The agent chat reply completed successfully\./);
assert.equal(validationLinearStatusRequests.filter(({ query }) =>
  query.includes("BugsprayUpdateIssueStatus")
).at(-1)?.variables?.input?.stateId, "state-backlog");
assert.equal(database.prepare("SELECT repro_validation_status FROM findings WHERE id = ?").get(validationDraft.id)?.repro_validation_status, "passed");
assert.equal(database.prepare("SELECT active_repro_script_artifact_id FROM findings WHERE id = ?")
  .get(validationDraft.id)?.active_repro_script_artifact_id, secondRun.repro_script_artifact_id);
const published = await api("/findings?q=validation-gated") as { findings: Array<{ id: string }> };
assert.deepEqual(published.findings.map(({ id }) => id), [validationDraft.id]);

const platformDraft = await api("/findings", {
  method: "POST",
  body: JSON.stringify({
    metadata: { ...validationMetadata, title: "Platform retry worker finding" },
    inlineFiles: validationFiles
  })
}) as { id: string; publicNumber: number; reproRunId: string };
const failedFirstRun = database.prepare("SELECT * FROM repro_runs WHERE id = ?").get(platformDraft.reproRunId) as Record<string, unknown>;
database.prepare("UPDATE repro_runs SET outcome = 'failed_to_run' WHERE id = ?").run(platformDraft.reproRunId);
await completeWorkerReproValidation(bindings, failedFirstRun, "failed_to_run");
const retriedRun = database.prepare(
  "SELECT * FROM repro_runs WHERE finding_id = ? AND platform_retry = 1"
).get(platformDraft.id) as Record<string, unknown>;
assert.equal(retriedRun.validation_attempt, 1);
assert.equal(retriedRun.repro_script_artifact_id, failedFirstRun.repro_script_artifact_id);
database.prepare("UPDATE repro_runs SET outcome = 'failed_to_run' WHERE id = ?").run(String(retriedRun.id));
await completeWorkerReproValidation(bindings, retriedRun, "failed_to_run");
assert.equal(database.prepare("SELECT repro_validation_status FROM findings WHERE id = ?").get(platformDraft.id)?.repro_validation_status, "platform_error");

const recoveredPlatformDraft = await api(`/findings/${platformDraft.id}/repro-validation`, {
  method: "POST",
  body: JSON.stringify({})
}) as { reproRunId: string; validationAttempt: number; reproValidationStatus: string };
assert.equal(recoveredPlatformDraft.validationAttempt, 1);
assert.equal(recoveredPlatformDraft.reproValidationStatus, "pending");
const recoveredPlatformRun = database.prepare("SELECT * FROM repro_runs WHERE id = ?")
  .get(recoveredPlatformDraft.reproRunId) as Record<string, unknown>;
assert.equal(recoveredPlatformRun.platform_retry, 1);
assert.equal(recoveredPlatformRun.repro_script_artifact_id, failedFirstRun.repro_script_artifact_id);
database.prepare("UPDATE repro_runs SET outcome = 'failed_to_run' WHERE id = ?")
  .run(recoveredPlatformDraft.reproRunId);
await completeWorkerReproValidation(bindings, recoveredPlatformRun, "failed_to_run");
assert.equal(database.prepare("SELECT repro_validation_status FROM findings WHERE id = ?")
  .get(platformDraft.id)?.repro_validation_status, "platform_error");

const readinessDraft = await api("/findings", {
  method: "POST",
  body: JSON.stringify({
    metadata: { ...validationMetadata, title: "Readiness retry worker finding" },
    inlineFiles: validationFiles
  })
}) as { id: string; reproRunId: string };
const readinessFirstRun = database.prepare("SELECT * FROM repro_runs WHERE id = ?")
  .get(readinessDraft.reproRunId) as Record<string, unknown>;
const readinessError = "page.reload: Timeout 30000ms exceeded.";
database.prepare("UPDATE repro_runs SET outcome = 'inconclusive', error = ? WHERE id = ?")
  .run(readinessError, readinessDraft.reproRunId);
await completeWorkerReproValidation(bindings, readinessFirstRun, "inconclusive", readinessError);
const readinessRetriedRun = database.prepare(
  "SELECT * FROM repro_runs WHERE finding_id = ? AND platform_retry = 1"
).get(readinessDraft.id) as Record<string, unknown>;
assert.equal(readinessRetriedRun.validation_attempt, 1);
assert.equal(queuedJobDelays.at(-1), 120);
assert.equal(
  Date.parse(String(readinessRetriedRun.retry_at)) - Date.parse(String(readinessRetriedRun.started_at)),
  120_000
);
database.prepare(`INSERT INTO artifacts
  (id, repro_run_id, kind, filename, mime_type, size_bytes, object_key, created_at)
  VALUES ('artifact_readiness_retry_video', ?, 'video', 'video.webm', 'video/webm', 1, 'runs/readiness/video.webm', ?)`
).run(String(readinessRetriedRun.id), new Date().toISOString());
database.prepare("UPDATE repro_runs SET outcome = 'reproduced' WHERE id = ?").run(String(readinessRetriedRun.id));
globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, channel: "CWORKER", ts: "567.890" }), {
  headers: { "Content-Type": "application/json" }
});
try {
  await completeWorkerReproValidation(bindings, readinessRetriedRun, "reproduced");
  await completeValidationConfirmation(readinessRetriedRun, "reproduced");
} finally {
  globalThis.fetch = originalFetch;
}
assert.equal(database.prepare("SELECT repro_validation_status FROM findings WHERE id = ?")
  .get(readinessDraft.id)?.repro_validation_status, "passed");
const validationStats = await api("/ingestion-stats") as {
  reproValidation: { findings: number; agentRetries: number; secondAttemptReproduced: number; platformRetries: number; platformErrors: number };
};
assert.deepEqual(validationStats.reproValidation, {
  findings: 3,
  firstAttemptReproduced: 1,
  firstAttemptActionRequired: 1,
  agentRetries: 1,
  secondAttemptReproduced: 1,
  platformRetries: 3,
  platformErrors: 1
});
assert.deepEqual(await api(`/findings/${platformDraft.publicNumber}/validation-draft`, { method: "DELETE" }), {
  id: platformDraft.id,
  withdrawn: true
});
assert.ok(database.prepare("SELECT archived_at FROM findings WHERE id = ?").get(platformDraft.id)?.archived_at);
await assert.rejects(
  () => api(`/findings/${validationDraft.id}/validation-draft`, { method: "DELETE" }),
  /Only an action_required or platform_error validation draft/
);

const cleanupDriftDraft = await api("/findings", {
  method: "POST",
  body: JSON.stringify({
    metadata: { ...validationMetadata, title: "Cleanup drift validation finding" },
    inlineFiles: validationFiles
  })
}) as { id: string; reproRunId: string };
database.prepare(`INSERT INTO artifacts
  (id, repro_run_id, kind, filename, mime_type, size_bytes, object_key, created_at)
  VALUES ('artifact_cleanup_drift_first_video', ?, 'video', 'video.webm', 'video/webm', 1,
          'runs/cleanup-drift-first/video.webm', ?)`
).run(cleanupDriftDraft.reproRunId, new Date().toISOString());
database.prepare("UPDATE repro_runs SET outcome = 'reproduced' WHERE id = ?").run(cleanupDriftDraft.reproRunId);
const cleanupDriftFirstRun = database.prepare("SELECT * FROM repro_runs WHERE id = ?")
  .get(cleanupDriftDraft.reproRunId) as Record<string, unknown>;
await completeWorkerReproValidation(bindings, cleanupDriftFirstRun, "reproduced");
assert.equal(database.prepare("SELECT repro_validation_status FROM findings WHERE id = ?")
  .get(cleanupDriftDraft.id)?.repro_validation_status, "pending");
const cleanupDriftConfirmation = database.prepare(`SELECT * FROM repro_runs
  WHERE finding_id = ? AND id != ? AND validation_attempt = 1 AND platform_retry = 0
  ORDER BY rowid DESC LIMIT 1`).get(cleanupDriftDraft.id, cleanupDriftDraft.reproRunId) as Record<string, unknown>;
database.prepare(`UPDATE repro_runs
  SET outcome = 'inconclusive', runner_status = 'finished', finished_at = ? WHERE id = ?`
).run(new Date().toISOString(), String(cleanupDriftConfirmation.id));
await completeWorkerReproValidation(bindings, cleanupDriftConfirmation, "inconclusive");
assert.equal(database.prepare("SELECT repro_validation_status FROM findings WHERE id = ?")
  .get(cleanupDriftDraft.id)?.repro_validation_status, "action_required");

const missingVideoDraft = await api("/findings", {
  method: "POST",
  body: JSON.stringify({
    metadata: { ...validationMetadata, title: "Missing validation video finding" },
    inlineFiles: validationFiles
  })
}) as { id: string; reproRunId: string };
const missingVideoRun = database.prepare("SELECT * FROM repro_runs WHERE id = ?").get(missingVideoDraft.reproRunId) as Record<string, unknown>;
database.prepare("UPDATE repro_runs SET outcome = 'reproduced' WHERE id = ?").run(missingVideoDraft.reproRunId);
await completeWorkerReproValidation(bindings, missingVideoRun, "reproduced");
assert.equal(database.prepare("SELECT repro_validation_status FROM findings WHERE id = ?").get(missingVideoDraft.id)?.repro_validation_status, "action_required");
assert.deepEqual({ ...database.prepare("SELECT outcome, summary, error FROM repro_runs WHERE id = ?").get(missingVideoDraft.reproRunId) }, {
  outcome: "inconclusive",
  summary: "Validation did not produce a video.",
  error: "A reproduced validation must include a non-empty video artifact."
});

const originalActiveScriptId = String(database.prepare(
  "SELECT active_repro_script_artifact_id FROM findings WHERE id = ?"
).get(validationDraft.id)?.active_repro_script_artifact_id);
const originalLastReproRunId = String(database.prepare(
  "SELECT last_repro_run_id FROM findings WHERE id = ?"
).get(validationDraft.id)?.last_repro_run_id);
const replacement = await api(`/findings/${validationDraft.publicNumber}/repro-script`, {
  method: "POST",
  body: JSON.stringify({
    reproScript: {
      filename: "replacement-inconclusive.spec.ts",
      dataBase64: Buffer.from(validValidationScript).toString("base64")
    }
  })
}) as { reproRunId: string; candidateReproScriptArtifactId: string; expectedOutcome: string; reproReplacementStatus: string };
assert.equal(replacement.expectedOutcome, "reproduced");
assert.equal(replacement.reproReplacementStatus, "pending");
assert.deepEqual({ ...database.prepare(`SELECT actor, action, target, status FROM audit_events
  WHERE action = 'REPLACE_REPRO_SCRIPT' ORDER BY created_at DESC LIMIT 1`).get() }, {
  actor: "mcp-agent",
  action: "REPLACE_REPRO_SCRIPT",
  target: `/api/findings/${validationDraft.id}`,
  status: 202
});
assert.equal(database.prepare("SELECT active_repro_script_artifact_id FROM findings WHERE id = ?")
  .get(validationDraft.id)?.active_repro_script_artifact_id, originalActiveScriptId);
assert.equal(database.prepare("SELECT last_repro_run_id FROM findings WHERE id = ?")
  .get(validationDraft.id)?.last_repro_run_id, originalLastReproRunId);
assert.deepEqual({ ...database.prepare(`SELECT validation_attempt, validation_purpose, validation_expected_outcome,
  repro_script_artifact_id FROM repro_runs WHERE id = ?`).get(replacement.reproRunId) }, {
  validation_attempt: 1,
  validation_purpose: "replacement",
  validation_expected_outcome: "reproduced",
  repro_script_artifact_id: replacement.candidateReproScriptArtifactId
});
await assert.rejects(() => api(`/findings/${validationDraft.id}/repro-script`, {
  method: "POST",
  body: JSON.stringify({
    reproScript: {
      filename: "replacement-concurrent.spec.ts",
      dataBase64: Buffer.from(validValidationScript).toString("base64")
    }
  })
}), /already pending/);
database.prepare(`UPDATE repro_runs SET finished_at = ?, runner_status = 'finished', outcome = 'reproduced'
  WHERE id = ?`).run(new Date().toISOString(), replacement.reproRunId);
await completeWorkerReproValidation(
  bindings,
  database.prepare("SELECT * FROM repro_runs WHERE id = ?").get(replacement.reproRunId) as Record<string, unknown>,
  "reproduced"
);
assert.equal(database.prepare("SELECT outcome FROM repro_runs WHERE id = ?")
  .get(replacement.reproRunId)?.outcome, "inconclusive");
const inconclusiveReplacementDetail = await api(`/findings/${validationDraft.id}?view=status`) as {
  activeReproScriptArtifactId: string;
  reproReplacementStatus: string;
};
assert.equal(inconclusiveReplacementDetail.activeReproScriptArtifactId, originalActiveScriptId);
assert.equal(inconclusiveReplacementDetail.reproReplacementStatus, "rejected");

const promotedReplacement = await api(`/findings/${validationDraft.id}/repro-script`, {
  method: "POST",
  body: JSON.stringify({
    reproScript: {
      filename: "replacement-promoted.spec.ts",
      dataBase64: Buffer.from(validValidationScript).toString("base64")
    }
  })
}) as { reproRunId: string; candidateReproScriptArtifactId: string };
database.prepare(`INSERT INTO artifacts
  (id, repro_run_id, kind, filename, mime_type, size_bytes, object_key, created_at)
  VALUES ('artifact_replacement_video', ?, 'video', 'video.webm', 'video/webm', 1,
          'runs/replacement/video.webm', ?)`
).run(promotedReplacement.reproRunId, new Date().toISOString());
database.prepare(`UPDATE repro_runs SET finished_at = ?, runner_status = 'finished', outcome = 'reproduced'
  WHERE id = ?`).run(new Date().toISOString(), promotedReplacement.reproRunId);
const promotedRun = database.prepare("SELECT * FROM repro_runs WHERE id = ?")
  .get(promotedReplacement.reproRunId) as Record<string, unknown>;
await completeWorkerReproValidation(bindings, promotedRun, "reproduced");
assert.equal(database.prepare("SELECT last_repro_run_id FROM findings WHERE id = ?")
  .get(validationDraft.id)?.last_repro_run_id, originalLastReproRunId);
const promotedConfirmation = await completeValidationConfirmation(promotedRun, "reproduced");
const promotedDetail = await api(`/findings/${validationDraft.id}`) as {
  activeReproScriptArtifactId: string;
  reproReplacementStatus: string;
  status: string;
};
assert.equal(promotedDetail.activeReproScriptArtifactId, promotedReplacement.candidateReproScriptArtifactId);
assert.equal(promotedDetail.reproReplacementStatus, "passed");
assert.equal(promotedDetail.status, "open");
assert.equal(database.prepare("SELECT last_repro_run_id FROM findings WHERE id = ?")
  .get(validationDraft.id)?.last_repro_run_id, promotedConfirmation.id);

const inconsistentReplacement = await api(`/findings/${validationDraft.id}/repro-script`, {
  method: "POST",
  body: JSON.stringify({
    reproScript: {
      filename: "replacement-inconsistent.spec.ts",
      dataBase64: Buffer.from(validValidationScript).toString("base64")
    }
  })
}) as { reproRunId: string; candidateReproScriptArtifactId: string };
database.prepare(`INSERT INTO artifacts
  (id, repro_run_id, kind, filename, mime_type, size_bytes, object_key, created_at)
  VALUES ('artifact_inconsistent_replacement_video', ?, 'video', 'video.webm', 'video/webm', 1,
          'runs/replacement-inconsistent/video.webm', ?)`
).run(inconsistentReplacement.reproRunId, new Date().toISOString());
database.prepare(`UPDATE repro_runs SET finished_at = ?, runner_status = 'finished', outcome = 'not_reproduced'
  WHERE id = ?`).run(new Date().toISOString(), inconsistentReplacement.reproRunId);
const inconsistentRun = database.prepare("SELECT * FROM repro_runs WHERE id = ?")
  .get(inconsistentReplacement.reproRunId) as Record<string, unknown>;
await completeWorkerReproValidation(
  bindings,
  inconsistentRun,
  "not_reproduced"
);
await completeValidationConfirmation(inconsistentRun, "reproduced");
const inconsistentDetail = await api(`/findings/${validationDraft.id}?view=status`) as {
  activeReproScriptArtifactId: string;
  reproReplacementStatus: string;
};
assert.equal(inconsistentDetail.activeReproScriptArtifactId, promotedReplacement.candidateReproScriptArtifactId);
assert.equal(inconsistentDetail.reproReplacementStatus, "rejected");
assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM repro_runs
  WHERE repro_script_artifact_id = ?`).get(inconsistentReplacement.candidateReproScriptArtifactId)?.count, 2);

database.prepare("UPDATE findings SET status = 'fixed' WHERE id = ?").run(validationDraft.id);
const fixedReplacement = await api(`/findings/${validationDraft.id}/repro-script`, {
  method: "POST",
  body: JSON.stringify({
    reproScript: {
      filename: "replacement-fixed.spec.ts",
      dataBase64: Buffer.from(validValidationScript).toString("base64")
    }
  })
}) as { reproRunId: string; candidateReproScriptArtifactId: string; expectedOutcome: string };
assert.equal(fixedReplacement.expectedOutcome, "not_reproduced");
database.prepare(`INSERT INTO artifacts
  (id, repro_run_id, kind, filename, mime_type, size_bytes, object_key, created_at)
  VALUES ('artifact_fixed_replacement_video', ?, 'video', 'video.webm', 'video/webm', 1,
          'runs/replacement-fixed/video.webm', ?)`
).run(fixedReplacement.reproRunId, new Date().toISOString());
database.prepare(`UPDATE repro_runs SET finished_at = ?, runner_status = 'finished', outcome = 'not_reproduced'
  WHERE id = ?`).run(new Date().toISOString(), fixedReplacement.reproRunId);
await completeWorkerReproValidation(
  bindings,
  database.prepare("SELECT * FROM repro_runs WHERE id = ?").get(fixedReplacement.reproRunId) as Record<string, unknown>,
  "not_reproduced"
);
await completeValidationConfirmation(
  database.prepare("SELECT * FROM repro_runs WHERE id = ?").get(fixedReplacement.reproRunId) as Record<string, unknown>,
  "not_reproduced"
);
assert.deepEqual({ ...database.prepare(`SELECT active_repro_script_artifact_id, status, repro_validation_status
  FROM findings WHERE id = ?`).get(validationDraft.id) }, {
  active_repro_script_artifact_id: fixedReplacement.candidateReproScriptArtifactId,
  status: "fixed",
  repro_validation_status: "passed"
});
const platformReplacement = await api(`/findings/${validationDraft.id}/repro-script`, {
  method: "POST",
  body: JSON.stringify({
    reproScript: {
      filename: "replacement-platform-retry.spec.ts",
      dataBase64: Buffer.from(validValidationScript).toString("base64")
    }
  })
}) as { reproRunId: string; candidateReproScriptArtifactId: string };
database.prepare(`UPDATE repro_runs SET finished_at = ?, runner_status = 'finished', outcome = 'failed_to_run'
  WHERE id = ?`).run(new Date().toISOString(), platformReplacement.reproRunId);
const failedReplacementRun = database.prepare("SELECT * FROM repro_runs WHERE id = ?")
  .get(platformReplacement.reproRunId) as Record<string, unknown>;
await completeWorkerReproValidation(bindings, failedReplacementRun, "failed_to_run");
const replacementRetry = database.prepare(`SELECT * FROM repro_runs
  WHERE finding_id = ? AND validation_purpose = 'replacement' AND platform_retry = 1
  ORDER BY rowid DESC LIMIT 1`).get(validationDraft.id) as Record<string, unknown>;
assert.equal(replacementRetry.repro_script_artifact_id, platformReplacement.candidateReproScriptArtifactId);
assert.equal(replacementRetry.validation_attempt, failedReplacementRun.validation_attempt);
assert.equal(replacementRetry.validation_expected_outcome, "not_reproduced");
database.prepare(`UPDATE repro_runs SET finished_at = ?, runner_status = 'finished', outcome = 'failed_to_run'
  WHERE id = ?`).run(new Date().toISOString(), String(replacementRetry.id));
await completeWorkerReproValidation(
  bindings,
  database.prepare("SELECT * FROM repro_runs WHERE id = ?").get(String(replacementRetry.id)) as Record<string, unknown>,
  "failed_to_run"
);
const platformReplacementDetail = await api(`/findings/${validationDraft.id}`) as {
  activeReproScriptArtifactId: string;
  reproReplacementStatus: string;
  reproValidationStatus: string;
};
assert.equal(platformReplacementDetail.activeReproScriptArtifactId, fixedReplacement.candidateReproScriptArtifactId);
assert.equal(platformReplacementDetail.reproReplacementStatus, "platform_error");
assert.equal(platformReplacementDetail.reproValidationStatus, "passed");
database.prepare("UPDATE findings SET status = 'duplicate' WHERE id = ?").run(validationDraft.id);
await assert.rejects(() => api(`/findings/${validationDraft.id}/repro-script`, {
  method: "POST",
  body: JSON.stringify({
    reproScript: {
      filename: "replacement-duplicate.spec.ts",
      dataBase64: Buffer.from(validValidationScript).toString("base64")
    }
  })
}), /Dismissed and duplicate/);
database.prepare("UPDATE findings SET status = 'fixed' WHERE id = ?").run(validationDraft.id);

const canonicalRun = await api(`/findings/${validationDraft.id}/repro`, { method: "POST" }) as {
  reproRunId: string;
  status: string;
};
assert.equal(canonicalRun.status, "queued");
assert.equal(database.prepare("SELECT repro_script_artifact_id FROM repro_runs WHERE id = ?")
  .get(canonicalRun.reproRunId)?.repro_script_artifact_id, fixedReplacement.candidateReproScriptArtifactId);
const insertCanonicalDrift = database.prepare(`INSERT INTO repro_runs
  (id, finding_id, started_at, finished_at, outcome, summary, error, created_artifacts,
   runner_status, repro_script_artifact_id)
  VALUES (?, ?, ?, ?, 'inconclusive', 'Could not verify the settled state.',
    'Timed out waiting for locator.', '[]', 'finished', ?)`);
insertCanonicalDrift.run(
  "repro_canonical_drift_1",
  validationDraft.id,
  "2026-07-30T12:00:00.000Z",
  "2026-07-30T12:00:10.000Z",
  fixedReplacement.candidateReproScriptArtifactId
);
insertCanonicalDrift.run(
  "repro_canonical_drift_2",
  validationDraft.id,
  "2026-07-30T12:01:00.000Z",
  "2026-07-30T12:01:10.000Z",
  fixedReplacement.candidateReproScriptArtifactId
);
await assert.rejects(
  () => api(`/findings/${validationDraft.id}/repro`, { method: "POST" }),
  /paused after two consecutive identical inconclusive results/
);
database.prepare("DELETE FROM repro_runs WHERE id IN ('repro_canonical_drift_1', 'repro_canonical_drift_2')").run();

const queuedJobsBeforeFixLink = queuedJobs.length;
const linkedFix = await api(`/findings/${validationDraft.id}/fix-verifications`, {
  method: "POST",
  body: JSON.stringify({
    pullRequestUrl: "https://github.com/SynclyUS/bugspray/pull/122",
    commitSha: "1123456789abcdef0123456789abcdef01234567"
  })
}) as { reproRunId: string; status: string };
assert.equal(linkedFix.status, "not_run");
assert.equal(queuedJobs.length, queuedJobsBeforeFixLink);
assert.equal(database.prepare("SELECT last_repro_run_id FROM findings WHERE id = ?").get(validationDraft.id)?.last_repro_run_id,
  canonicalRun.reproRunId);
const linkedFixDetail = await api(`/findings/${validationDraft.id}`) as {
  latestReproRun: { id: string } | null;
};
assert.equal(linkedFixDetail.latestReproRun?.id, canonicalRun.reproRunId);
assert.equal(typeof database.prepare("SELECT finished_at FROM repro_runs WHERE id = ?").get(linkedFix.reproRunId)?.finished_at, "string");
assert.deepEqual({ ...database.prepare(`SELECT outcome, runner_status, verification_pull_request_url,
  verification_commit_sha, verification_target_url, repro_script_artifact_id FROM repro_runs WHERE id = ?`)
  .get(linkedFix.reproRunId) }, {
  outcome: "not_run",
  runner_status: "finished",
  verification_pull_request_url: "https://github.com/SynclyUS/bugspray/pull/122",
  verification_commit_sha: "1123456789abcdef0123456789abcdef01234567",
  verification_target_url: null,
  repro_script_artifact_id: null
});

const canonicalScriptId = fixedReplacement.candidateReproScriptArtifactId;
const canonicalFixVerification = await api(`/findings/${validationDraft.id}/fix-verifications`, {
  method: "POST",
  body: JSON.stringify({
    pullRequestUrl: "https://github.com/SynclyUS/bugspray/pull/124",
    commitSha: "2123456789abcdef0123456789abcdef01234567",
    targetUrl: "https://pr-124.example.com"
  })
}) as { reproRunId: string; status: string };
assert.equal(canonicalFixVerification.status, "queued");
assert.equal(database.prepare("SELECT repro_script_artifact_id FROM repro_runs WHERE id = ?")
  .get(canonicalFixVerification.reproRunId)?.repro_script_artifact_id, canonicalScriptId);
const canonicalFixRunnerMessage = queuedJobs.at(-1)!;

const fixVerification = await api(`/findings/${validationDraft.id}/fix-verifications`, {
  method: "POST",
  body: JSON.stringify({
    pullRequestUrl: "https://github.com/SynclyUS/bugspray/pull/123",
    commitSha: "0123456789abcdef0123456789abcdef01234567",
    targetUrl: "https://pr-123.example.com",
    reproScript: {
      filename: "fix-verification.spec.ts",
      dataBase64: Buffer.from(validValidationScript).toString("base64")
    }
  })
}) as { reproRunId: string; status: string };
assert.equal(fixVerification.status, "queued");
assert.deepEqual({ ...database.prepare(`SELECT verification_pull_request_url, verification_commit_sha,
  verification_target_url FROM repro_runs WHERE id = ?`).get(fixVerification.reproRunId) }, {
  verification_pull_request_url: "https://github.com/SynclyUS/bugspray/pull/123",
  verification_commit_sha: "0123456789abcdef0123456789abcdef01234567",
  verification_target_url: "https://pr-123.example.com"
});
assert.deepEqual({ ...database.prepare(`SELECT finding_id, repro_run_id, kind FROM artifacts
  WHERE repro_run_id = ? AND kind = 'repro_script'`).get(fixVerification.reproRunId) }, {
  finding_id: null,
  repro_run_id: fixVerification.reproRunId,
  kind: "repro_script"
});
const fixDetail = await api(`/findings/${validationDraft.id}`) as {
  reproRuns: Array<{
    id: string;
    queuedAt: string;
    startedAt: string | null;
    queuePosition: number | null;
    activeWorkers: number | null;
    workerCapacity: number | null;
    verificationPullRequestUrl: string | null;
    artifacts: Array<{ kind: string }>;
  }>;
};
const storedFixRun = fixDetail.reproRuns.find((run) => run.id === fixVerification.reproRunId);
assert.equal(storedFixRun?.verificationPullRequestUrl, "https://github.com/SynclyUS/bugspray/pull/123");
assert.deepEqual(storedFixRun?.artifacts.map((artifact) => artifact.kind), ["repro_script"]);
assert.ok(storedFixRun?.queuedAt);
assert.equal(storedFixRun?.startedAt, null);
assert.ok(Number(storedFixRun?.queuePosition) >= 1);
assert.ok(Number(storedFixRun?.activeWorkers) >= 0);
assert.equal(storedFixRun?.workerCapacity, 4);
const fixRunnerMessage = queuedJobs.at(-1)!;
const workerApp = createWorkerApp(bindings, async () => {});
const workerServer = workerApp.listen(0, "127.0.0.1");
await once(workerServer, "listening");
const workerAddress = workerServer.address();
assert.ok(workerAddress && typeof workerAddress === "object");
database.prepare(`INSERT INTO mcp_activity
  (id, tool_name, status, duration_ms, finding_id, validation_errors, validation_warnings, created_at)
  VALUES (?, 'submit_finding', 'success', 1, ?, '[]', '[]', ?)`)
  .run("mcp_activity_finding_link", validationDraft.id, new Date().toISOString());
const mcpLogin = await fetch(`http://127.0.0.1:${workerAddress.port}/api/session`, {
  method: "POST",
  headers: { Origin: bindings.QA_SUITE_PUBLIC_URL, "Content-Type": "application/json" },
  body: JSON.stringify({ password: bindings.BUGSPRAY_ADMIN_PASSWORD })
});
assert.equal(mcpLogin.status, 200, await mcpLogin.text());
const mcpCookie = String(mcpLogin.headers.getSetCookie()[0]).split(";")[0];

// Personal GitHub setup errors must survive the broker hop as actionable client errors.
const personalGitHubKey = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ format: "jwk" });
let personalGitHubStatus = 409;
const personalGitHubError = "Personal GitHub authorization is not configured for this deployment.";
Object.assign(bindings, {
  BUGSPRAY_BROKER_PUBLIC_URL: "https://integrations.example.com",
  BUGSPRAY_BROKER_PUBLIC_JWK: JSON.stringify({ ...personalGitHubKey, alg: "ES256", use: "sig" }),
  BUGSPRAY_BROKER_TOKEN: "personal-github-broker-token-at-least-32-characters",
  INTEGRATION_BROKER: { async fetch(request: Request) {
    assert.equal(new URL(request.url).pathname, "/internal/github/user-review");
    assert.equal(request.headers.get("X-Bugspray-Tenant"), bindings.BUGSPRAY_TENANT_ID);
    const { operation } = await request.json() as { operation: { kind: string; flow: { state: string; challenge: string } } };
    assert.equal(operation.kind, "config");
    assert.match(operation.flow.state, /^[a-f0-9]{64}$/);
    assert.match(operation.flow.challenge, /^[A-Za-z0-9_-]{43}$/);
    const brokerFlow = { state: "signed-broker-state", redirectUri: "https://integrations.example.com/oauth/github/callback" };
    return Response.json(personalGitHubStatus === 200 ? { clientId: "github-user-client", brokerFlow } : { error: personalGitHubError }, { status: personalGitHubStatus });
  } }
});
try {
  for (const status of [409, 403, 500, 200]) {
    personalGitHubStatus = status;
    const response: Response = await fetch(`http://127.0.0.1:${workerAddress.port}/api/github-review/connect`, {
      method: "POST", headers: { Origin: bindings.QA_SUITE_PUBLIC_URL, Cookie: mcpCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ returnTo: "/findings/482" })
    });
    const body = await response.json() as { error?: string; url?: string };
    assert.equal(response.status, status === 500 ? 502 : status);
    if (status === 200) {
      const authorize = new URL(body.url!);
      assert.equal(authorize.origin, "https://github.com");
      assert.equal(authorize.searchParams.get("client_id"), "github-user-client");
      assert.equal(authorize.searchParams.get("redirect_uri"), "https://integrations.example.com/oauth/github/callback");
      assert.equal(authorize.searchParams.get("state"), "signed-broker-state");
      assert.match(response.headers.get("set-cookie")!, /bugspray_github_review_flow=/);
    } else assert.equal(body.error, status === 500 ? "Bugspray could not complete the request." : personalGitHubError);
  }
} finally {
  delete bindings.BUGSPRAY_BROKER_PUBLIC_URL;
  delete bindings.BUGSPRAY_BROKER_PUBLIC_JWK;
  delete bindings.BUGSPRAY_BROKER_TOKEN;
  delete bindings.INTEGRATION_BROKER;
}
// Reconnecting must invalidate outstanding setup callbacks without restoring repository writes.
{
  const base = `http://127.0.0.1:${workerAddress.port}/api/integrations/github`;
  const headers = { Origin: bindings.QA_SUITE_PUBLIC_URL, Cookie: mcpCookie, "Content-Type": "application/json" };
  const choice = { id: 123, account: "example-org" };
  const post = (body: unknown) => fetch(base + "/reconnect", { method: "POST", headers, body: JSON.stringify(body) });
  Object.assign(bindings, {
    BUGSPRAY_BROKER_PUBLIC_URL: "https://integrations.example.com",
    BUGSPRAY_BROKER_PUBLIC_JWK: JSON.stringify({ ...personalGitHubKey, alg: "ES256", use: "sig" }),
    BUGSPRAY_BROKER_TOKEN: "reconnect-broker-token-at-least-32-characters",
    INTEGRATION_BROKER: { async fetch(request: Request) {
      assert.equal(request.headers.get("X-Bugspray-Tenant"), bindings.BUGSPRAY_TENANT_ID);
      const path = new URL(request.url).pathname;
      if (path === "/internal/github/installations") return Response.json({ installations: [choice] });
      assert.equal(path, "/internal/github/reconnect");
      const body = await request.json() as { installationId: number };
      if (body.installationId !== choice.id) return Response.json({ error: "Foreign installation" }, { status: 403 });
      return Response.json(choice);
    } }
  });
  try {
    database.exec("UPDATE settings SET github_setup_state_hash='pending', github_setup_state_expires_at=9999999999999 WHERE id=1");
    assert.deepEqual(await (await fetch(base + "/installations", { headers })).json(), { installations: [choice] });
    assert.equal((await post({ id: -1 })).status, 400);
    assert.equal((await post({ ...choice, id: 777 })).status, 403);
    assert.equal((await post({ ...choice, account: "wrong" })).status, 409);
    const reconnected = await post(choice);
    assert.equal(reconnected.status, 200);
    const saved = await reconnected.json() as Record<string, unknown>;
    assert.equal(saved.githubAccount, choice.account);
    assert.equal(saved.githubConnected, true);
    assert.equal(saved.githubRepositoryId, null);
    assert.equal(saved.autoCreateGitHubIssues, false);
    assert.equal(database.prepare("SELECT github_setup_state_hash FROM settings WHERE id=1").get()?.github_setup_state_hash, null);
    assert.equal((await post(choice)).status, 409);
    assert.equal((await fetch(base, { method: "DELETE", headers })).status, 200);
    assert.equal((await post(choice)).status, 200);
    assert.equal((await fetch(base, { method: "DELETE", headers })).status, 200);
  } finally {
    delete bindings.BUGSPRAY_BROKER_PUBLIC_URL;
    delete bindings.BUGSPRAY_BROKER_PUBLIC_JWK;
    delete bindings.BUGSPRAY_BROKER_TOKEN;
    delete bindings.INTEGRATION_BROKER;
  }
}

const mcpActivityList = await fetch(`http://127.0.0.1:${workerAddress.port}/api/mcp-activity`, {
  headers: { Origin: bindings.QA_SUITE_PUBLIC_URL, Cookie: mcpCookie }
});
const mcpActivityListText = await mcpActivityList.text();
assert.equal(mcpActivityList.status, 200, mcpActivityListText);
const mcpActivityListBody = JSON.parse(mcpActivityListText) as { activity: Array<{
  id: string;
  findingId: string | null;
  findingPublicNumber: number | null;
}> };
const linkedMcpActivity = mcpActivityListBody.activity.find((event) => event.id === "mcp_activity_finding_link");
assert.ok(linkedMcpActivity);
assert.equal(linkedMcpActivity.findingId, validationDraft.id);
assert.equal(linkedMcpActivity.findingPublicNumber, validationDraft.publicNumber);
const canonicalFixTimeoutResponse = await fetch(
  `http://127.0.0.1:${workerAddress.port}/api/internal/repro-runs/${canonicalFixRunnerMessage.jobId}/complete`,
  {
    method: "POST",
    headers: {
      Authorization: `Bearer ${canonicalFixRunnerMessage.token}`,
      "X-Bugspray-Tenant": bindings.BUGSPRAY_TENANT_ID,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      outcome: "inconclusive",
      summary: "Could not verify the settled final state.",
      error: "locator.waitFor: Timeout 5000ms exceeded.",
      exitCode: 0
    })
  }
);
assert.equal(canonicalFixTimeoutResponse.status, 200, await canonicalFixTimeoutResponse.text());
assert.deepEqual({ ...database.prepare(`SELECT verification_pull_request_url, verification_commit_sha,
  verification_target_url FROM repro_runs WHERE finding_id = ? AND platform_retry = 1
  ORDER BY rowid DESC LIMIT 1`).get(validationDraft.id) }, {
  verification_pull_request_url: "https://github.com/SynclyUS/bugspray/pull/124",
  verification_commit_sha: "2123456789abcdef0123456789abcdef01234567",
  verification_target_url: "https://pr-124.example.com"
});
const runnerHeaders = {
  Authorization: `Bearer ${fixRunnerMessage.token}`,
  "X-Bugspray-Tenant": bindings.BUGSPRAY_TENANT_ID
};
try {
  const bundleResponse = await fetch(
    `http://127.0.0.1:${workerAddress.port}/api/internal/repro-runs/${fixRunnerMessage.jobId}/bundle`,
    { headers: runnerHeaders }
  );
  const bundleText = await bundleResponse.text();
  assert.equal(bundleResponse.status, 200, bundleText);
  const bundle = JSON.parse(bundleText) as { appBaseUrl: string; reproStepCount: number; script: { filename: string } };
  assert.equal(bundle.appBaseUrl, "https://pr-123.example.com");
  assert.equal(bundle.reproStepCount, 2);
  assert.equal(bundle.script.filename, "fix-verification.spec.ts");
  const timingForm = new FormData();
  timingForm.set("kind", "repro_step_timing");
  timingForm.set("file", new Blob([
    JSON.stringify({ version: 1, steps: [{ index: 1, startMs: 0 }, { index: 2, startMs: 500 }] })
  ], { type: "application/json" }), "repro-step-timings.json");
  const timingResponse = await fetch(
    `http://127.0.0.1:${workerAddress.port}/api/internal/repro-runs/${fixRunnerMessage.jobId}/artifacts`,
    { method: "POST", headers: runnerHeaders, body: timingForm }
  );
  assert.equal(timingResponse.status, 201, await timingResponse.text());
  const videoForm = new FormData();
  videoForm.set("kind", "video");
  videoForm.set("file", new Blob(["video"]), "repro-video.mp4");
  const videoResponse = await fetch(
    `http://127.0.0.1:${workerAddress.port}/api/internal/repro-runs/${fixRunnerMessage.jobId}/artifacts`,
    { method: "POST", headers: runnerHeaders, body: videoForm }
  );
  assert.equal(videoResponse.status, 201, await videoResponse.text());
  const uploadedVideo = database.prepare("SELECT id, mime_type, object_key FROM artifacts WHERE repro_run_id = ? AND kind = 'video'")
    .get(fixVerification.reproRunId);
  assert.equal(uploadedVideo?.mime_type, "video/mp4");
  database.prepare("DELETE FROM artifacts WHERE id = ?").run(uploadedVideo?.id);
  await artifacts.delete(String(uploadedVideo?.object_key));
  const startedFixRun = database.prepare(
    "SELECT queued_at, runner_started_at, started_at FROM repro_runs WHERE id = ?"
  ).get(fixVerification.reproRunId);
  assert.equal(startedFixRun?.queued_at, startedFixRun?.started_at);
  assert.ok(startedFixRun?.runner_started_at);
  const completionResponse = await fetch(
    `http://127.0.0.1:${workerAddress.port}/api/internal/repro-runs/${fixRunnerMessage.jobId}/complete`,
    {
      method: "POST",
      headers: { ...runnerHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ outcome: "not_reproduced", summary: "The proposed fix passed.", exitCode: 0 })
    }
  );
  assert.equal(completionResponse.status, 200, await completionResponse.text());
  const completedFixDetail = await api(`/findings/${validationDraft.id}`) as {
    reproRuns: Array<{ id: string; reproStepTimings?: Array<{ index: number }> }>;
  };
  assert.deepEqual(
    completedFixDetail.reproRuns.find(({ id }) => id === fixVerification.reproRunId)?.reproStepTimings?.map(({ index }) => index),
    [1, 2]
  );

  const completeRepeatedRun = async (
    runId: string,
    message: RunnerQueueMessage,
    artifactId: string,
    outcome: "reproduced" | "not_reproduced" = "reproduced"
  ) => {
    const videoObjectKey = `runs/${runId}/${artifactId}/repro-video.mp4`;
    const screenshotObjectKey = `runs/${runId}/${artifactId}/final-state.png`;
    await artifacts.put(videoObjectKey, "video");
    await artifacts.put(screenshotObjectKey, "screenshot");
    database.prepare(`INSERT INTO artifacts
      (id, finding_id, repro_run_id, kind, filename, mime_type, size_bytes, object_key, created_at)
      VALUES (?, NULL, ?, 'video', 'repro-video.mp4', 'video/mp4', 5, ?, ?)`).run(
      artifactId,
      runId,
      videoObjectKey,
      new Date().toISOString()
    );
    database.prepare(`INSERT INTO artifacts
      (id, finding_id, repro_run_id, kind, filename, mime_type, size_bytes, object_key, created_at)
      VALUES (?, NULL, ?, 'screenshot', 'final-state.png', 'image/png', 10, ?, ?)`).run(
      `${artifactId}_screenshot`,
      runId,
      screenshotObjectKey,
      new Date().toISOString()
    );
    const response = await fetch(
      `http://127.0.0.1:${workerAddress.port}/api/internal/repro-runs/${message.jobId}/complete`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${message.token}`,
          "X-Bugspray-Tenant": bindings.BUGSPRAY_TENANT_ID,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          outcome,
          summary: outcome === "reproduced" ? "The bug remains." : "The bug is absent.",
          exitCode: 0
        })
      }
    );
    assert.equal(response.status, 200, await response.text());
    return { videoObjectKey, screenshotObjectKey };
  };
  database.prepare("UPDATE findings SET status = 'in_progress' WHERE id = ?").run(validationDraft.id);
  const firstRepeatedRun = await api(`/findings/${validationDraft.id}/repro`, { method: "POST" }) as {
    reproRunId: string;
  };
  const firstRepeatedObject = await completeRepeatedRun(
    firstRepeatedRun.reproRunId,
    queuedJobs.at(-1)!,
    "artifact_first_repeated_video"
  );
  assert.equal(objects.has(firstRepeatedObject.videoObjectKey), true);
  assert.equal(objects.has(firstRepeatedObject.screenshotObjectKey), true);
  assert.equal(database.prepare("SELECT status FROM findings WHERE id = ?").get(validationDraft.id)?.status, "in_progress");
  const interruptedRun = await api(`/findings/${validationDraft.id}/repro`, { method: "POST" }) as {
    reproRunId: string;
  };
  const interruptedMessage = queuedJobs.at(-1)!;
  const interruptedResponse = await fetch(
    `http://127.0.0.1:${workerAddress.port}/api/internal/repro-runs/${interruptedMessage.jobId}/complete`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${interruptedMessage.token}`,
        "X-Bugspray-Tenant": bindings.BUGSPRAY_TENANT_ID,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ outcome: "failed_to_run", summary: "The runner could not start." })
    }
  );
  assert.equal(interruptedResponse.status, 200, await interruptedResponse.text());
  assert.equal(database.prepare("SELECT outcome FROM repro_runs WHERE id = ?")
    .get(interruptedRun.reproRunId)?.outcome, "failed_to_run");
  assert.equal(database.prepare("SELECT status FROM findings WHERE id = ?").get(validationDraft.id)?.status, "in_progress");
  const secondRepeatedRun = await api(`/findings/${validationDraft.id}/repro`, { method: "POST" }) as {
    reproRunId: string;
  };
  const secondRepeatedObject = await completeRepeatedRun(
    secondRepeatedRun.reproRunId,
    queuedJobs.at(-1)!,
    "artifact_second_repeated_video"
  );
  assert.equal(objects.has(secondRepeatedObject.videoObjectKey), false);
  assert.equal(objects.has(secondRepeatedObject.screenshotObjectKey), false);
  assert.equal(database.prepare(
    "SELECT COUNT(*) AS count FROM artifacts WHERE repro_run_id = ? AND kind = 'video'"
  ).get(secondRepeatedRun.reproRunId)?.count, 0);
  assert.equal(database.prepare(
    "SELECT COUNT(*) AS count FROM artifacts WHERE repro_run_id = ? AND kind = 'screenshot'"
  ).get(secondRepeatedRun.reproRunId)?.count, 0);
  const thirdRepeatedRun = await api(`/findings/${validationDraft.id}/repro`, { method: "POST" }) as {
    reproRunId: string;
  };
  const thirdRepeatedObject = await completeRepeatedRun(
    thirdRepeatedRun.reproRunId,
    queuedJobs.at(-1)!,
    "artifact_third_repeated_video"
  );
  assert.equal(objects.has(thirdRepeatedObject.videoObjectKey), false);
  assert.equal(objects.has(thirdRepeatedObject.screenshotObjectKey), false);
  const passedRun = await api(`/findings/${validationDraft.id}/repro`, { method: "POST" }) as {
    reproRunId: string;
  };
  await completeRepeatedRun(
    passedRun.reproRunId,
    queuedJobs.at(-1)!,
    "artifact_passed_repro_video",
    "not_reproduced"
  );
  assert.equal(database.prepare("SELECT status FROM findings WHERE id = ?").get(validationDraft.id)?.status, "fixed");
  assert.deepEqual({ ...database.prepare(`SELECT kind, actor_type, actor_name, from_value, to_value
    FROM finding_activity WHERE finding_id = ? ORDER BY created_at DESC LIMIT 1`).get(validationDraft.id) }, {
    kind: "status_changed",
    actor_type: "system",
    actor_name: "Bugspray repro",
    from_value: "in_progress",
    to_value: "fixed"
  });
  database.prepare("UPDATE findings SET status = 'in_progress' WHERE id = ?").run(validationDraft.id);
  const verifiedRemediation = await api(`/findings/${validationDraft.id}/fix-verifications`, {
    method: "POST",
    body: JSON.stringify({
      pullRequestUrl: "https://github.com/SynclyUS/bugspray/pull/125",
      commitSha: "3123456789abcdef0123456789abcdef01234567",
      targetUrl: "https://pr-125.example.com"
    })
  }) as { reproRunId: string };
  await completeRepeatedRun(
    verifiedRemediation.reproRunId,
    queuedJobs.at(-1)!,
    "artifact_verified_remediation_video",
    "not_reproduced"
  );
  assert.equal(database.prepare("SELECT status FROM findings WHERE id = ?").get(validationDraft.id)?.status, "fixed");
  const postVerificationRepro = await api(`/findings/${validationDraft.id}/repro`, { method: "POST" }) as {
    reproRunId: string;
  };
  const regressionSlackRequests: Array<{ url: string; body: string }> = [];
  const fetchBeforeRegression = globalThis.fetch;
  const postVerificationMessage = queuedJobs.at(-1)!;
  const regressionGitHubKey = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey
    .export({ type: "pkcs8", format: "pem" }).toString();
  let regressionPullRequestAvailable = true;
  let regressionPullRequestMerged = false;
  bindings.SLACK_API_URL = "https://slack.test/api";
  bindings.GITHUB_API_URL = "https://github.test";
  bindings.BUGSPRAY_GITHUB_APP_ID = "321";
  bindings.BUGSPRAY_GITHUB_APP_SLUG = "bugspray-test";
  bindings.BUGSPRAY_GITHUB_APP_PRIVATE_KEY = regressionGitHubKey;
  database.prepare("UPDATE settings SET github_installation_id = 123 WHERE id = 1").run();
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url === "https://github.test/app/installations/123/access_tokens") {
      return new Response(JSON.stringify({ token: "installation-token" }), {
        headers: { "Content-Type": "application/json" }
      });
    }
    if (url === "https://github.test/repos/SynclyUS/bugspray/pulls/125") {
      if (!regressionPullRequestAvailable) {
        return new Response(JSON.stringify({ message: "Unavailable" }), {
          status: 503,
          headers: { "Content-Type": "application/json" }
        });
      }
      return new Response(JSON.stringify({
        state: regressionPullRequestMerged ? "closed" : "open",
        draft: false,
        merged_at: regressionPullRequestMerged ? "2026-09-14T12:00:00Z" : null
      }), { headers: { "Content-Type": "application/json" } });
    }
    if (!url.startsWith("https://slack.test/") && !url.startsWith("https://files.slack.test/")) {
      return fetchBeforeRegression(input, init);
    }
    const body = await new Response(init?.body).text();
    regressionSlackRequests.push({ url, body });
    if (url.endsWith("/files.getUploadURLExternal")) {
      return new Response(JSON.stringify({
        ok: true,
        upload_url: "https://files.slack.test/upload/v1/regression",
        file_id: "FREGRESSION"
      }), { headers: { "Content-Type": "application/json" } });
    }
    if (url === "https://files.slack.test/upload/v1/regression") return new Response("OK");
    return new Response(JSON.stringify({ ok: true, files: [{ id: "FREGRESSION" }] }), {
      headers: { "Content-Type": "application/json" }
    });
  };
  try {
    await completeRepeatedRun(
      postVerificationRepro.reproRunId,
      postVerificationMessage,
      "artifact_post_verification_repro_video"
    );
    assert.equal(
      database.prepare("SELECT status FROM findings WHERE id = ?").get(validationDraft.id)?.status,
      "fixed",
      "a canonical repro does not reopen a fix whose pull request is still open"
    );
    assert.equal(regressionSlackRequests.some(({ body }) => /Bugspray regression detected/i.test(body)), false);
    regressionPullRequestAvailable = false;
    const unavailableRegressionRepro = await api(`/findings/${validationDraft.id}/repro`, { method: "POST" }) as {
      reproRunId: string;
    };
    await completeRepeatedRun(
      unavailableRegressionRepro.reproRunId,
      queuedJobs.at(-1)!,
      "artifact_unavailable_regression_video"
    );
    assert.equal(
      database.prepare("SELECT status FROM findings WHERE id = ?").get(validationDraft.id)?.status,
      "fixed",
      "an unavailable merge check does not reopen a verified fix"
    );
    assert.equal(regressionSlackRequests.some(({ body }) => /Bugspray regression detected/i.test(body)), false);
    regressionPullRequestAvailable = true;
    regressionPullRequestMerged = true;
    const mergedRegressionRepro = await api(`/findings/${validationDraft.id}/repro`, { method: "POST" }) as {
      reproRunId: string;
    };
    const mergedRegressionMessage = queuedJobs.at(-1)!;
    await completeRepeatedRun(
      mergedRegressionRepro.reproRunId,
      mergedRegressionMessage,
      "artifact_merged_regression_video"
    );
    const duplicateCompletion = await fetch(
      `http://127.0.0.1:${workerAddress.port}/api/internal/repro-runs/${mergedRegressionMessage.jobId}/complete`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${mergedRegressionMessage.token}`,
          "X-Bugspray-Tenant": bindings.BUGSPRAY_TENANT_ID,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ outcome: "reproduced", summary: "The bug remains.", exitCode: 0 })
      }
    );
    assert.equal(duplicateCompletion.status, 200, await duplicateCompletion.text());
  } finally {
    globalThis.fetch = fetchBeforeRegression;
    delete bindings.SLACK_API_URL;
    delete bindings.GITHUB_API_URL;
    delete bindings.BUGSPRAY_GITHUB_APP_ID;
    delete bindings.BUGSPRAY_GITHUB_APP_SLUG;
    delete bindings.BUGSPRAY_GITHUB_APP_PRIVATE_KEY;
    database.prepare("UPDATE settings SET github_installation_id = NULL WHERE id = 1").run();
  }
  assert.equal(
    database.prepare("SELECT status FROM findings WHERE id = ?").get(validationDraft.id)?.status,
    "in_progress",
    "a canonical repro reopens a verified fix after its pull request merges"
  );
  const regressionNotifications = regressionSlackRequests.filter(({ url, body }) =>
    url.endsWith("/files.completeUploadExternal") && /Bugspray regression detected/i.test(body)
  );
  assert.equal(regressionNotifications.length, 1);
  assert.match(regressionNotifications[0].body, new RegExp(`findings/${validationDraft.publicNumber}`));

  const lifecycleTimestamp = new Date().toISOString();
  const lifecycleFindingId = "finding_linear_lifecycle";
  const lifecycleRunId = "repro_linear_lifecycle";
  const lifecycleJobId = "job_linear_lifecycle";
  const lifecycleToken = "linear-lifecycle-runner-token";
  database.prepare(`INSERT INTO findings
    (id, title, description, url, severity, status, repro_steps, tags, requires_auth,
     linear_issue_id, linear_issue_identifier, linear_issue_url, last_repro_run_id, created_at, updated_at)
    VALUES (?, 'Linear lifecycle', 'Checks hosted lifecycle sync.', 'https://app.example.com/linear',
      5, 'in_progress', '[]', '[]', 0, 'issue-lifecycle', 'BUG-LIFE',
      'https://linear.test/BUG-LIFE', ?, ?, ?)`).run(
    lifecycleFindingId,
    lifecycleRunId,
    lifecycleTimestamp,
    lifecycleTimestamp
  );
  database.prepare(`INSERT INTO repro_runs
    (id, finding_id, started_at, created_artifacts, runner_status)
    VALUES (?, ?, ?, '[]', 'running')`).run(lifecycleRunId, lifecycleFindingId, lifecycleTimestamp);
  database.prepare(`INSERT INTO runner_jobs
    (id, kind, repro_run_id, status, token_hash, token_expires_at, created_at)
    VALUES (?, 'repro', ?, 'running', ?, ?, ?)`).run(
    lifecycleJobId,
    lifecycleRunId,
    await hashToken(lifecycleToken),
    new Date(Date.now() + 60_000).toISOString(),
    lifecycleTimestamp
  );
  const lifecycleLinearRequests: Array<{
    query: string;
    variables?: { input?: { assigneeId?: string | null; stateId?: string } };
  }> = [];
  const fetchBeforeLifecycleLinear = globalThis.fetch;
  let lifecycleLinearState = "state-started";
  let failNextLifecycleMutation = true;
  let heldLifecycleMutation: { started: () => void; release: Promise<void> } | null = null;
  globalThis.fetch = async (input, init) => {
    if (String(input) !== bindings.LINEAR_API_URL) return fetchBeforeLifecycleLinear(input, init);
    const request = JSON.parse(String(init?.body)) as (typeof lifecycleLinearRequests)[number];
    lifecycleLinearRequests.push(request);
    if (request.query.includes("BugsprayIssueWorkflowStates")) {
      return Response.json(linearWorkflowStates(lifecycleLinearState));
    }
    if (request.query.includes("BugsprayUpdateIssueStatus")) {
      const held = heldLifecycleMutation;
      if (held) {
        heldLifecycleMutation = null;
        held.started();
        await held.release;
      }
      if (failNextLifecycleMutation) {
        failNextLifecycleMutation = false;
        return Response.json({ error: "Linear unavailable" }, { status: 503 });
      }
      lifecycleLinearState = String(request.variables?.input?.stateId || "");
      return Response.json({ data: { issueUpdate: { success: true } } });
    }
    if (isLinearAssigneeOrPriorityMutation(request.query)) {
      return Response.json(linearIssueUpdateSucceeded());
    }
    return Response.json({ errors: [{ message: "Unexpected Linear request" }] }, { status: 400 });
  };
  try {
    const completeRunner = (jobId: string, token: string, outcome: "reproduced" | "not_reproduced") => fetch(
      `http://127.0.0.1:${workerAddress.port}/api/internal/repro-runs/${jobId}/complete`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Bugspray-Tenant": bindings.BUGSPRAY_TENANT_ID,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ outcome, summary: "Runner completed.", exitCode: 0 })
    });
    const failedLifecycleCompletion = await completeRunner(lifecycleJobId, lifecycleToken, "not_reproduced");
    assert.equal(failedLifecycleCompletion.status, 502, await failedLifecycleCompletion.text());
    assert.deepEqual({ ...database.prepare("SELECT status FROM findings WHERE id = ?").get(lifecycleFindingId) }, {
      status: "in_progress"
    });
    assert.equal(database.prepare("SELECT status FROM runner_jobs WHERE id = ?")
      .get(lifecycleJobId)?.status, "running");
    const retriedLifecycleCompletion = await completeRunner(lifecycleJobId, lifecycleToken, "not_reproduced");
    assert.equal(retriedLifecycleCompletion.status, 200, await retriedLifecycleCompletion.text());
    assert.deepEqual({ ...database.prepare("SELECT status FROM findings WHERE id = ?").get(lifecycleFindingId) }, {
      status: "fixed"
    });
    assert.equal(database.prepare("SELECT status FROM runner_jobs WHERE id = ?")
      .get(lifecycleJobId)?.status, "finished");
    assert.equal(lifecycleLinearState, "state-completed");

    const linkLogin = await fetch(`http://127.0.0.1:${workerAddress.port}/api/session`, {
      method: "POST",
      headers: { Origin: bindings.QA_SUITE_PUBLIC_URL, "Content-Type": "application/json" },
      body: JSON.stringify({ password: bindings.BUGSPRAY_ADMIN_PASSWORD })
    });
    assert.equal(linkLogin.status, 200, await linkLogin.text());
    const linkedRetry = await fetch(
      `http://127.0.0.1:${workerAddress.port}/api/findings/${lifecycleFindingId}/linear`,
      {
        method: "POST",
        headers: {
          Cookie: String(linkLogin.headers.getSetCookie()[0]).split(";")[0],
          Origin: String(bindings.QA_SUITE_PUBLIC_URL)
        }
      }
    );
    const linkedRetryText = await linkedRetry.text();
    assert.equal(linkedRetry.status, 200, linkedRetryText);
    assert.equal((JSON.parse(linkedRetryText) as { created: boolean }).created, false);
    assert.equal(lifecycleLinearRequests.some(({ query }) => query.includes("BugsprayCreateIssue")), false);

    const raceRunId = "repro_linear_lifecycle_race";
    const raceJobId = "job_linear_lifecycle_race";
    const raceToken = "linear-lifecycle-race-token";
    database.prepare("UPDATE findings SET status = 'in_progress', last_repro_run_id = ? WHERE id = ?")
      .run(raceRunId, lifecycleFindingId);
    database.prepare(`INSERT INTO repro_runs
      (id, finding_id, started_at, created_artifacts, runner_status)
      VALUES (?, ?, ?, '[]', 'running')`).run(raceRunId, lifecycleFindingId, lifecycleTimestamp);
    database.prepare(`INSERT INTO runner_jobs
      (id, kind, repro_run_id, status, token_hash, token_expires_at, created_at)
      VALUES (?, 'repro', ?, 'running', ?, ?, ?)`).run(
      raceJobId,
      raceRunId,
      await hashToken(raceToken),
      new Date(Date.now() + 60_000).toISOString(),
      lifecycleTimestamp
    );
    lifecycleLinearState = "state-started";
    let markRaceMutationStarted!: () => void;
    const raceMutationStarted = new Promise<void>((resolve) => { markRaceMutationStarted = resolve; });
    let releaseRaceMutation!: () => void;
    heldLifecycleMutation = {
      started: markRaceMutationStarted,
      release: new Promise<void>((resolve) => { releaseRaceMutation = resolve; })
    };
    const raceCompletion = completeRunner(raceJobId, raceToken, "not_reproduced");
    await raceMutationStarted;
    database.prepare("UPDATE findings SET status = 'dismissed' WHERE id = ?").run(lifecycleFindingId);
    releaseRaceMutation();
    const raceResponse = await raceCompletion;
    assert.equal(raceResponse.status, 200, await raceResponse.text());
    assert.equal(database.prepare("SELECT status FROM findings WHERE id = ?").get(lifecycleFindingId)?.status, "dismissed");
    assert.equal(lifecycleLinearState, "state-canceled",
      "a losing canonical callback must reconcile Linear to the concurrent status winner");
    assert.equal(database.prepare("SELECT status FROM runner_jobs WHERE id = ?").get(raceJobId)?.status, "finished");

    const publicationFindingId = "finding_linear_validation_retry";
    const publicationRunId = "repro_linear_validation_retry";
    const priorPublicationRunId = "repro_linear_validation_prior";
    const publicationJobId = "job_linear_validation_retry";
    const publicationToken = "linear-validation-retry-token";
    const publicationScriptId = "artifact_linear_validation_script";
    database.prepare(`INSERT INTO findings
      (id, title, description, url, severity, status, repro_steps, tags, requires_auth,
       repro_validation_status, linear_issue_id, linear_issue_identifier, linear_issue_url,
       last_repro_run_id, created_at, updated_at)
      VALUES (?, 'Linear validation retry', 'Checks publication delivery retry.',
        'https://app.example.com/validation', 5, 'needs_review', '[]', '[]', 0, 'pending',
        'issue-validation-retry', 'BUG-VALIDATION-RETRY', 'https://linear.test/BUG-VALIDATION-RETRY',
        ?, ?, ?)`).run(publicationFindingId, publicationRunId, lifecycleTimestamp, lifecycleTimestamp);
    database.prepare(`INSERT INTO artifacts
      (id, finding_id, kind, filename, mime_type, size_bytes, object_key, created_at)
      VALUES (?, ?, 'repro_script', 'validation.spec.ts', 'text/plain', 1, ?, ?)`
    ).run(publicationScriptId, publicationFindingId, "runs/validation-retry/script.ts", lifecycleTimestamp);
    for (const [runId, finishedAt] of [[priorPublicationRunId, lifecycleTimestamp], [publicationRunId, null]] as const) {
      database.prepare(`INSERT INTO repro_runs
        (id, finding_id, started_at, finished_at, outcome, created_artifacts, runner_status,
         repro_script_artifact_id, validation_attempt, validation_purpose, validation_expected_outcome)
        VALUES (?, ?, ?, ?, ?, '[]', ?, ?, 1, 'submission', 'reproduced')`).run(
        runId,
        publicationFindingId,
        lifecycleTimestamp,
        finishedAt,
        finishedAt ? "reproduced" : null,
        finishedAt ? "finished" : "running",
        publicationScriptId
      );
      const videoId = `artifact_${runId}_video`;
      const objectKey = `runs/${runId}/video.webm`;
      database.prepare(`INSERT INTO artifacts
        (id, repro_run_id, kind, filename, mime_type, size_bytes, object_key, created_at)
        VALUES (?, ?, 'video', 'video.webm', 'video/webm', 1, ?, ?)`
      ).run(videoId, runId, objectKey, lifecycleTimestamp);
      await artifacts.put(objectKey, Uint8Array.of(1));
    }
    database.prepare(`INSERT INTO runner_jobs
      (id, kind, repro_run_id, status, token_hash, token_expires_at, created_at)
      VALUES (?, 'repro', ?, 'running', ?, ?, ?)`).run(
      publicationJobId,
      publicationRunId,
      await hashToken(publicationToken),
      new Date(Date.now() + 60_000).toISOString(),
      lifecycleTimestamp
    );
    lifecycleLinearState = "state-started";
    failNextLifecycleMutation = true;
    const failedPublication = await completeRunner(publicationJobId, publicationToken, "reproduced");
    assert.equal(failedPublication.status, 502, await failedPublication.text());
    assert.deepEqual({ ...database.prepare(
      "SELECT status, repro_validation_status FROM findings WHERE id = ?"
    ).get(publicationFindingId) }, { status: "open", repro_validation_status: "passed" });
    assert.equal(database.prepare("SELECT status FROM runner_jobs WHERE id = ?")
      .get(publicationJobId)?.status, "running");
    const retriedPublication = await completeRunner(publicationJobId, publicationToken, "reproduced");
    assert.equal(retriedPublication.status, 200, await retriedPublication.text());
    assert.equal(lifecycleLinearState, "state-backlog");
    assert.equal(database.prepare("SELECT status FROM runner_jobs WHERE id = ?")
      .get(publicationJobId)?.status, "finished");
    assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM finding_activity
      WHERE finding_id = ? AND dedupe_key = ?`).get(
      publicationFindingId,
      `repro-status:${publicationRunId}:open`
    )?.count, 1, "a publication retry must not duplicate its status activity");

    const replayFindingId = "finding_linear_gate_replay";
    const replayRunId = "repro_linear_gate_replay";
    const replayJobId = "job_linear_gate_replay";
    const replayToken = "linear-gate-replay-token";
    database.prepare(`INSERT INTO findings
      (id, title, description, url, severity, status, repro_steps, tags, requires_auth,
       linear_issue_id, linear_issue_url, last_repro_run_id, created_at, updated_at)
      VALUES (?, 'Linear gate replay', 'Checks hypothetical replay isolation.', 'https://app.example.com/gate',
        5, 'fixed', '[]', '[]', 0, 'issue-gate', 'https://linear.test/BUG-GATE', ?, ?, ?)`).run(
      replayFindingId,
      replayRunId,
      lifecycleTimestamp,
      lifecycleTimestamp
    );
    database.prepare(`INSERT INTO repro_runs
      (id, finding_id, started_at, created_artifacts, runner_status)
      VALUES (?, ?, ?, '[]', 'running')`).run(replayRunId, replayFindingId, lifecycleTimestamp);
    database.prepare(`INSERT INTO runner_jobs
      (id, kind, repro_run_id, status, token_hash, token_expires_at, created_at)
      VALUES (?, 'repro', ?, 'running', ?, ?, ?)`).run(
      replayJobId,
      replayRunId,
      await hashToken(replayToken),
      new Date(Date.now() + 60_000).toISOString(),
      lifecycleTimestamp
    );
    database.prepare(`INSERT INTO pr_runs
      (id, repository_id, repository, pull_request_number, pull_request_url, head_sha, trigger_source,
       status, created_at, updated_at)
      VALUES ('pr_run_linear_gate', 991, 'SynclyUS/bugspray', 991,
        'https://github.com/SynclyUS/bugspray/pull/991', '1234567890abcdef1234567890abcdef12345678',
        'label', 'running', ?, ?)`).run(lifecycleTimestamp, lifecycleTimestamp);
    database.prepare(`INSERT INTO pr_run_replays
      (pr_run_id, finding_id, route_path, selected_status, selection, repro_run_id, created_at)
      VALUES ('pr_run_linear_gate', ?, '/gate', 'fixed', 'replayed', ?, ?)`).run(
      replayFindingId,
      replayRunId,
      lifecycleTimestamp
    );
    const requestsBeforeReplay = lifecycleLinearRequests.length;
    const replayCompletion = await completeRunner(replayJobId, replayToken, "reproduced");
    assert.equal(replayCompletion.status, 200, await replayCompletion.text());
    assert.equal(lifecycleLinearRequests.length, requestsBeforeReplay,
      "a hypothetical pull request replay never contacts Linear");
    assert.equal(database.prepare("SELECT status FROM findings WHERE id = ?").get(replayFindingId)?.status, "fixed");
    assert.equal(database.prepare("SELECT status FROM runner_jobs WHERE id = ?").get(replayJobId)?.status, "finished");
  } finally {
    globalThis.fetch = fetchBeforeLifecycleLinear;
  }

  const loginResponse = await fetch(`http://127.0.0.1:${workerAddress.port}/api/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: bindings.BUGSPRAY_ADMIN_PASSWORD })
  });
  assert.equal(loginResponse.status, 200, await loginResponse.text());
  const applicationHeaders = {
    Cookie: (loginResponse.headers.get("set-cookie") || "").split(";", 1)[0],
    Origin: String(bindings.QA_SUITE_PUBLIC_URL)
  };
  const numericStatusResponse = await fetch(
    `http://127.0.0.1:${workerAddress.port}/api/findings/${validationDraft.publicNumber}?view=status`,
    { headers: applicationHeaders }
  );
  const numericStatusText = await numericStatusResponse.text();
  assert.equal(numericStatusResponse.status, 200, numericStatusText);
  const numericStatus = JSON.parse(numericStatusText) as Record<string, unknown>;
  assert.equal(numericStatus.id, validationDraft.id);
  assert.equal(numericStatus.publicNumber, validationDraft.publicNumber);
  assert.equal("artifacts" in numericStatus, false);
  const feedbackListResponse = await fetch(
    `http://127.0.0.1:${workerAddress.port}/api/agent-feedback`,
    { headers: applicationHeaders }
  );
  const feedbackListText = await feedbackListResponse.text();
  assert.equal(feedbackListResponse.status, 200, feedbackListText);
  assert.ok((JSON.parse(feedbackListText) as { feedback: Array<{ id: string }> }).feedback
    .some((item) => item.id === feedback.id));
  const feedbackUpdateResponse = await fetch(
    `http://127.0.0.1:${workerAddress.port}/api/agent-feedback/${feedback.id}`,
    {
      method: "PATCH",
      headers: { ...applicationHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        status: "addressed",
        resolution: "Improved schema diagnostics.",
        pullRequestUrl: "https://github.com/SynclyUS/bugspray/pull/118"
      })
    }
  );
  const feedbackUpdateText = await feedbackUpdateResponse.text();
  assert.equal(feedbackUpdateResponse.status, 200, feedbackUpdateText);
  assert.equal((JSON.parse(feedbackUpdateText) as { status: string }).status, "addressed");
  const membersResponse = await fetch(
    `http://127.0.0.1:${workerAddress.port}/api/members`,
    { headers: applicationHeaders }
  );
  const membersText = await membersResponse.text();
  assert.equal(membersResponse.status, 200, membersText);
  assert.ok((JSON.parse(membersText) as { members: Array<{ email: string }> }).members
    .some(({ email }) => email === "reviewer@example.com"));
  const assignmentResponse = await fetch(
    `http://127.0.0.1:${workerAddress.port}/api/findings/${validationDraft.id}`,
    {
      method: "PATCH",
      headers: { ...applicationHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ assigneeEmail: "reviewer@example.com" })
    }
  );
  const assignmentText = await assignmentResponse.text();
  assert.equal(assignmentResponse.status, 200, assignmentText);
  assert.equal((JSON.parse(assignmentText) as { assigneeEmail: string }).assigneeEmail, "reviewer@example.com");
  const repeatedAssignmentResponse = await fetch(
    `http://127.0.0.1:${workerAddress.port}/api/findings/${validationDraft.id}`,
    {
      method: "PATCH",
      headers: { ...applicationHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ assigneeEmail: "reviewer@example.com" })
    }
  );
  assert.equal(repeatedAssignmentResponse.status, 200, await repeatedAssignmentResponse.text());
  assert.equal(
    database.prepare("SELECT COUNT(*) AS count FROM finding_activity WHERE finding_id = ? AND kind = 'assignee_changed'")
      .get(validationDraft.id)?.count,
    1,
    "a no-op assignment does not create duplicate activity"
  );
  const commentResponse = await fetch(
    `http://127.0.0.1:${workerAddress.port}/api/findings/${validationDraft.id}/comments`,
    {
      method: "POST",
      headers: { ...applicationHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "I verified the fix and assigned follow-up review." })
    }
  );
  const commentText = await commentResponse.text();
  assert.equal(commentResponse.status, 201, commentText);
  assert.equal((JSON.parse(commentText) as { actorName: string }).actorName, "Local administrator");
  const missingCommentResponse = await fetch(
    `http://127.0.0.1:${workerAddress.port}/api/findings/${validationDraft.id}/comments`,
    {
      method: "POST",
      headers: { ...applicationHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({})
    }
  );
  assert.equal(missingCommentResponse.status, 400, await missingCommentResponse.text());
  const collaborationResponse = await fetch(
    `http://127.0.0.1:${workerAddress.port}/api/findings/${validationDraft.id}`,
    { headers: applicationHeaders }
  );
  const collaborationText = await collaborationResponse.text();
  assert.equal(collaborationResponse.status, 200, collaborationText);
  const collaborationDetail = JSON.parse(collaborationText) as {
    assigneeEmail: string;
    activity: Array<{ kind: string; actorName: string; body: string | null; toValue: string | null }>;
  };
  assert.equal(collaborationDetail.assigneeEmail, "reviewer@example.com");
  assert.deepEqual(collaborationDetail.activity.slice(0, 2).map(({ kind, actorName, body, toValue }) => ({
    kind, actorName, body, toValue
  })), [
    {
      kind: "comment",
      actorName: "Local administrator",
      body: "I verified the fix and assigned follow-up review.",
      toValue: null
    },
    {
      kind: "assignee_changed",
      actorName: "Local administrator",
      body: null,
      toValue: "reviewer@example.com"
    }
  ]);
  const validationDraftUrl = `http://127.0.0.1:${workerAddress.port}/api/findings/${validationDraft.publicNumber}`;
  const fractionalSeverity = 5.123456789012345;
  database.prepare("UPDATE findings SET severity = ? WHERE id = ?").run(fractionalSeverity, validationDraft.id);
  const severityResponse = await fetch(validationDraftUrl, {
    method: "PATCH",
    headers: { ...applicationHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ severity: 8 })
  });
  const severityText = await severityResponse.text();
  assert.equal(severityResponse.status, 200, severityText);
  assert.equal((JSON.parse(severityText) as { severity: number }).severity, 8);
  assert.deepEqual({ ...database.prepare(`SELECT kind, actor_type, actor_id, actor_name, from_value, to_value
    FROM finding_activity WHERE finding_id = ? ORDER BY created_at DESC LIMIT 1`).get(validationDraft.id) }, {
    kind: "severity_changed",
    actor_type: "user",
    actor_id: "password-admin",
    actor_name: "Local administrator",
    from_value: findingSeverityScoreLabel(fractionalSeverity),
    to_value: "8.0"
  });
  const repeatedSeverityResponse = await fetch(validationDraftUrl, {
    method: "PATCH",
    headers: { ...applicationHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ severity: 8 })
  });
  assert.equal(repeatedSeverityResponse.status, 200, await repeatedSeverityResponse.text());
  assert.equal(
    database.prepare("SELECT COUNT(*) AS count FROM finding_activity WHERE finding_id = ? AND kind = 'severity_changed'")
      .get(validationDraft.id)?.count,
    1,
    "a no-op severity update does not create duplicate activity"
  );
  let releaseAssigneeLookup = () => {};
  const assigneeLookupRelease = new Promise<void>((resolve) => {
    releaseAssigneeLookup = resolve;
  });
  let signalAssigneeLookupEntered = () => {};
  const assigneeLookupEntered = new Promise<void>((resolve) => {
    signalAssigneeLookupEntered = resolve;
  });
  assigneeLookupGate = { entered: signalAssigneeLookupEntered, release: assigneeLookupRelease };
  const staleSameValuePatch = fetch(validationDraftUrl, {
    method: "PATCH",
    headers: { ...applicationHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ severity: 8, assigneeEmail: "reviewer@example.com" })
  });
  await assigneeLookupEntered;
  const concurrentSeverityResponse = await fetch(validationDraftUrl, {
    method: "PATCH",
    headers: { ...applicationHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ severity: 6 })
  });
  const concurrentSeverityText = await concurrentSeverityResponse.text();
  releaseAssigneeLookup();
  assert.equal(concurrentSeverityResponse.status, 200, concurrentSeverityText);
  const staleSameValueResponse = await staleSameValuePatch;
  assigneeLookupGate = null;
  const staleSameValueText = await staleSameValueResponse.text();
  assert.equal(staleSameValueResponse.status, 200, staleSameValueText);
  assert.equal((JSON.parse(staleSameValueText) as { severity: number }).severity, 8);
  assert.deepEqual(database.prepare(`SELECT from_value, to_value FROM finding_activity
    WHERE finding_id = ? AND kind = 'severity_changed' ORDER BY rowid DESC LIMIT 2`)
    .all(validationDraft.id).map((row) => ({ ...row })), [
    { from_value: "6.0", to_value: "8.0" },
    { from_value: "8.0", to_value: "6.0" }
  ]);
  const archiveResponse = await fetch(validationDraftUrl, { method: "DELETE", headers: applicationHeaders });
  const archiveText = await archiveResponse.text();
  assert.equal(archiveResponse.status, 200, archiveText);
  assert.deepEqual(JSON.parse(archiveText), { archived: true });
  const archivedDetailResponse = await fetch(
    validationDraftUrl,
    { headers: applicationHeaders }
  );
  const archivedDetailText = await archivedDetailResponse.text();
  assert.equal(archivedDetailResponse.status, 200, archivedDetailText);
  const archivedDetail = JSON.parse(archivedDetailText) as {
    id: string;
    archivedAt: string;
    artifacts: Array<{ filename: string }>;
  };
  assert.equal(archivedDetail.id, validationDraft.id);
  assert.equal(typeof archivedDetail.archivedAt, "string");
  assert.deepEqual(archivedDetail.artifacts.map(({ filename }) => filename), [
    "first-attempt.spec.ts",
    "second-attempt.spec.ts",
    "replacement-inconclusive.spec.ts",
    "replacement-promoted.spec.ts",
    "replacement-inconsistent.spec.ts",
    "replacement-fixed.spec.ts",
    "replacement-platform-retry.spec.ts"
  ]);
  const archivedUpdateResponse = await fetch(
    validationDraftUrl,
    {
      method: "PATCH",
      headers: { ...applicationHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ severity: 2 })
    }
  );
  const archivedUpdateText = await archivedUpdateResponse.text();
  assert.equal(archivedUpdateResponse.status, 200, archivedUpdateText);
  const archivedUpdate = JSON.parse(archivedUpdateText) as { severity: number };
  assert.equal(archivedUpdate.severity, 2);
  assert.equal(database.prepare("SELECT severity FROM findings WHERE id = ?").get(validationDraft.id)?.severity, 2);
  const archivedStatusUpdate = await api(`/findings/${validationDraft.id}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "fixed" })
  }) as { status: string };
  assert.equal(archivedStatusUpdate.status, "fixed");
  const archivedListResponse = await fetch(
    `http://127.0.0.1:${workerAddress.port}/api/findings`,
    { headers: applicationHeaders }
  );
  const archivedListText = await archivedListResponse.text();
  assert.equal(archivedListResponse.status, 200, archivedListText);
  const archivedList = JSON.parse(archivedListText) as { findings: Array<{ id: string }> };
  assert.equal(archivedList.findings.some(({ id }) => id === validationDraft.id), false);
  const repeatedArchiveResponse = await fetch(validationDraftUrl, { method: "DELETE", headers: applicationHeaders });
  assert.equal(repeatedArchiveResponse.status, 404, await repeatedArchiveResponse.text());
} finally {
  workerServer.close();
  await once(workerServer, "close");
}
assert.deepEqual({ ...database.prepare("SELECT outcome, summary, error FROM repro_runs WHERE id = ?")
  .get(fixVerification.reproRunId) }, {
  outcome: "inconclusive",
  summary: "Fix verification did not produce a video.",
  error: "A conclusive fix verification must include a non-empty runner video."
});
assert.equal(database.prepare("SELECT status FROM findings WHERE id = ?").get(validationDraft.id)?.status, "fixed");

const staleAuthKey = "auth/profile_discovery/stale.json.enc";
await artifacts.put(staleAuthKey, await encryptJson(bindings.BUGSPRAY_DATA_KEY, { cookies: [], origins: [] }));
database.prepare(`UPDATE auth_profiles
  SET status = 'ready', storage_state_object_key = ? WHERE id = 'profile_discovery'`).run(staleAuthKey);
database.prepare(`INSERT INTO findings
  (id, title, description, url, severity, status, repro_steps, tags, requires_auth, auth_profile_id, created_at, updated_at)
  VALUES ('finding_auth_repro', 'Authenticated repro', 'Checks automatic reauthentication.',
    'https://app.example.com/revenue/risk', 5, 'open', '[]', '[]', 1, 'profile_discovery', ?, ?)`).run(
  new Date().toISOString(),
  new Date().toISOString()
);
const authScriptKey = "findings/finding_auth_repro/repro.spec.ts";
await artifacts.put(authScriptKey, Buffer.from("// authenticated repro"));
database.prepare(`INSERT INTO artifacts
  (id, finding_id, kind, filename, size_bytes, object_key, created_at)
  VALUES ('artifact_auth_repro', 'finding_auth_repro', 'repro_script', 'repro.spec.ts', 22, ?, ?)`).run(
  authScriptKey,
  new Date().toISOString()
);
database.prepare(`INSERT INTO repro_runs
  (id, finding_id, started_at, created_artifacts, runner_status, repro_script_artifact_id)
  VALUES ('repro_auth_refresh', 'finding_auth_repro', ?, '[]', 'queued', 'artifact_auth_repro')`).run(new Date().toISOString());
const authRunnerToken = "auth-runner-token";
database.prepare(`INSERT INTO runner_jobs
  (id, kind, repro_run_id, status, token_hash, token_expires_at, created_at)
  VALUES ('runner_auth_refresh', 'repro', 'repro_auth_refresh', 'queued', ?, ?, ?)`).run(
  await hashToken(authRunnerToken),
  new Date(Date.now() + 60_000).toISOString(),
  new Date().toISOString()
);
database.prepare(`INSERT INTO repro_runs
  (id, finding_id, started_at, created_artifacts, runner_status, repro_script_artifact_id)
  VALUES ('repro_auth_outage', 'finding_auth_repro', ?, '[]', 'queued', 'artifact_auth_repro')`).run(new Date().toISOString());
const outageRunnerToken = "outage-runner-token";
database.prepare(`INSERT INTO runner_jobs
  (id, kind, repro_run_id, status, token_hash, token_expires_at, created_at)
  VALUES ('runner_auth_outage', 'repro', 'repro_auth_outage', 'running', ?, ?, ?)`).run(
  await hashToken(outageRunnerToken),
  new Date(Date.now() + 60_000).toISOString(),
  new Date().toISOString()
);
database.prepare(`INSERT INTO repro_runs
  (id, finding_id, started_at, created_artifacts, runner_status, repro_script_artifact_id)
  VALUES ('repro_loading_timeout', 'finding_auth_repro', ?, '[]', 'queued', 'artifact_auth_repro')`).run(new Date().toISOString());
const loadingTimeoutRunnerToken = "loading-timeout-runner-token";
database.prepare(`INSERT INTO runner_jobs
  (id, kind, repro_run_id, status, token_hash, token_expires_at, created_at)
  VALUES ('runner_loading_timeout', 'repro', 'repro_loading_timeout', 'running', ?, ?, ?)`).run(
  await hashToken(loadingTimeoutRunnerToken),
  new Date(Date.now() + 60_000).toISOString(),
  new Date().toISOString()
);
const authWorkerApp = createWorkerApp(bindings, async () => {});
const authWorkerServer = authWorkerApp.listen(0, "127.0.0.1");
await once(authWorkerServer, "listening");
const authWorkerAddress = authWorkerServer.address();
assert.ok(authWorkerAddress && typeof authWorkerAddress === "object");
const authRunnerHeaders = {
  Authorization: `Bearer ${authRunnerToken}`,
  "X-Bugspray-Tenant": bindings.BUGSPRAY_TENANT_ID,
  "Content-Type": "application/json"
};
try {
  const authBundleResponse = await fetch(
    `http://127.0.0.1:${authWorkerAddress.port}/api/internal/repro-runs/runner_auth_refresh/bundle`,
    { headers: authRunnerHeaders }
  );
  const authBundle = await authBundleResponse.json() as {
    automaticReauth?: { username: string; password: string };
    verifyUrl?: string;
  };
  assert.equal(authBundleResponse.status, 200);
  assert.equal(authBundle.verifyUrl, "https://app.example.com/revenue/risk");
  assert.ok(Date.parse(String(database.prepare(
    "SELECT token_expires_at FROM runner_jobs WHERE id = 'runner_auth_refresh'"
  ).get()?.token_expires_at)) > Date.now() + 14 * 60_000);
  assert.deepEqual(authBundle.automaticReauth, {
    username: "test@example.com",
    password: "test-password",
    allowedOrigins: ["https://auth.example.com"]
  });
  const refreshedState = {
    cookies: [{ name: "session", value: "valid", domain: "app.example.com", path: "/" }],
    origins: []
  };
  const authStateResponse = await fetch(
    `http://127.0.0.1:${authWorkerAddress.port}/api/internal/repro-runs/runner_auth_refresh/auth-state`,
    { method: "PUT", headers: authRunnerHeaders, body: JSON.stringify(refreshedState) }
  );
  assert.equal(authStateResponse.status, 200, await authStateResponse.text());
  const refreshedKey = String(database.prepare("SELECT storage_state_object_key FROM auth_profiles WHERE id = 'profile_discovery'").get()?.storage_state_object_key);
  assert.notEqual(refreshedKey, staleAuthKey);
  assert.equal(objects.has(staleAuthKey), false);
  assert.deepEqual(
    await decryptJson(bindings.BUGSPRAY_DATA_KEY, new TextDecoder().decode(objects.get(refreshedKey))),
    refreshedState
  );
  const outageFailure = "Application unavailable during authentication validation: request to https://api.example.com failed (net::ERR_FAILED).";
  const outageRun = database.prepare("SELECT repro_run_id FROM runner_jobs WHERE id='runner_auth_outage'").get()!;
  database.prepare(`INSERT INTO slack_retest_requests
    (id,team_id,channel_id,message_ts,thread_ts,user_id,authorized_at,finding_id,repro_run_id,state)
    VALUES ('slack-platform-retry','TTEAM','CISSUES','900.000001','900.000001','UQA',?, 'finding_auth_repro',?,'waiting')`)
    .run(new Date().toISOString(), String(outageRun.repro_run_id));
  const outageCompletionResponse = await fetch(
    `http://127.0.0.1:${authWorkerAddress.port}/api/internal/repro-runs/runner_auth_outage/complete`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${outageRunnerToken}`,
        "X-Bugspray-Tenant": bindings.BUGSPRAY_TENANT_ID,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        outcome: "failed_to_run",
        summary: "Authentication validation could not reach the application.",
        error: outageFailure,
        exitCode: null,
        artifactIds: []
      })
    }
  );
  assert.equal(outageCompletionResponse.status, 200, await outageCompletionResponse.text());
  assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM repro_runs
    WHERE finding_id = 'finding_auth_repro' AND platform_retry = 1`).get()?.count, 1);
  const trackedRetry = database.prepare("SELECT repro_run_id,state FROM slack_retest_requests WHERE id='slack-platform-retry'").get()!;
  assert.equal(trackedRetry.state, "waiting");
  assert.equal(trackedRetry.repro_run_id, database.prepare(`SELECT id FROM repro_runs
    WHERE finding_id='finding_auth_repro' AND platform_retry=1`).get()!.id,
  "The automatic retry must remain attached to the original Slack completion request");
  // Read by job rather than as the last message: a completion also wakes other queued jobs.
  const newestAuthRetryMessage = () => {
    const retry = database.prepare(`SELECT runner_jobs.id FROM runner_jobs
      JOIN repro_runs ON repro_runs.id = runner_jobs.repro_run_id
      WHERE repro_runs.finding_id = 'finding_auth_repro' AND repro_runs.platform_retry = 1
      ORDER BY repro_runs.rowid DESC LIMIT 1`).get() as { id: string };
    const index = queuedJobs.map((message) => message.jobId).lastIndexOf(retry.id);
    return { message: queuedJobs[index]!, delaySeconds: queuedJobDelays[index] };
  };
  assert.equal(newestAuthRetryMessage().delaySeconds, 120);
  assert.deepEqual({ ...database.prepare(`SELECT status, error, reauth_failure_count
    FROM auth_profiles WHERE id = 'profile_discovery'`).get() }, {
    status: "ready",
    error: null,
    reauth_failure_count: 0
  });
  const loadingTimeoutCompletionUrl =
    `http://127.0.0.1:${authWorkerAddress.port}/api/internal/repro-runs/runner_loading_timeout/complete`;
  const loadingTimeoutCompletionInit = {
    method: "POST",
    headers: {
      Authorization: `Bearer ${loadingTimeoutRunnerToken}`,
      "X-Bugspray-Tenant": bindings.BUGSPRAY_TENANT_ID,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      outcome: "inconclusive",
      summary: "Could not verify the settled final state.",
      error: "expect(locator).toBeVisible() failed\n\nLocator: getByRole('button', { name: 'Segments' })\nTimeout: 5000ms",
      exitCode: 0,
      artifactIds: []
    })
  };
  const loadingTimeoutCompletionResponses = await Promise.all([
    fetch(loadingTimeoutCompletionUrl, loadingTimeoutCompletionInit),
    fetch(loadingTimeoutCompletionUrl, loadingTimeoutCompletionInit)
  ]);
  for (const response of loadingTimeoutCompletionResponses) {
    assert.equal(response.status, 200, await response.text());
  }
  assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM repro_runs
    WHERE finding_id = 'finding_auth_repro' AND platform_retry = 1`).get()?.count, 2);
  assert.equal(newestAuthRetryMessage().delaySeconds, 120);
  const loadingRetryMessage = newestAuthRetryMessage().message;
  database.prepare(`INSERT INTO repro_runs
    (id, finding_id, started_at, finished_at, outcome, created_artifacts, runner_status, repro_script_artifact_id)
    VALUES ('repro_newer_canonical', 'finding_auth_repro', ?, ?, 'not_reproduced', '[]', 'finished', 'artifact_auth_repro')`).run(
    new Date().toISOString(),
    new Date().toISOString()
  );
  database.prepare(`UPDATE findings SET status = 'fixed', last_repro_run_id = 'repro_newer_canonical'
    WHERE id = 'finding_auth_repro'`).run();
  const staleRetryCompletionResponse = await fetch(
    `http://127.0.0.1:${authWorkerAddress.port}/api/internal/repro-runs/${loadingRetryMessage.jobId}/complete`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${loadingRetryMessage.token}`,
        "X-Bugspray-Tenant": bindings.BUGSPRAY_TENANT_ID,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        outcome: "reproduced",
        summary: "The delayed retry reproduced the older state.",
        error: null,
        exitCode: 0,
        artifactIds: []
      })
    }
  );
  assert.equal(staleRetryCompletionResponse.status, 200, await staleRetryCompletionResponse.text());
  assert.deepEqual({ ...database.prepare("SELECT status, last_repro_run_id FROM findings WHERE id = 'finding_auth_repro'")
    .get() }, { status: "fixed", last_repro_run_id: "repro_newer_canonical" });
  const authFailure = "Automatic reauthentication failed: Invalid credentials.";
  const authCompletionUrl =
    `http://127.0.0.1:${authWorkerAddress.port}/api/internal/repro-runs/runner_auth_refresh/complete`;
  const authCompletionInit = {
    method: "POST",
    headers: authRunnerHeaders,
    body: JSON.stringify({
      outcome: "failed_to_run",
      summary: "Authentication state is invalid.",
      error: authFailure,
      exitCode: null,
      artifactIds: []
    })
  };
  const authCompletionResponses = await Promise.all([
    fetch(authCompletionUrl, authCompletionInit),
    fetch(authCompletionUrl, authCompletionInit)
  ]);
  for (const response of authCompletionResponses) {
    assert.equal(response.status, 200, await response.text());
  }
  assert.deepEqual({ ...database.prepare(`SELECT status, error, reauth_failure_count
    FROM auth_profiles WHERE id = 'profile_discovery'`).get() }, {
    status: "expired",
    error: authFailure,
    reauth_failure_count: 1
  });
} finally {
  authWorkerServer.close();
  await once(authWorkerServer, "close");
}

for (const [runId, status] of [["repro_profile_running", "running"], ["repro_profile_queued", "queued"]]) {
  database.prepare(`INSERT INTO repro_runs
    (id, finding_id, started_at, created_artifacts, runner_status)
    VALUES (?, 'finding_auth_repro', ?, '[]', ?)`
  ).run(runId, "2026-01-02T00:00:00.000Z", status);
  database.prepare(`INSERT INTO runner_jobs
    (id, kind, repro_run_id, status, token_hash, token_expires_at, created_at)
    VALUES (?, 'repro', ?, ?, ?, ?, ?)`
  ).run(`job_${runId}`, runId, status, "token-hash", "2026-01-02T01:00:00.000Z", "2026-01-02T00:00:00.000Z");
}
assert.equal(await runnerCapacityAvailable(bindings.DB, "job_repro_profile_queued"), false);
database.prepare("UPDATE runner_jobs SET status = 'finished' WHERE id LIKE 'job_repro_profile_%'").run();
database.prepare("UPDATE repro_runs SET runner_status = 'finished' WHERE id LIKE 'repro_profile_%'").run();

database.prepare(`INSERT INTO repro_runs
  (id, finding_id, started_at, created_artifacts, runner_status)
  VALUES (?, ?, ?, '[]', 'running')`
).run("repro_worker_cancel", created.id, "2026-01-02T00:00:00.000Z");
database.prepare(`INSERT INTO runner_jobs
  (id, kind, repro_run_id, status, token_hash, token_expires_at, created_at)
  VALUES (?, 'repro', ?, 'running', ?, ?, ?)`
).run("job_worker_cancel", "repro_worker_cancel", "token-hash", "2026-01-02T01:00:00.000Z", "2026-01-02T00:00:00.000Z");
assert.equal(await runnerCapacityAvailable(bindings.DB, "queued_job"), true);
database.prepare("UPDATE discovery_sessions SET status = 'running', finished_at = NULL WHERE id = ?").run(discovery.id);
for (const [id, status] of [["job_capacity_1", "running"], ["job_capacity_2", "starting"]]) {
  database.prepare(`INSERT INTO runner_jobs
    (id, kind, repro_run_id, status, token_hash, token_expires_at, created_at)
    VALUES (?, 'repro', ?, ?, ?, ?, ?)`
  ).run(id, "repro_worker_cancel", status, "token-hash", "2026-01-02T01:00:00.000Z", "2026-01-02T00:00:00.000Z");
}
assert.equal(await runnerCapacityAvailable(bindings.DB, "queued_job"), false);
assert.equal(await runnerCapacityAvailable(bindings.DB, "job_worker_cancel"), true);
assert.equal(await runnerCapacityAvailable(bindings.DB, "job_capacity_2"), true);
for (const [runId, jobId, createdAt] of [
  ["repro_queue_ahead", "job_queue_ahead", "0000-01-01T00:00:00.000Z"],
  ["repro_queue_target", "job_queue_target", "0001-01-01T00:00:00.000Z"]
]) {
  database.prepare(`INSERT INTO repro_runs
    (id, finding_id, started_at, created_artifacts, runner_status)
    VALUES (?, ?, ?, '[]', 'queued')`
  ).run(runId, created.id, createdAt);
  database.prepare(`INSERT INTO runner_jobs
    (id, kind, repro_run_id, status, token_hash, token_expires_at, created_at)
    VALUES (?, 'repro', ?, 'queued', ?, ?, ?)`
  ).run(jobId, runId, "token-hash", "2026-01-02T01:00:00.000Z", createdAt);
}
assert.deepEqual(await runnerQueueState(bindings.DB, "repro_queue_target"), {
  runnerStatus: "queued",
  queuePosition: 2,
  activeWorkers: 4,
  workerCapacity: 4
});
database.prepare("UPDATE runner_jobs SET status = 'starting' WHERE id = 'job_queue_target'").run();
assert.equal((await runnerQueueState(bindings.DB, "repro_queue_target")).runnerStatus, "starting");
database.prepare("UPDATE runner_jobs SET status = 'finished' WHERE id IN ('job_queue_ahead', 'job_queue_target')").run();
database.prepare("UPDATE repro_runs SET runner_status = 'finished' WHERE id IN ('repro_queue_ahead', 'repro_queue_target')").run();
assert.equal(runnerTokenExpiration(Date.parse("2026-01-02T00:00:00.000Z")), "2026-01-02T00:15:00.000Z");
database.prepare(`INSERT INTO runner_jobs
  (id, kind, repro_run_id, status, token_hash, token_expires_at, created_at)
  VALUES (?, 'repro', ?, 'queued', ?, ?, ?)`
).run("job_capacity_deferred", "repro_worker_cancel", "token-hash", "2026-01-02T01:00:00.000Z", "2026-01-02T00:00:00.000Z");
const queuedBeforeDeferral = queuedJobs.length;
assert.equal(await deferRunnerForCapacity(bindings, {
  jobId: "job_capacity_deferred",
  tenantId: bindings.BUGSPRAY_TENANT_ID,
  token: "capacity-token"
}, false, Date.parse("2026-01-02T00:00:00.000Z")), true);
assert.equal(queuedJobs.length, queuedBeforeDeferral + 1);
assert.equal(queuedJobs.at(-1)?.jobId, "job_capacity_deferred");
assert.equal(queuedJobDelays.at(-1), 15);
assert.equal(database.prepare("SELECT token_expires_at FROM runner_jobs WHERE id = ?")
  .get("job_capacity_deferred")?.token_expires_at, "2026-01-02T00:15:00.000Z");
database.prepare(
  "UPDATE runner_jobs SET status = 'starting', claim_expires_at = ? WHERE id = ?"
).run("2026-01-01T23:59:59.999Z", "job_capacity_deferred");
assert.equal(await deferRunnerForCapacity(bindings, {
  jobId: "job_capacity_deferred",
  tenantId: bindings.BUGSPRAY_TENANT_ID,
  token: "capacity-token"
}, false, Date.parse("2026-01-02T00:00:00.000Z")), true);
assert.deepEqual(
  { ...database.prepare("SELECT status, token_expires_at, claim_expires_at FROM runner_jobs WHERE id = ?")
    .get("job_capacity_deferred") },
  { status: "queued", token_expires_at: "2026-01-02T00:15:00.000Z", claim_expires_at: null },
  "an abandoned claim returns to queued before its delayed capacity retry"
);
database.prepare("UPDATE runner_jobs SET status = 'finished' WHERE id = ?").run("job_capacity_deferred");
assert.equal(await deferRunnerForCapacity(bindings, {
  jobId: "job_capacity_deferred",
  token: "capacity-token"
}, false), false);
assert.equal(queuedJobs.length, queuedBeforeDeferral + 2);
database.prepare(`INSERT INTO discovery_sessions
  (id, auth_profile_id, status, token_hash, token_expires_at, created_at, last_active_at, idle_expires_at, hard_expires_at)
  VALUES (?, 'profile_discovery', 'queued', ?, ?, ?, ?, ?, ?)`
).run("discovery_capacity_deferred", "token-hash", "2026-01-02T01:00:00.000Z", "2026-01-02T00:00:00.000Z",
  "2026-01-02T00:00:00.000Z", "2026-01-02T01:00:00.000Z", "2026-01-02T01:00:00.000Z");
assert.equal(await deferRunnerForCapacity(bindings, {
  jobId: "discovery_capacity_deferred",
  token: "capacity-token"
}, true, Date.parse("2026-01-02T00:00:00.000Z")), true);
assert.equal(database.prepare("SELECT token_expires_at FROM discovery_sessions WHERE id = ?")
  .get("discovery_capacity_deferred")?.token_expires_at, "2026-01-02T00:15:00.000Z");
database.prepare("UPDATE discovery_sessions SET status = 'finished' WHERE id = ?").run("discovery_capacity_deferred");
database.prepare("UPDATE discovery_sessions SET status = 'finished', finished_at = ? WHERE id = ?")
  .run("2026-01-02T00:00:02.000Z", discovery.id);
database.prepare("UPDATE runner_jobs SET status = 'finished', finished_at = ? WHERE id LIKE 'job_capacity_%'")
  .run("2026-01-02T00:00:02.000Z");
let stoppedJob = "";
assert.deepEqual(await cancelWorkerRepro(bindings, "repro_worker_cancel", async (jobId) => { stoppedJob = jobId; }), { cancelled: true });
assert.equal(stoppedJob, "job_worker_cancel");
const cancelledRun = database.prepare("SELECT outcome, summary, runner_status, finished_at FROM repro_runs WHERE id = ?").get("repro_worker_cancel") as Record<string, unknown>;
assert.equal(cancelledRun.outcome, "cancelled");
assert.equal(cancelledRun.summary, "Stopped by user.");
assert.equal(cancelledRun.runner_status, "finished");
assert.ok(cancelledRun.finished_at);
assert.equal((database.prepare("SELECT status FROM runner_jobs WHERE id = ?").get("job_worker_cancel") as Record<string, unknown>).status, "finished");
assert.equal(await runnerCapacityAvailable(bindings.DB, "queued_job"), true);
assert.deepEqual(await cancelWorkerRepro(bindings, "repro_worker_cancel", async () => assert.fail("finished jobs must not stop twice")), { cancelled: true });

const staleParityKey = "auth/profile_discovery/parity-stale.json.enc";
await artifacts.put(staleParityKey, await encryptJson(bindings.BUGSPRAY_DATA_KEY, { cookies: [], origins: [] }));
database.prepare(`UPDATE auth_profiles
  SET status = 'ready', storage_state_object_key = ?, reauth_failure_count = 0, reauth_blocked_until = NULL
  WHERE id = 'profile_discovery'`).run(staleParityKey);
const parityDiscovery = await api("/discovery-sessions", {
  method: "POST",
  body: JSON.stringify({ profileId: "profile_discovery", sourceRunId: "run_auth_parity" })
}) as { id: string };
database.prepare("UPDATE discovery_sessions SET status = 'running', started_at = ? WHERE id = ?")
  .run(new Date().toISOString(), parityDiscovery.id);
discoveryStorageState = {
  cookies: [{ name: "session", value: "fresh", domain: "app.example.com", path: "/" }],
  origins: [{
    origin: "https://app.example.com",
    localStorage: [{ name: "access-token", value: "mutation-enabled" }]
  }]
};
await api("/findings", {
  method: "POST",
  body: JSON.stringify({
    metadata: {
      ...validationMetadata,
      title: "Authenticated discovery parity",
      sourceRunId: "run_auth_parity",
      requiresAuth: true,
      authProfileId: "profile_discovery"
    },
    inlineFiles: validationFiles
  })
});
const parityKey = String(database.prepare(
  "SELECT storage_state_object_key FROM auth_profiles WHERE id = 'profile_discovery'"
).get()?.storage_state_object_key);
assert.equal(parityKey, staleParityKey, "submitting a finding must not adopt another discovery's mutable state");
assert.equal(objects.has(staleParityKey), true);
database.prepare("DELETE FROM artifacts WHERE kind IN ('video', 'screenshot')").run();
database.prepare(`INSERT INTO findings
  (id, title, description, severity, status, repro_steps, created_at, updated_at)
  VALUES ('finding_historical_media', 'Historical media', '', 5, 'fixed', '[]', ?, ?)`)
  .run("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
const addHistoricalRun = (
  id: string,
  finishedAt: string,
  summary: string,
  createdArtifacts: string[],
  verificationPullRequestUrl: string | null = null
) => database.prepare(`INSERT INTO repro_runs
  (id, finding_id, started_at, finished_at, outcome, summary, created_artifacts, runner_status,
   repro_script_artifact_id, verification_pull_request_url)
  VALUES (?, 'finding_historical_media', ?, ?, 'inconclusive', ?, ?, 'finished', 'script_historical', ?)`)
  .run(id, finishedAt, finishedAt, summary, JSON.stringify(createdArtifacts), verificationPullRequestUrl);
const addHistoricalArtifact = (id: string, runId: string, kind: string) => {
  const objectKey = `runs/${runId}/${id}`;
  database.prepare(`INSERT INTO artifacts
    (id, repro_run_id, kind, filename, size_bytes, object_key, created_at)
    VALUES (?, ?, ?, ?, 1, ?, ?)`)
    .run(id, runId, kind, `${id}.bin`, objectKey, "2026-01-01T00:00:00.000Z");
  objects.set(objectKey, Uint8Array.of(1));
  return objectKey;
};
addHistoricalRun(
  "run_historical_first",
  "2026-01-01T00:00:01.000Z",
  "Same result.",
  ["video_historical_first", "screenshot_historical_first"]
);
const firstVideoKey = addHistoricalArtifact("video_historical_first", "run_historical_first", "video");
addHistoricalArtifact("screenshot_historical_first", "run_historical_first", "screenshot");
addHistoricalRun(
  "run_historical_duplicate",
  "2026-01-01T00:00:02.000Z",
  "Same result.",
  ["video_historical_duplicate", "screenshot_historical_duplicate", "trace_historical_duplicate"]
);
const duplicateVideoKey = addHistoricalArtifact("video_historical_duplicate", "run_historical_duplicate", "video");
const duplicateScreenshotKey = addHistoricalArtifact(
  "screenshot_historical_duplicate",
  "run_historical_duplicate",
  "screenshot"
);
const duplicateTraceKey = addHistoricalArtifact("trace_historical_duplicate", "run_historical_duplicate", "trace");
addHistoricalRun(
  "run_historical_changed",
  "2026-01-01T00:00:03.000Z",
  "Changed result.",
  ["video_historical_changed"]
);
const changedVideoKey = addHistoricalArtifact("video_historical_changed", "run_historical_changed", "video");
addHistoricalRun(
  "run_historical_screenshot_duplicate",
  "2026-01-01T00:00:04.000Z",
  "Changed result.",
  ["screenshot_historical_duplicate_only"]
);
const duplicateOnlyScreenshotKey = addHistoricalArtifact(
  "screenshot_historical_duplicate_only",
  "run_historical_screenshot_duplicate",
  "screenshot"
);
addHistoricalRun(
  "run_historical_verification",
  "2026-01-01T00:00:05.000Z",
  "Changed result.",
  ["video_historical_verification"],
  "https://github.com/SynclyUS/bugspray/pull/1"
);
const verificationVideoKey = addHistoricalArtifact(
  "video_historical_verification",
  "run_historical_verification",
  "video"
);

assert.equal(await backfillHistoricalReproMedia(bindings, "2026-01-02T00:00:00.000Z"), 3);
assert.equal(objects.has(duplicateVideoKey), false);
assert.equal(objects.has(duplicateScreenshotKey), false);
assert.equal(objects.has(duplicateOnlyScreenshotKey), false);
assert.equal(objects.has(firstVideoKey), true);
assert.equal(objects.has(changedVideoKey), true);
assert.equal(objects.has(duplicateTraceKey), true);
assert.equal(objects.has(verificationVideoKey), true);
assert.equal(database.prepare("SELECT COUNT(*) AS count FROM artifacts WHERE id IN (?, ?, ?)")
  .get("video_historical_duplicate", "screenshot_historical_duplicate", "screenshot_historical_duplicate_only")?.count, 0);
assert.equal(database.prepare("SELECT created_artifacts FROM repro_runs WHERE id = ?")
  .get("run_historical_duplicate")?.created_artifacts, '["trace_historical_duplicate"]');
assert.equal(database.prepare("SELECT repro_media_backfilled_at FROM settings WHERE id = 1")
  .get()?.repro_media_backfilled_at, "2026-01-02T00:00:00.000Z");
assert.equal(await backfillHistoricalReproMedia(bindings, "2026-01-03T00:00:00.000Z"), null);

addHistoricalRun(
  "run_historical_logs",
  "2026-01-01T00:00:06.000Z",
  "Runner logs.",
  ["stdout_historical", "stderr_historical", "trace_historical_logs", "stdout_recent"]
);
const historicalStdoutKey = addHistoricalArtifact("stdout_historical", "run_historical_logs", "stdout");
const historicalStderrKey = addHistoricalArtifact("stderr_historical", "run_historical_logs", "stderr");
const historicalTraceKey = addHistoricalArtifact("trace_historical_logs", "run_historical_logs", "trace");
const recentStdoutKey = addHistoricalArtifact("stdout_recent", "run_historical_logs", "stdout");
database.prepare("UPDATE artifacts SET created_at = ? WHERE id = ?")
  .run("2026-01-15T00:00:00.000Z", "stdout_recent");
addHistoricalRun("run_active_logs", "2026-01-01T00:00:07.000Z", "Active runner logs.", ["stdout_active"]);
database.prepare("UPDATE repro_runs SET finished_at = NULL, runner_status = 'running' WHERE id = ?")
  .run("run_active_logs");
const activeStdoutKey = addHistoricalArtifact("stdout_active", "run_active_logs", "stdout");
assert.equal(await pruneExpiredReproLogs(bindings, new Date("2026-02-01T00:00:00.000Z")), 2);
assert.equal(objects.has(historicalStdoutKey), false);
assert.equal(objects.has(historicalStderrKey), false);
assert.equal(objects.has(historicalTraceKey), true);
assert.equal(objects.has(recentStdoutKey), true);
assert.equal(objects.has(activeStdoutKey), true);
assert.equal(database.prepare("SELECT created_artifacts FROM repro_runs WHERE id = ?")
  .get("run_historical_logs")?.created_artifacts, '["trace_historical_logs","stdout_recent"]');

const previewStateKey = "auth/profile_preview/state.json.enc";
const previewStorageState = {
  cookies: [{ name: "auth0", value: "session", domain: "auth.example.com", path: "/" }],
  origins: [{ origin: "https://app.example.com", localStorage: [{ name: "seen", value: "1" }] }]
};
await artifacts.put(previewStateKey, await encryptJson(bindings.BUGSPRAY_DATA_KEY, previewStorageState));
database.prepare(`INSERT INTO auth_profiles
  (id, name, login_url, verify_url, status, storage_state_object_key, created_at, updated_at)
  VALUES ('profile_preview', 'Preview profile', 'https://app.example.com/login',
          'https://app.example.com/home?tab=all', 'ready', ?, ?, ?)`)
  .run(previewStateKey, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");

const previewWorkerApp = createWorkerApp(bindings, async () => {});
const previewWorkerServer = previewWorkerApp.listen(0, "127.0.0.1");
await once(previewWorkerServer, "listening");
const previewWorkerAddress = previewWorkerServer.address();
assert.ok(previewWorkerAddress && typeof previewWorkerAddress === "object");
const previewBaseUrl = `http://127.0.0.1:${previewWorkerAddress.port}`;
const discoveryBundle = async (session: { id: string }) => {
  const message = queuedJobs.find((candidate) => candidate.jobId === session.id);
  assert.ok(message, `no queued runner job for ${session.id}`);
  const response = await fetch(`${previewBaseUrl}/api/internal/repro-runs/${session.id}/bundle`, {
    headers: { Authorization: `Bearer ${message.token}`, "X-Bugspray-Tenant": bindings.BUGSPRAY_TENANT_ID }
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return text;
};
// Configuring preview origins is an administrator action, so a service token must not reach it.
const previewOriginsUrl = `${previewBaseUrl}/api/auth-profiles/profile_preview/preview-origins`;
const previewOriginsRequest = (patterns: unknown, headers: Record<string, string>) => fetch(previewOriginsUrl, {
  method: "PUT",
  headers: { Origin: bindings.QA_SUITE_PUBLIC_URL, "Content-Type": "application/json", ...headers },
  body: JSON.stringify({ previewOriginPatterns: patterns })
});
const adminLogin = await fetch(`${previewBaseUrl}/api/session`, {
  method: "POST",
  headers: { Origin: bindings.QA_SUITE_PUBLIC_URL, "Content-Type": "application/json" },
  body: JSON.stringify({ password: bindings.BUGSPRAY_ADMIN_PASSWORD })
});
assert.equal(adminLogin.status, 200, await adminLogin.text());
const adminCookie = String(adminLogin.headers.getSetCookie()[0]).split(";")[0];
const setPreviewOrigins = (patterns: unknown) => previewOriginsRequest(patterns, { Cookie: adminCookie });
const startPreviewSession = (body: Record<string, unknown>) => api("/discovery-sessions", {
  method: "POST",
  body: JSON.stringify({ profileId: "profile_preview", ...body })
}) as Promise<{ id: string; applicationOrigin: string | null }>;

try {
  // A profile defaults to permitting no override, so an override is refused before it is parsed.
  assert.deepEqual(
    (await api("/auth-profiles/profile_preview") as { previewOriginPatterns: string[] }).previewOriginPatterns,
    []
  );
  for (const applicationUrl of [
    "https://pr-1234.next.syncly-dev.net",
    "https://app.example.com",
    "not a url"
  ]) {
    await assert.rejects(
      () => startPreviewSession({ applicationUrl }),
      /does not permit a preview origin override/,
      applicationUrl
    );
  }

  // Default sessions pin the profile origin while preserving the discovery bundle and auth state.
  database.prepare("UPDATE auth_profiles SET verify_url = ? WHERE id = 'profile_preview'")
    .run("https://app.example.com/home?tab=all#saved-view");
  const baselineSession = await startPreviewSession({});
  assert.equal(baselineSession.applicationOrigin, "https://app.example.com");
  assert.equal(await discoveryBundle(baselineSession), JSON.stringify({
    mode: "discovery",
    loginUrl: "https://app.example.com/login",
    verifyUrl: "https://app.example.com/home?tab=all#saved-view",
    authStateOrigin: "https://app.example.com",
    allowedOrigin: "https://app.example.com"
  }));
  await api(`/discovery-sessions/${baselineSession.id}`, { method: "DELETE" });
  database.prepare("UPDATE auth_profiles SET verify_url = ? WHERE id = 'profile_preview'")
    .run("https://app.example.com/home?tab=all");

  // Configuring patterns is an operator action, and the grammar is enforced at the route.
  const tokenAttempt = await previewOriginsRequest(["https://pr-*.next.syncly-dev.net"], {
    Authorization: `Bearer ${bindings.QA_SUITE_TOKEN}`
  });
  assert.equal(tokenAttempt.status, 403, await tokenAttempt.text());
  // No operator request can allowlist the identity provider or a tenant application: the route
  // rejects those patterns outright rather than storing something that would later match.
  for (const pattern of [
    "https://*.syncly-dev.net",
    "https://*.next.syncly-dev.net",
    "https://auth.syncly-dev.net",
    "https://acme.next.syncly-dev.net",
    "https://devcorpx10.next.syncly-dev.net",
    "https://*.example.co.uk"
  ]) {
    const rejectedPatterns = await setPreviewOrigins([pattern]);
    assert.equal(rejectedPatterns.status, 400, `${pattern}: ${await rejectedPatterns.text()}`);
    assert.deepEqual(
      (await api("/auth-profiles/profile_preview") as { previewOriginPatterns: string[] }).previewOriginPatterns,
      [],
      pattern
    );
  }
  const configured = await setPreviewOrigins(["https://pr-*.next.syncly-dev.net"]);
  const configuredBody = await configured.text();
  assert.equal(configured.status, 200, configuredBody);
  assert.deepEqual(
    (JSON.parse(configuredBody) as { previewOriginPatterns: string[] }).previewOriginPatterns,
    ["https://pr-*.next.syncly-dev.net"]
  );

  // An override outside the configured patterns is still refused. The configured wildcard covers
  // pull-request numbers on this suffix and nothing else, so every tenant application under the
  // same suffix stays out of reach with preview sweeps switched on.
  for (const applicationUrl of [
    "https://acme.next.syncly-dev.net/",
    "https://lumon.next.syncly-dev.net/",
    "https://syncly.next.syncly-dev.net/",
    "https://devcorpx10.next.syncly-dev.net/",
    "https://evil.pr-1234.next.syncly-dev.net/",
    "https://auth.syncly-dev.net/",
    "https://pr-abc.next.syncly-dev.net/",
    "https://pr-1234x.next.syncly-dev.net/",
    "http://pr-1234.next.syncly-dev.net/",
    "https://pr-1234.next.syncly-dev.net:8443/"
  ]) {
    await assert.rejects(
      () => startPreviewSession({ applicationUrl }),
      /does not match this authentication profile's preview origins/,
      applicationUrl
    );
  }
  await assert.rejects(() => startPreviewSession({ applicationUrl: "not a url" }), /absolute HTTPS URL/);

  // A matching override replaces the single allowed origin and rebases the verify path onto it.
  const previewSession = await startPreviewSession({
    applicationUrl: "https://pr-1234.next.syncly-dev.net/findings/42"
  });
  assert.equal(previewSession.applicationOrigin, "https://pr-1234.next.syncly-dev.net");
  assert.deepEqual(JSON.parse(await discoveryBundle(previewSession)), {
    mode: "discovery",
    loginUrl: "https://app.example.com/login",
    verifyUrl: "https://pr-1234.next.syncly-dev.net/home?tab=all",
    authStateOrigin: "https://app.example.com",
    allowedOrigin: "https://pr-1234.next.syncly-dev.net"
  });
  await api(`/discovery-sessions/${previewSession.id}`, { method: "DELETE" });

  // Clearing the patterns returns the profile to permitting no override.
  assert.equal((await setPreviewOrigins([])).status, 200);
  await assert.rejects(
    () => startPreviewSession({ applicationUrl: "https://pr-1234.next.syncly-dev.net" }),
    /does not permit a preview origin override/
  );
} finally {
  previewWorkerServer.close();
  await once(previewWorkerServer, "close");
}

// --- admission is a claim, not a poll ------------------------------------------------------
//
// The consumer used to ask `runnerCapacityAvailable` and then take the slot in a second
// statement, which is only safe while `max_concurrency: 1` serialises every batch. Now that the
// queue runs a batch per pool slot, the last free slot has to go to exactly one of the jobs
// asking for it, so the test and the claim are one conditional UPDATE. Everything above has
// finished with the pool, so these quiesce it and drive `claimRunnerSlot` directly.
database.prepare("UPDATE runner_jobs SET status = 'finished' WHERE status != 'finished'").run();
database.prepare("UPDATE discovery_sessions SET status = 'finished' WHERE status != 'finished'").run();
database.prepare(`INSERT INTO findings
  (id, title, description, url, severity, status, repro_steps, tags, requires_auth, auth_profile_id, created_at, updated_at)
  VALUES ('finding_claim_open', 'Unauthenticated claim', 'Needs no stored session.',
    'https://app.example.com/records', 5, 'open', '[]', '[]', 0, NULL, ?, ?)`
).run(new Date().toISOString(), new Date().toISOString());

function addClaimJob(id: string, findingId: string) {
  database.prepare(`INSERT INTO repro_runs
    (id, finding_id, started_at, created_artifacts, runner_status)
    VALUES (?, ?, '2026-01-02T00:00:00.000Z', '[]', 'queued')`
  ).run(`repro_${id}`, findingId);
  database.prepare(`INSERT INTO runner_jobs
    (id, kind, repro_run_id, status, token_hash, token_expires_at, created_at)
    VALUES (?, 'repro', ?, 'queued', 'token-hash', '2026-01-02T01:00:00.000Z', '2026-01-02T00:00:00.000Z')`
  ).run(id, `repro_${id}`);
}

function claimJobStatus(id: string) {
  return String((database.prepare("SELECT status FROM runner_jobs WHERE id = ?").get(id) as { status: string }).status);
}

for (let index = 0; index <= RUNNER_ACTIVE_LIMIT; index += 1) addClaimJob(`job_claim_${index}`, "finding_claim_open");
const claimNow = Date.parse("2026-01-02T00:00:00.000Z");
const claimExpiresAt = runnerClaimExpiration(claimNow);

// The pool admits exactly RUNNER_ACTIVE_LIMIT jobs. The next one waits rather than overrunning
// the container instances the deployment is sized for.
for (let index = 0; index < RUNNER_ACTIVE_LIMIT; index += 1) {
  assert.equal(await claimRunnerSlot(bindings.DB, `job_claim_${index}`, false, claimNow), "claimed");
  assert.equal(claimJobStatus(`job_claim_${index}`), "starting");
}
assert.equal(
  await claimRunnerSlot(bindings.DB, "job_claim_0", false, claimNow + 1),
  "claimed_elsewhere",
  "a live starting claim belongs to its first delivery"
);
assert.equal(
  await runnerClaimIsCurrent(bindings.DB, "job_claim_0", false, claimExpiresAt, claimNow + 1),
  true,
  "the delivery owns the live lease it just claimed"
);
database.prepare("UPDATE runner_jobs SET status = 'running' WHERE id = 'job_claim_0'").run();
assert.equal(
  await runnerClaimIsCurrent(bindings.DB, "job_claim_0", false, claimExpiresAt, claimNow + 1),
  true,
  "the claim remains owned until post-start bookkeeping finishes"
);
database.prepare("UPDATE runner_jobs SET status = 'starting' WHERE id = 'job_claim_0'").run();
assert.equal(
  await runnerClaimIsCurrent(bindings.DB, "job_claim_0", false, claimExpiresAt, Date.parse(claimExpiresAt)),
  false,
  "an expired lease no longer authorizes container startup"
);
const queuedBeforeClaimRecovery = queuedJobs.length;
assert.equal(await deferRunnerForClaimRecovery(bindings, {
  jobId: "job_claim_0",
  tenantId: bindings.BUGSPRAY_TENANT_ID,
  token: "capacity-token"
}, false, claimNow + 1), true);
assert.equal(queuedJobs.length, queuedBeforeClaimRecovery + 1);
assert.equal(queuedJobs.at(-1)?.jobId, "job_claim_0");
assert.equal(queuedJobDelays.at(-1), RUNNER_CLAIM_TTL_SECONDS);
database.prepare("UPDATE runner_jobs SET claim_expires_at = ? WHERE id = 'job_claim_0'")
  .run(new Date(claimNow - 1).toISOString());
assert.equal(
  await claimRunnerSlot(bindings.DB, "job_claim_0", false, claimNow),
  "claimed",
  "an expired starting claim can recover after its consumer disappears"
);
assert.equal(
  await claimRunnerSlot(bindings.DB, `job_claim_${RUNNER_ACTIVE_LIMIT}`, false, claimNow),
  "no_capacity"
);
assert.equal(Number((await resetRunnerClaimForRetry(
  bindings.DB,
  "job_claim_0",
  false,
  claimExpiresAt,
  "container allocation failed"
)).meta.changes || 0), 1);
assert.equal(claimJobStatus("job_claim_0"), "queued");
assert.equal(await claimRunnerSlot(bindings.DB, "job_claim_0", false, claimNow), "claimed");
database.prepare("UPDATE runner_jobs SET status = 'finished' WHERE id = 'job_claim_0'").run();
assert.equal(Number((await resetRunnerClaimForRetry(
  bindings.DB,
  "job_claim_0",
  false,
  claimExpiresAt,
  "late failure after cancellation"
)).meta.changes || 0), 0, "a cancelled claim cannot be resurrected for retry");
assert.equal(claimJobStatus("job_claim_0"), "finished");
assert.equal(
  claimJobStatus(`job_claim_${RUNNER_ACTIVE_LIMIT}`),
  "queued",
  "a refused claim leaves the job queued so redelivery can retry it"
);

// One slot frees, and two jobs ask for it. Exactly one may have it -- the interleaving that
// serialising the whole consumer used to be what prevented.
database.prepare("UPDATE runner_jobs SET status = 'finished' WHERE id = 'job_claim_0'").run();
addClaimJob("job_claim_rival", "finding_claim_open");
assert.equal(await claimRunnerSlot(bindings.DB, `job_claim_${RUNNER_ACTIVE_LIMIT}`, false, claimNow), "claimed");
assert.equal(await claimRunnerSlot(bindings.DB, "job_claim_rival", false, claimNow), "no_capacity");

// A job that is no longer waiting is dropped rather than deferred: redelivering it would start
// work another consumer already owns, and an unknown job id has nothing to wait for.
database.prepare("UPDATE runner_jobs SET status = 'finished' WHERE id = 'job_claim_rival'").run();
assert.equal(await claimRunnerSlot(bindings.DB, "job_claim_rival", false, claimNow), "unavailable");
assert.equal(await claimRunnerSlot(bindings.DB, "job_claim_missing", false, claimNow), "unavailable");

// Profile exclusivity survives the move into the claim, and is not the numeric limit in disguise:
// two replays of findings behind one auth profile drive the same stored session, so the second
// waits with the pool nearly empty, while an unauthenticated replay is not held up by either.
database.prepare("UPDATE runner_jobs SET status = 'finished' WHERE status != 'finished'").run();
addClaimJob("job_claim_profile_a", "finding_auth_repro");
addClaimJob("job_claim_profile_b", "finding_auth_repro");
addClaimJob("job_claim_noauth", "finding_claim_open");
assert.equal(await claimRunnerSlot(bindings.DB, "job_claim_profile_a", false, claimNow), "claimed");
assert.equal(await claimRunnerSlot(bindings.DB, "job_claim_profile_b", false, claimNow), "no_capacity");
assert.equal(await claimRunnerSlot(bindings.DB, "job_claim_noauth", false, claimNow), "claimed");

const catalogReviewer = createWorkerMcpApiRequest(bindings, undefined, "reviewer", { type: "user", id: "catalog-reviewer", email: "reviewer@example.com", name: "Reviewer" });
const catalogCreated = await catalogReviewer("/products", { method: "POST", body: JSON.stringify({ requestId: "worker-product", name: "Worker product" }) }) as { result: { id: string } };
const catalogReadOnly = createWorkerMcpApiRequest(bindings, undefined, "read_only", { type: "user", id: "catalog-reader", email: "reader@example.com", name: "Reader" });
assert.equal((await catalogReadOnly(`/products/${catalogCreated.result.id}`) as { author: string }).author, "user:catalog-reviewer");
await assert.rejects(catalogReadOnly("/products", { method: "POST", body: JSON.stringify({ requestId: "worker-denied", name: "Denied" }) }), /role cannot perform/);
await assert.rejects(catalogReadOnly(`/products/${catalogCreated.result.id}`, { method: "PATCH", body: JSON.stringify({ requestId: "worker-denied", expectedVersion: 1, name: "Denied" }) }), /role cannot perform/);
assert.equal((await catalogReadOnly("/products") as { capabilities: { canCreateProduct: boolean } }).capabilities.canCreateProduct, false);
const videoArea = await catalogReviewer(`/products/${catalogCreated.result.id}/areas`, { method: "POST", body: JSON.stringify({ requestId: "worker-video-area", name: "Reference clips" }) }) as { result: { id: string } };
const videoWorkflow = await catalogReviewer(`/product-areas/${videoArea.result.id}/workflows`, { method: "POST", body: JSON.stringify({ requestId: "worker-video-workflow", name: "Reference workflow", behavior: "Open", expectedResult: "Visible" }) }) as { result: { id: string } };
const videoPath = `/product-workflows/${videoWorkflow.result.id}/videos`;
const videoInput = { requestId: "worker-video", expectedVersion: 1, title: "Synthetic MP4", video: await videoFixture() };
await assert.rejects(catalogReadOnly(videoPath, { method: "POST", body: JSON.stringify(videoInput) }), /role cannot perform/);
await catalogReviewer(videoPath, { method: "POST", body: JSON.stringify(videoInput) });
const videoDescriptors = await catalogReadOnly(videoPath) as { items: { artifactId: string; url: string }[] };
assert.equal(videoDescriptors.items.length, 1);
assert.doesNotMatch(JSON.stringify(videoDescriptors), /object_key|storage_key|storagePath|dataBase64/);
const workflowDownload = await catalogReadOnly(`${videoPath}/${videoDescriptors.items[0].artifactId}/download`, { method: "POST", body: "{}" }) as { downloadUrl: string };
for (const method of ["GET", "HEAD"]) {
  const response = await createWorkerArtifactResponse(new Request(workflowDownload.downloadUrl, { method, headers: { Range: "bytes=0-15" } }), bindings);
  assert.equal(response.status, 206); assert.equal(response.headers.get("Content-Length"), "16");
  assert.equal((await response.arrayBuffer()).byteLength, method === "HEAD" ? 0 : 16);
}
await assert.rejects(catalogReadOnly(`${videoPath}/${detail.artifacts[0].id}/download`, { method: "POST", body: "{}" }), /not found/);
// This is the exact normal-playback access seam: verification resolves current membership each time.
const member = { id: "video-member", email: "video-member@example.com", name: "Video member" };
database.prepare("INSERT INTO tenant_memberships(email,role,created_at,updated_at) VALUES (?,'read_only','now','now')").run(member.email);
const playback = new Request(`${bindings.QA_SUITE_PUBLIC_URL}${videoDescriptors.items[0].url}`, { headers: { "cf-access-jwt-assertion": "verified-at-seam" } });
const currentMembership = async () => resolveTenantMember(bindings, member);
assert.equal(await requestHasReadAccess(playback, "", bindings.QA_SUITE_TOKEN, currentMembership), true);
database.prepare("DELETE FROM tenant_memberships WHERE email = ?").run(member.email);
assert.equal(await requestHasReadAccess(playback, "", bindings.QA_SUITE_TOKEN, currentMembership), false);
// Issued capabilities deliberately remain usable until their five-minute expiry.
assert.equal((await createWorkerArtifactResponse(new Request(workflowDownload.downloadUrl), bindings)).status, 200);
// A broken legacy script can be repaired without losing the draft or bypassing publication.
database.prepare("UPDATE settings SET auto_create_linear_issues = 0, auto_create_github_issues = 0 WHERE id = 1").run();
const repairDraft = await api("/findings", {
  method: "POST",
  body: JSON.stringify({ metadata: { ...validationMetadata, title: "Legacy script repair", notifySlack: false }, inlineFiles: validationFiles })
}) as { id: string; reproRunId: string };
const legacyRepairRun = database.prepare("SELECT * FROM repro_runs WHERE id = ?").get(repairDraft.reproRunId) as Record<string, unknown>;
database.prepare("UPDATE findings SET repro_validation_status = 'platform_error' WHERE id = ?").run(repairDraft.id);
database.prepare("UPDATE repro_runs SET runner_status = 'finished', outcome = 'failed_to_run' WHERE id = ?").run(repairDraft.reproRunId);
const repairedSteps = ["Open Settings", "Select the control", "Observe the disabled control"];
const repairedSource = validValidationScript.replace('await test.step("Repro 2",',
  'await test.step("Repro 2", async () => { await page.getByText("Bug").click(); });\n  await test.step("Repro 3",');
const repairInput = {
  reproSteps: repairedSteps,
  reproScript: { filename: "repaired.spec.ts", dataBase64: Buffer.from(repairedSource).toString("base64") }
};
const repairPath = `/findings/${repairDraft.id}/repro-validation`;
for (const invalidInput of [
  { reproSteps: repairedSteps },
  { ...repairInput, reproSteps: [] },
  { ...repairInput, reproSteps: ["Only one marker"] }
]) {
  await assert.rejects(() => api(repairPath, { method: "POST", body: JSON.stringify(invalidInput) }), /reproSteps|preflight/);
  assert.equal(database.prepare("SELECT repro_validation_status FROM findings WHERE id = ?").get(repairDraft.id)?.repro_validation_status, "platform_error");
}
const originalRepairPut = artifacts.put;
for (const status of ["platform_error", "action_required"]) {
  database.prepare("UPDATE findings SET repro_validation_status = ? WHERE id = ?").run(status, repairDraft.id);
  artifacts.put = async () => { throw new Error("Repair storage unavailable"); };
  try {
    await assert.rejects(() => api(repairPath, { method: "POST", body: JSON.stringify(repairInput) }), /Repair storage unavailable/);
    assert.equal(database.prepare("SELECT repro_validation_status FROM findings WHERE id = ?").get(repairDraft.id)?.repro_validation_status, status);
  } finally {
    artifacts.put = originalRepairPut;
  }
  failNextBatch = true;
  await assert.rejects(() => api(repairPath, { method: "POST", body: JSON.stringify(repairInput) }), /Injected finding batch failure/);
  const rolledBackDraft = database.prepare("SELECT repro_validation_status, repro_steps FROM findings WHERE id = ?").get(repairDraft.id)!;
  assert.equal(rolledBackDraft.repro_validation_status, status);
  assert.deepEqual(JSON.parse(String(rolledBackDraft.repro_steps)), metadata.reproSteps);
}
database.prepare("UPDATE findings SET repro_validation_status = 'platform_error' WHERE id = ?").run(repairDraft.id);
let repairUploadEntered!: () => void;
let releaseRepairUpload!: () => void;
const repairUploadStarted = new Promise<void>((resolve) => { repairUploadEntered = resolve; });
const repairUploadRelease = new Promise<void>((resolve) => { releaseRepairUpload = resolve; });
artifacts.put = async (key, value) => {
  repairUploadEntered();
  await repairUploadRelease;
  return originalRepairPut(key, value);
};
let repairedRunId: string;
try {
  const repairRequest = api(repairPath, { method: "POST", body: JSON.stringify(repairInput) });
  await repairUploadStarted;
  await api(`/findings/${repairDraft.id}`, { method: "PATCH", body: JSON.stringify({ severity: 6.2 }) });
  await assert.rejects(() => api(repairPath, { method: "POST", body: JSON.stringify(repairInput) }), /Only an action_required or platform_error/);
  releaseRepairUpload();
  repairedRunId = (await repairRequest as { reproRunId: string }).reproRunId;
} finally {
  releaseRepairUpload();
  artifacts.put = originalRepairPut;
}
const repairedRun = database.prepare("SELECT * FROM repro_runs WHERE id = ?").get(repairedRunId) as Record<string, unknown>;
assert.equal(repairedRun.validation_attempt, 2);
assert.equal(repairedRun.platform_retry, 0);
assert.notEqual(repairedRun.repro_script_artifact_id, legacyRepairRun.repro_script_artifact_id);
assert.ok(database.prepare("SELECT id FROM artifacts WHERE id = ?").get(String(legacyRepairRun.repro_script_artifact_id)));
const repairedFinding = await api(`/findings/${repairDraft.id}`) as FindingDetail;
assert.deepEqual(repairedFinding.reproSteps, repairedSteps);
assert.equal(repairedFinding.severity, 6.2);
assert.equal(repairedFinding.notifySlack, false);
await artifacts.put("runs/repaired/video.webm", Uint8Array.of(1));
database.prepare(`INSERT INTO artifacts (id, repro_run_id, kind, filename, mime_type, size_bytes, object_key, created_at)
  VALUES ('artifact_repaired_video', ?, 'video', 'video.webm', 'video/webm', 1, 'runs/repaired/video.webm', ?)`)
  .run(repairedRunId, new Date().toISOString());
database.prepare("UPDATE repro_runs SET outcome = 'reproduced' WHERE id = ?").run(repairedRunId);
await completeWorkerReproValidation(bindings, repairedRun, "reproduced");
assert.equal(database.prepare("SELECT repro_validation_status FROM findings WHERE id = ?").get(repairDraft.id)?.repro_validation_status, "pending");
await completeValidationConfirmation(repairedRun, "reproduced");
assert.equal(database.prepare("SELECT repro_validation_status FROM findings WHERE id = ?").get(repairDraft.id)?.repro_validation_status, "passed");
assert.equal(database.prepare("SELECT active_repro_script_artifact_id FROM findings WHERE id = ?").get(repairDraft.id)?.active_repro_script_artifact_id, repairedRun.repro_script_artifact_id);
assert.ok(database.prepare("SELECT id FROM repro_runs WHERE id = ?").get(repairDraft.reproRunId));
database.prepare("UPDATE findings SET repro_validation_status = 'platform_error' WHERE id = ?").run(repairDraft.id);
queueSendFailure = true;
let failedRepairQueue: { reproRunId: string; reproValidationStatus: string };
try {
  failedRepairQueue = await api(repairPath, { method: "POST", body: JSON.stringify(repairInput) }) as typeof failedRepairQueue;
} finally {
  queueSendFailure = false;
}
assert.equal(failedRepairQueue.reproValidationStatus, "platform_error");
const failedQueueRun = database.prepare("SELECT * FROM repro_runs WHERE id = ?").get(failedRepairQueue.reproRunId) as Record<string, unknown>;
assert.equal(failedQueueRun.outcome, "failed_to_run");
assert.equal(failedQueueRun.validation_attempt, 3);
assert.ok(database.prepare("SELECT id FROM artifacts WHERE id = ?").get(String(failedQueueRun.repro_script_artifact_id)));
assert.deepEqual(JSON.parse(String(database.prepare("SELECT repro_steps FROM findings WHERE id = ?").get(repairDraft.id)?.repro_steps)), repairedSteps);
const originalRepairQueueSend = bindings.REPRO_QUEUE.send;
bindings.REPRO_QUEUE.send = async () => {
  failNextBatch = true;
  throw new Error("Queue failed after persistence");
};
try {
  await assert.rejects(() => api(repairPath, { method: "POST", body: JSON.stringify(repairInput) }), /Injected finding batch failure/);
  const persistedRepair = database.prepare(`SELECT a.object_key FROM artifacts a
    JOIN findings f ON f.id = a.finding_id
    JOIN repro_runs r ON r.id = f.last_repro_run_id AND r.repro_script_artifact_id = a.id
    WHERE f.id = ?`).get(repairDraft.id)!;
  assert.ok(objects.has(String(persistedRepair.object_key)), "Committed repair artifacts survive a queue-status write failure");
} finally {
  bindings.REPRO_QUEUE.send = originalRepairQueueSend;
}
// A committed canonical run survives a queue outage without creating a second run/job.
database.exec("UPDATE runner_jobs SET status='finished'; UPDATE discovery_sessions SET status='finished'");
database.exec("UPDATE settings SET slack_team_id='TTEAM',slack_channel_id='CWORKER' WHERE id=1");
database.prepare(`INSERT OR REPLACE INTO tenant_memberships (email,role,created_at,updated_at)
  VALUES ('slack-recovery@example.com','reviewer',?,?)`).run(new Date().toISOString(), new Date().toISOString());
const recoveryOrigin = { team_id: "TTEAM", channel_id: "CWORKER", message_ts: "901.000001" };
await rememberSlackRetestOrigin(createD1CatalogStore(bindings.DB), {
  ...recoveryOrigin, thread_ts: recoveryOrigin.message_ts, user_id: "URECOVERY"
});
globalThis.fetch = async input => {
  assert.match(String(input), /users.info$/);
  return Response.json({ ok: true, user: { profile: { email: "slack-recovery@example.com" } } });
};
try {
  const retests = workerSlackRetests(bindings);
  // This fixture has no Slack queue binding; persisted intent must still be recoverable.
  await assert.rejects(retests.request({ findingId: repairDraft.id, slackMessage: recoveryOrigin }));
  const request = database.prepare("SELECT id,repro_run_id FROM slack_retest_requests WHERE message_ts=?").get(recoveryOrigin.message_ts)!;
  queueSendFailure = true;
  await assert.rejects(retests.process(String(request.id)), /queue/i);
  queueSendFailure = false;
  await retests.process(String(request.id));
  assert.equal(database.prepare("SELECT state FROM slack_retest_requests WHERE id=?").get(String(request.id))!.state, "waiting");
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM repro_runs WHERE id=?").get(String(request.repro_run_id))!.count, 1);
  const job = database.prepare("SELECT id FROM runner_jobs WHERE repro_run_id=?").get(String(request.repro_run_id))!;
  assert.ok(queuedJobs.some(message => message.jobId === job.id), "The existing canonical job must be re-enqueued after recovery");
} finally {
  queueSendFailure = false;
  globalThis.fetch = originalFetch;
}
database.close();
console.log("Worker MCP adapter self-check passed");
