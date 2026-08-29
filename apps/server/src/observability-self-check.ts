import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { AdminMetrics } from "../../shared/types.js";
import { hashToken, type BugsprayBindings } from "./cloudflare-storage.js";
import { createSqliteD1 } from "./sqlite-d1-self-check.js";
import { createWorkerApp, createWorkerArtifactResponse } from "./worker-app.js";
import {
  emitOperationalHealth,
  readOperationalHealth,
  requestIdFromHeader,
  shouldLogRequest,
  withFetchRequestTelemetry,
  writeStructuredError
} from "./observability.js";

const rootDir = path.resolve(import.meta.dirname, "../../..");
const database = new DatabaseSync(":memory:");
database.exec("PRAGMA foreign_keys = ON");
for (const file of (await readdir(path.join(rootDir, "migrations"))).filter((name) => name.endsWith(".sql")).sort()) {
  database.exec(await readFile(path.join(rootDir, "migrations", file), "utf8"));
}

let artifactChecks = 0;
const env = {
  DB: createSqliteD1(database),
  ARTIFACTS: {
    async list() {
      artifactChecks += 1;
      return { objects: [], truncated: false };
    }
  }
} as unknown as Pick<BugsprayBindings, "DB" | "ARTIFACTS">;
const now = Date.now();
const beforeNow = (milliseconds: number) => new Date(now - milliseconds).toISOString();
const afterNow = (milliseconds: number) => new Date(now + milliseconds).toISOString();
const healthy = await readOperationalHealth(env, { now, checkArtifacts: true });
assert.equal(healthy.ok, true);
assert.equal(healthy.status, "healthy");
assert.deepEqual(healthy.dependencies, { d1: "ok", r2: "ok" });
assert.equal(artifactChecks, 1);
assert.deepEqual(healthy.reasons, []);

const bindings = {
  ...env,
  REPRO_QUEUE: { async send() {} },
  BUGSPRAY_ADMIN_PASSWORD: "local-observability-password",
  BUGSPRAY_DATA_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  BUGSPRAY_TENANT_ID: "observability-self-check",
  BUGSPRAY_TENANT_NAME: "Observability self-check",
  QA_SUITE_PUBLIC_URL: "https://observability-self-check.bugspray.io",
  QA_SUITE_TOKEN: "local-observability-token-at-least-32-characters"
} as unknown as BugsprayBindings;
const managedReadToken = "managed-read-token-for-observability-self-check";
const managedSubmitToken = "managed-submit-token-for-observability-self-check";
for (const [id, token, scopes] of [
  ["monitor-read", managedReadToken, '["read"]'],
  ["monitor-submit", managedSubmitToken, '["submit"]']
] as const) {
  database.prepare(`INSERT INTO service_tokens
    (id, name, token_hash, scopes, expires_at, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, 'self-check', ?)`).run(
    id,
    id,
    await hashToken(token),
    scopes,
    afterNow(60 * 60 * 1000),
    beforeNow(1_000)
  );
}
database.prepare(`INSERT INTO service_tokens
  (id, name, token_hash, scopes, expires_at, created_by, created_at)
  VALUES ('expired-monitor', 'expired-monitor', 'expired-monitor-hash', '["read"]', ?, 'self-check', ?)`)
  .run(beforeNow(60 * 60 * 1000), beforeNow(2 * 60 * 60 * 1000));
let healthySnapshot: Record<string, unknown> | undefined;
const consoleLogBeforeSnapshot = console.log;
try {
  console.log = (entry) => { healthySnapshot = entry as Record<string, unknown>; };
  await emitOperationalHealth(bindings);
} finally {
  console.log = consoleLogBeforeSnapshot;
}
assert.equal(healthySnapshot?.event, "operational_health_snapshot");
assert.equal(healthySnapshot?.status, "healthy");
assert.deepEqual(healthySnapshot?.dependencies, { d1: "ok", r2: "ok" });

const app = createWorkerApp(bindings, async () => {});
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address === "object");
const origin = bindings.QA_SUITE_PUBLIC_URL;
assert.equal((await fetch(`http://127.0.0.1:${address.port}/api/operational-health`)).status, 401);
assert.equal((await fetch(`http://127.0.0.1:${address.port}/api/admin/metrics`)).status, 401);
for (const token of [bindings.QA_SUITE_TOKEN, managedReadToken]) {
  const response: Response = await fetch(`http://127.0.0.1:${address.port}/api/operational-health`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  assert.equal(response.status, 200, await response.text());
}
assert.equal((await fetch(`http://127.0.0.1:${address.port}/api/admin/metrics`, {
  headers: { Authorization: `Bearer ${bindings.QA_SUITE_TOKEN}` }
})).status, 403);
assert.equal((await fetch(`http://127.0.0.1:${address.port}/api/admin/metrics`, {
  headers: { Authorization: `Bearer ${managedReadToken}` }
})).status, 401);
assert.equal((await fetch(`http://127.0.0.1:${address.port}/api/operational-health`, {
  headers: { Authorization: `Bearer ${managedSubmitToken}` }
})).status, 401);
const login = await fetch(`http://127.0.0.1:${address.port}/api/session`, {
  method: "POST",
  headers: { Origin: origin, "Content-Type": "application/json", "X-Request-Id": "login-self-check" },
  body: JSON.stringify({ password: bindings.BUGSPRAY_ADMIN_PASSWORD })
});
assert.equal(login.status, 200, await login.text());
assert.equal(login.headers.get("x-request-id"), "login-self-check");
const cookie = login.headers.get("set-cookie")?.split(";")[0];
assert.ok(cookie);
const operationalResponse = await fetch(`http://127.0.0.1:${address.port}/api/operational-health`, {
  headers: { Origin: origin, Cookie: cookie, "X-Request-Id": "operational-self-check" }
});
const operationalText = await operationalResponse.text();
assert.equal(operationalResponse.status, 200, operationalText);
assert.equal(operationalResponse.headers.get("x-request-id"), "operational-self-check");
assert.deepEqual((JSON.parse(operationalText) as { dependencies: unknown }).dependencies, { d1: "ok", r2: "ok" });

const adminMetricsResponse = await fetch(`http://127.0.0.1:${address.port}/api/admin/metrics`, {
  headers: { Origin: origin, Cookie: cookie, "X-Request-Id": "admin-metrics-self-check" }
});
const adminMetricsText = await adminMetricsResponse.text();
assert.equal(adminMetricsResponse.status, 200, adminMetricsText);
const adminMetrics = JSON.parse(adminMetricsText) as {
  health: { dependencies: unknown };
  inventory: {
    findings: number;
    activeFindings: number;
    artifacts: number;
    artifactBytes: number;
    authProfiles: number;
    members: number;
    activeServiceTokens: number;
  };
  activity: { reproRuns: number; mcpCalls: number };
  ingestion: { total: number };
};
assert.deepEqual(adminMetrics.health.dependencies, { d1: "ok", r2: "ok" });
assert.deepEqual(adminMetrics.inventory, {
  findings: 0,
  activeFindings: 0,
  artifacts: 0,
  artifactBytes: 0,
  authProfiles: 0,
  members: 0,
  activeServiceTokens: 2
});
assert.equal(adminMetrics.activity.reproRuns, 0);
assert.equal(adminMetrics.activity.mcpCalls, 0);
assert.equal(adminMetrics.ingestion.total, 0);
for (const pathname of ["/api/admin/metrics/", "/API/ADMIN/METRICS"]) {
  const response: Response = await fetch(`http://127.0.0.1:${address.port}${pathname}`, {
    headers: { Origin: origin, Cookie: cookie }
  });
  assert.equal(response.status, 200, await response.text());
}

const elevatedMemberResponse = await fetch(`http://127.0.0.1:${address.port}/api/members`, {
  method: "POST",
  headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/json" },
  body: JSON.stringify({ email: "product-promoted@example.com", role: "admin" })
});
assert.equal(elevatedMemberResponse.status, 403, await elevatedMemberResponse.text());
assert.equal(database.prepare(
  "SELECT COUNT(*) AS count FROM tenant_memberships WHERE email = 'product-promoted@example.com'"
).get()?.count, 0);

database.prepare(`INSERT INTO tenant_memberships (email, role, created_at, updated_at)
  VALUES ('backend-admin@example.com', 'admin', ?, ?)`).run(beforeNow(1_000), beforeNow(1_000));
for (const init of [
  { method: "PATCH", body: JSON.stringify({ role: "reviewer" }) },
  { method: "DELETE" }
]) {
  const response: Response = await fetch(`http://127.0.0.1:${address.port}/api/members/backend-admin%40example.com`, {
    ...init,
    headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/json" }
  });
  assert.equal(response.status, 403, await response.text());
}
assert.equal(database.prepare(
  "SELECT role FROM tenant_memberships WHERE email = 'backend-admin@example.com'"
).get()?.role, "admin");

const reviewerResponse = await fetch(`http://127.0.0.1:${address.port}/api/members`, {
  method: "POST",
  headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/json" },
  body: JSON.stringify({ email: "reviewer-managed@example.com", role: "reviewer" })
});
assert.equal(reviewerResponse.status, 201, await reviewerResponse.text());
const readOnlyResponse = await fetch(`http://127.0.0.1:${address.port}/api/members/reviewer-managed%40example.com`, {
  method: "PATCH",
  headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/json" },
  body: JSON.stringify({ role: "read_only" })
});
assert.equal(readOnlyResponse.status, 200, await readOnlyResponse.text());
assert.equal(database.prepare(
  "SELECT role FROM tenant_memberships WHERE email = 'reviewer-managed@example.com'"
).get()?.role, "read_only");

const sampledRay = samplingKey(true);
let sampledRequestLog: Record<string, unknown> | undefined;
const originalConsoleLog = console.log;
try {
  console.log = (entry) => {
    if ((entry as { requestId?: string })?.requestId === "telemetry-self-check") {
      sampledRequestLog = entry as Record<string, unknown>;
    }
  };
  const response = await fetch(
    `http://127.0.0.1:${address.port}/api/health?member=alice%40example.com`,
    { headers: { "Cf-Ray": sampledRay, "X-Request-Id": "telemetry-self-check" } }
  );
  assert.equal(response.status, 200);
  await new Promise((resolve) => setImmediate(resolve));
} finally {
  console.log = originalConsoleLog;
}
assert.equal(sampledRequestLog?.event, "http_request");
assert.equal(sampledRequestLog?.path, "/api/health");
assert.doesNotMatch(JSON.stringify(sampledRequestLog), /alice|example\.com/);

let unsampledRequestLogged = false;
const consoleLogBeforeUnsampled = console.log;
try {
  console.log = (entry) => {
    if ((entry as { requestId?: string })?.requestId === "unsampled-self-check") {
      unsampledRequestLogged = true;
    }
  };
  const response = await fetch(`http://127.0.0.1:${address.port}/api/health`, {
    headers: { "Cf-Ray": samplingKey(false), "X-Request-Id": "unsampled-self-check" }
  });
  assert.equal(response.status, 200);
  await new Promise((resolve) => setImmediate(resolve));
} finally {
  console.log = consoleLogBeforeUnsampled;
}
assert.equal(unsampledRequestLogged, false);

let fetchRequestLog: Record<string, unknown> | undefined;
const originalConsoleWarn = console.warn;
try {
  console.warn = (entry) => { fetchRequestLog = entry as Record<string, unknown>; };
  const response = await withFetchRequestTelemetry(
    new Request("https://example.test/api/artifacts/private-id?signature=secret", {
      headers: { "X-Request-Id": "artifact-self-check" }
    }),
    bindings.BUGSPRAY_TENANT_ID,
    "/api/artifacts/:id",
    async () => new Response("rate limited", { status: 429 })
  );
  assert.equal(response.headers.get("x-request-id"), "artifact-self-check");
} finally {
  console.warn = originalConsoleWarn;
}
assert.equal(fetchRequestLog?.event, "http_request");
assert.equal(fetchRequestLog?.path, "/api/artifacts/:id");
assert.doesNotMatch(JSON.stringify(fetchRequestLog), /private-id|signature|secret/);

database.prepare(`INSERT INTO artifacts
  (id, kind, filename, size_bytes, object_key, created_at)
  VALUES ('artifact_failure', 'screenshot', 'failure.png', 1, 'artifact-failure', ?)`).run(beforeNow(1_000));
let artifactFailureLog: Record<string, unknown> | undefined;
const consoleErrorBeforeArtifactFailure = console.error;
try {
  console.error = (entry) => { artifactFailureLog = entry as Record<string, unknown>; };
  const response = await createWorkerArtifactResponse(
    new Request("https://observability-self-check.bugspray.io/api/artifacts/artifact_failure", {
      headers: {
        Authorization: `Bearer ${bindings.QA_SUITE_TOKEN}`,
        "X-Request-Id": "artifact-failure-self-check"
      }
    }),
    {
      ...bindings,
      ARTIFACTS: {
        ...bindings.ARTIFACTS,
        async get() {
          throw new Error("expected R2 artifact failure");
        }
      }
    } as unknown as BugsprayBindings
  );
  assert.equal(response.status, 500);
} finally {
  console.error = consoleErrorBeforeArtifactFailure;
}
assert.equal(artifactFailureLog?.event, "http_request_failed");
assert.equal(artifactFailureLog?.requestId, "artifact-failure-self-check");
assert.equal(artifactFailureLog?.path, "/api/artifacts/:id");

database.prepare(`INSERT INTO ingestion_events
  (id, created_at, outcome, details, metadata_fields, artifact_count)
  VALUES ('ingest_server_error', ?, 'server_error', '[]', '[]', 0)`).run(beforeNow(60_000));
database.prepare(`INSERT INTO findings
  (id, title, description, severity, status, repro_steps, created_at, updated_at)
  VALUES ('finding_stuck', 'Stuck repro', '', 5, 'open', '[]', ?, ?)`).run(
  beforeNow(2 * 60 * 60 * 1000),
  beforeNow(2 * 60 * 60 * 1000)
);
for (const [status, archivedAt] of [
  ["needs_review", null],
  ["in_progress", null],
  ["fixed", null],
  ["dismissed", null],
  ["duplicate", null],
  ["open", beforeNow(30_000)]
] as const) {
  database.prepare(`INSERT INTO findings
    (id, title, description, severity, status, repro_steps, created_at, updated_at, archived_at)
    VALUES (?, ?, '', 5, ?, '[]', ?, ?, ?)`).run(
    `finding_${status}_${archivedAt ? "archived" : "active"}`,
    `${status} finding`,
    status,
    beforeNow(60_000),
    beforeNow(60_000),
    archivedAt
  );
}
database.prepare(
  "UPDATE findings SET repro_validation_status = 'platform_error' WHERE id = 'finding_dismissed_active'"
).run();
database.prepare(`INSERT INTO repro_runs
  (id, finding_id, started_at, runner_status)
  VALUES ('repro_stuck', 'finding_stuck', ?, 'queued')`).run(beforeNow(2 * 60 * 60 * 1000));
for (const [id, findingId, outcome, attempt, platformRetry] of [
  ["repro_reproduced", "finding_needs_review_active", "reproduced", 1, 0],
  ["repro_not_reproduced", "finding_in_progress_active", "not_reproduced", 1, 0],
  ["repro_inconclusive", "finding_fixed_active", "inconclusive", 1, 0],
  ["repro_failed", "finding_dismissed_active", "failed_to_run", 2, 0],
  ["repro_cancelled", "finding_duplicate_active", "cancelled", 1, 0],
  ["repro_reproduced_second", "finding_in_progress_active", "reproduced", 2, 1]
] as const) {
  database.prepare(`INSERT INTO repro_runs
    (id, finding_id, started_at, finished_at, outcome, runner_status,
     validation_purpose, validation_attempt, platform_retry)
    VALUES (?, ?, ?, ?, ?, 'finished', 'submission', ?, ?)`).run(
    id,
    findingId,
    beforeNow(60_000),
    beforeNow(30_000),
    outcome,
    attempt,
    platformRetry
  );
}
database.prepare(`INSERT INTO runner_jobs
  (id, kind, repro_run_id, status, token_hash, token_expires_at, created_at)
  VALUES ('job_stuck', 'repro', 'repro_stuck', 'queued', 'hash', ?, ?)`).run(
  afterNow(60 * 60 * 1000),
  beforeNow(2 * 60 * 60 * 1000)
);
database.prepare(`INSERT INTO auth_profiles
  (id, name, login_url, verify_url, status, created_at, updated_at)
  VALUES ('profile_expired', 'Expired profile', 'https://app.example.com/login',
    'https://app.example.com', 'ready', ?, ?)`).run(
  beforeNow(2 * 60 * 60 * 1000),
  beforeNow(2 * 60 * 60 * 1000)
);
database.prepare(`INSERT INTO discovery_sessions
  (id, auth_profile_id, status, token_hash, token_expires_at, created_at, last_active_at,
   idle_expires_at, hard_expires_at)
  VALUES ('discovery_expired', 'profile_expired', 'running', 'hash', ?, ?, ?, ?, ?)`).run(
  afterNow(60 * 60 * 1000),
  beforeNow(2 * 60 * 60 * 1000),
  beforeNow(2 * 60 * 60 * 1000),
  beforeNow(60 * 60 * 1000),
  afterNow(60 * 60 * 1000)
);
database.prepare(`INSERT INTO discovery_container_events
  (id, discovery_session_id, event, created_at)
  VALUES ('event_recovery_failed', 'discovery_expired', 'recovery_failed', ?)`).run(beforeNow(2 * 60_000));
database.prepare(`INSERT INTO pr_runs
  (id, repository_id, repository, pull_request_number, pull_request_url, head_sha,
   trigger_source, status, created_at, updated_at)
  VALUES ('pr_stuck', 1, 'SynclyUS/bugspray', 123, 'https://github.com/SynclyUS/bugspray/pull/123',
    '0123456789abcdef0123456789abcdef01234567', 'label', 'running', ?, ?)`).run(
  beforeNow(3 * 60 * 60 * 1000),
  beforeNow(3 * 60 * 60 * 1000)
);
database.prepare(`INSERT INTO mcp_activity
  (id, tool_name, status, duration_ms, created_at)
  VALUES ('mcp_admin_metric', 'get_findings', 'success', 12, ?)`).run(beforeNow(30_000));
database.prepare(`INSERT INTO agent_feedback
  (id, feedback, created_at, updated_at)
  VALUES ('feedback_admin_metric', 'Add dashboard coverage', ?, ?)`).run(beforeNow(30_000), beforeNow(30_000));

const populatedAdminResponse = await fetch(`http://127.0.0.1:${address.port}/api/admin/metrics`, {
  headers: { Origin: origin, Cookie: cookie }
});
const populatedAdminText = await populatedAdminResponse.text();
assert.equal(populatedAdminResponse.status, 200, populatedAdminText);
const populatedAdmin = JSON.parse(populatedAdminText) as AdminMetrics;
assert.deepEqual(populatedAdmin.inventory, {
  findings: 7,
  activeFindings: 6,
  artifacts: 1,
  artifactBytes: 1,
  authProfiles: 1,
  members: 2,
  activeServiceTokens: 2
});
assert.deepEqual(populatedAdmin.findingStatuses, {
  needsReview: 1,
  open: 1,
  inProgress: 1,
  fixed: 1,
  dismissed: 1,
  duplicate: 1,
  archived: 1
});
assert.deepEqual(populatedAdmin.activity, {
  reproRuns: 7,
  activeReproRuns: 1,
  runnerJobs: 1,
  activeRunnerJobs: 1,
  discoverySessions: 1,
  activeDiscoverySessions: 1,
  prRuns: 1,
  activePrRuns: 1,
  mcpCalls: 1,
  agentFeedback: 1,
  openAgentFeedback: 1
});
assert.deepEqual(populatedAdmin.reproOutcomes, {
  reproduced: 2,
  notReproduced: 1,
  inconclusive: 1,
  failedToRun: 1,
  cancelled: 1,
  notRun: 0
});
assert.equal(populatedAdmin.ingestion.total, 1);
assert.deepEqual(populatedAdmin.ingestion.byOutcome, {
  success: 0,
  schema_error: 0,
  upload_error: 0,
  server_error: 1
});
assert.deepEqual(populatedAdmin.ingestion.reproValidation, {
  findings: 5,
  firstAttemptReproduced: 1,
  firstAttemptActionRequired: 3,
  agentRetries: 2,
  secondAttemptReproduced: 1,
  platformRetries: 1,
  platformErrors: 1
});

const degraded = await readOperationalHealth(env, { now });
assert.equal(degraded.ok, false);
assert.equal(degraded.status, "degraded");
assert.deepEqual(degraded.reasons, [
  "ingestion_server_errors",
  "stuck_repro_runs",
  "stuck_runner_jobs",
  "expired_discovery_sessions",
  "discovery_recovery_failures",
  "stuck_pr_runs"
]);
assert.equal(degraded.signals.recentIngestionErrors, 1);
assert.equal(degraded.signals.recentDiscoveryRecoveryFailures, 1);
assert.equal(degraded.windows.stuckJobMinutes, 30);
assert.equal(degraded.windows.stuckPrRunMinutes, 120);

const degradedResponse = await fetch(`http://127.0.0.1:${address.port}/api/operational-health`, {
  headers: {
    Authorization: `Bearer ${managedReadToken}`,
    "X-Request-Id": "degraded-operational-self-check"
  }
});
const degradedText = await degradedResponse.text();
assert.equal(degradedResponse.status, 503, degradedText);
assert.equal(degradedResponse.headers.get("x-request-id"), "degraded-operational-self-check");
assert.deepEqual((JSON.parse(degradedText) as { reasons: string[] }).reasons, degraded.reasons);

let degradedSnapshot: Record<string, unknown> | undefined;
const consoleErrorBeforeSnapshot = console.error;
try {
  console.error = (entry) => { degradedSnapshot = entry as Record<string, unknown>; };
  await emitOperationalHealth(bindings);
} finally {
  console.error = consoleErrorBeforeSnapshot;
}
assert.equal(degradedSnapshot?.event, "operational_health_snapshot");
assert.equal(degradedSnapshot?.status, "degraded");
assert.deepEqual(degradedSnapshot?.dependencies, { d1: "ok", r2: "ok" });

let failedHealthLog: Record<string, unknown> | undefined;
const consoleErrorBeforeFailure = console.error;
try {
  console.error = (entry) => { failedHealthLog = entry as Record<string, unknown>; };
  await assert.rejects(emitOperationalHealth({
    ...bindings,
    ARTIFACTS: {
      async list() {
        throw new Error("expected R2 failure");
      }
    }
  } as unknown as BugsprayBindings), /expected R2 failure/);
} finally {
  console.error = consoleErrorBeforeFailure;
}
assert.equal(failedHealthLog?.event, "operational_health_check_failed");

for (const [sql, indexName] of [
  ["SELECT COUNT(*) FROM repro_runs WHERE finished_at >= ? AND outcome = 'failed_to_run'", "repro_runs_outcome_finished_idx"],
  ["SELECT COUNT(*) FROM repro_runs WHERE started_at >= ? AND platform_retry = 1", "repro_runs_platform_retry_started_idx"],
  ["SELECT COUNT(*) FROM discovery_container_events WHERE created_at >= ? AND event = 'recovery_failed'", "discovery_container_events_event_created_idx"]
] as const) {
  const plan = database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(beforeNow(15 * 60 * 1000))
    .map((row) => String(row.detail)).join(" ");
  assert.match(plan, new RegExp(indexName));
}

assert.equal(requestIdFromHeader("trusted-request:123"), "trusted-request:123");
assert.match(requestIdFromHeader("contains spaces"), /^[0-9a-f-]{36}$/);
assert.equal(shouldLogRequest(500, "request-id"), true);
assert.equal(shouldLogRequest(429, "request-id"), true);

let logged: unknown;
const originalConsoleError = console.error;
try {
  console.error = (entry) => { logged = entry; };
  writeStructuredError("self_check_error", new Error("expected failure"), { requestId: "request-id" });
} finally {
  console.error = originalConsoleError;
}
assert.equal((logged as { event?: string }).event, "self_check_error");
assert.equal((logged as { requestId?: string }).requestId, "request-id");
assert.equal((logged as { error?: { message?: string } }).error?.message, "expected failure");

server.close();
await once(server, "close");

console.log("observability self-check passed");

function samplingKey(expected: boolean) {
  for (let index = 0; index < 10_000; index++) {
    const candidate = `self-check-ray-${index}`;
    if (shouldLogRequest(200, candidate) === expected) return candidate;
  }
  throw new Error(`Could not find a ${expected ? "sampled" : "unsampled"} request key.`);
}
