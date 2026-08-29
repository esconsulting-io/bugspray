import { first, type BugsprayBindings } from "./cloudflare-storage.js";
import type { Request, RequestHandler } from "express";
import { responseWithHeaders } from "../../shared/http-response.js";
import { nowIso } from "./utils.js";

const RECENT_WINDOW_MS = 15 * 60 * 1000;
const STUCK_JOB_WINDOW_MS = 30 * 60 * 1000;
const STUCK_PR_RUN_WINDOW_MS = 2 * 60 * 60 * 1000;
const REQUEST_SAMPLE_RATE = 0.1;

type LogLevel = "info" | "warn" | "error";
type LogFields = Record<string, unknown>;

type OperationalHealth = {
  ok: boolean;
  status: "healthy" | "degraded";
  checkedAt: string;
  reasons: string[];
  windows: {
    recentMinutes: number;
    stuckJobMinutes: number;
    stuckPrRunMinutes: number;
  };
  dependencies: {
    d1: "ok";
    r2?: "ok";
  };
  signals: {
    recentIngestions: number;
    recentIngestionErrors: number;
    recentIngestionServerErrors: number;
    recentFailedReproRuns: number;
    recentInconclusiveReproRuns: number;
    recentPlatformRetries: number;
    stuckReproRuns: number;
    stuckRunnerJobs: number;
    expiredDiscoverySessions: number;
    recentDiscoveryTransportErrors: number;
    recentDiscoveryRecoveryFailures: number;
    stuckPrRuns: number;
  };
};

type OperationalHealthRow = {
  recent_ingestions: number;
  recent_ingestion_errors: number;
  recent_ingestion_server_errors: number;
  recent_failed_repro_runs: number;
  recent_inconclusive_repro_runs: number;
  recent_platform_retries: number;
  stuck_repro_runs: number;
  stuck_runner_jobs: number;
  expired_discovery_sessions: number;
  recent_discovery_transport_errors: number;
  recent_discovery_recovery_failures: number;
  stuck_pr_runs: number;
};

export function writeStructuredLog(level: LogLevel, event: string, fields: LogFields = {}) {
  const entry = {
    ...fields,
    timestamp: nowIso(),
    level,
    event
  };
  if (level === "error") console.error(entry);
  else if (level === "warn") console.warn(entry);
  else console.log(entry);
}

export function writeStructuredError(event: string, error: unknown, fields: LogFields = {}) {
  const detail = error instanceof Error
    ? { name: error.name, message: error.message, stack: error.stack }
    : { name: "Error", message: String(error) };
  writeStructuredLog("error", event, { ...fields, error: detail });
}

export function requestIdFromHeader(value: string | undefined) {
  return value && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value) ? value : crypto.randomUUID();
}

export function shouldLogRequest(status: number, requestId: string) {
  if (status >= 500 || status === 429) return true;
  let hash = 2166136261;
  for (const character of requestId) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) / 2 ** 32 < REQUEST_SAMPLE_RATE;
}

export function requestPathTemplate(req: Pick<Request, "baseUrl" | "route">) {
  const routePath = req.route?.path as unknown;
  if (typeof routePath !== "string") return "unmatched";
  return `${req.baseUrl || ""}${routePath}`;
}

function writeTerminalRequestLog(
  status: number,
  samplingKey: string,
  fields: {
    requestId: string;
    tenantId: string;
    method: string;
    path: string;
    durationMs: number;
  }
) {
  if (!shouldLogRequest(status, samplingKey)) return;
  writeStructuredLog(status >= 500 ? "error" : status >= 400 ? "warn" : "info", "http_request", {
    ...fields,
    status
  });
}

export function requestTelemetry(tenantId: string): RequestHandler {
  return (req, res, next) => {
    const requestId = requestIdFromHeader(req.header("x-request-id") || req.header("cf-ray"));
    const samplingKey = requestIdFromHeader(req.header("cf-ray"));
    const startedAt = performance.now();
    res.locals.requestId = requestId;
    res.setHeader("X-Request-Id", requestId);
    res.once("finish", () => {
      writeTerminalRequestLog(res.statusCode, samplingKey, {
        requestId,
        tenantId,
        method: req.method,
        path: requestPathTemplate(req),
        durationMs: Math.round((performance.now() - startedAt) * 100) / 100
      });
    });
    next();
  };
}

export async function withFetchRequestTelemetry(
  request: globalThis.Request,
  tenantId: string,
  pathTemplate: string,
  handler: (request: globalThis.Request) => Promise<Response>
) {
  const requestId = requestIdFromHeader(
    request.headers.get("x-request-id") || request.headers.get("cf-ray") || undefined
  );
  const samplingKey = requestIdFromHeader(request.headers.get("cf-ray") || undefined);
  const startedAt = performance.now();
  try {
    const requestHeaders = new Headers(request.headers);
    requestHeaders.set("X-Request-Id", requestId);
    const response = await handler(new globalThis.Request(request, { headers: requestHeaders }));
    const headers = new Headers(response.headers);
    headers.set("X-Request-Id", requestId);
    writeTerminalRequestLog(response.status, samplingKey, {
      requestId,
      tenantId,
      method: request.method,
      path: pathTemplate,
      durationMs: Math.round((performance.now() - startedAt) * 100) / 100
    });
    return responseWithHeaders(response, headers);
  } catch (error) {
    const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
    writeStructuredError("http_request_failed", error, {
      requestId,
      tenantId,
      method: request.method,
      path: pathTemplate,
      status: 500
    });
    writeTerminalRequestLog(500, samplingKey, {
      requestId,
      tenantId,
      method: request.method,
      path: pathTemplate,
      durationMs
    });
    throw error;
  }
}

export async function readOperationalHealth(
  env: Pick<BugsprayBindings, "DB" | "ARTIFACTS">,
  options: { now?: number; checkArtifacts?: boolean } = {}
): Promise<OperationalHealth> {
  const now = options.now ?? Date.now();
  const checkedAt = new Date(now).toISOString();
  const recentSince = new Date(now - RECENT_WINDOW_MS).toISOString();
  const stuckJobSince = new Date(now - STUCK_JOB_WINDOW_MS).toISOString();
  const stuckPrRunSince = new Date(now - STUCK_PR_RUN_WINDOW_MS).toISOString();
  const rowPromise = first<OperationalHealthRow>(env.DB, `SELECT
    (SELECT COUNT(*) FROM ingestion_events WHERE created_at >= ?) AS recent_ingestions,
    (SELECT COUNT(*) FROM ingestion_events WHERE created_at >= ? AND outcome != 'success') AS recent_ingestion_errors,
    (SELECT COUNT(*) FROM ingestion_events WHERE created_at >= ? AND outcome = 'server_error') AS recent_ingestion_server_errors,
    (SELECT COUNT(*) FROM repro_runs WHERE finished_at >= ? AND outcome = 'failed_to_run') AS recent_failed_repro_runs,
    (SELECT COUNT(*) FROM repro_runs WHERE finished_at >= ? AND outcome = 'inconclusive') AS recent_inconclusive_repro_runs,
    (SELECT COUNT(*) FROM repro_runs WHERE started_at >= ? AND platform_retry = 1) AS recent_platform_retries,
    (SELECT COUNT(*) FROM repro_runs
      WHERE runner_status IN ('queued', 'starting', 'running')
        AND COALESCE(runner_started_at, queued_at, started_at) <= ?) AS stuck_repro_runs,
    (SELECT COUNT(*) FROM runner_jobs
      WHERE status IN ('queued', 'starting', 'running') AND created_at <= ?) AS stuck_runner_jobs,
    (SELECT COUNT(*) FROM discovery_sessions
      WHERE status IN ('queued', 'starting', 'running')
        AND (idle_expires_at <= ? OR hard_expires_at <= ?)) AS expired_discovery_sessions,
    (SELECT COUNT(*) FROM discovery_container_events
      WHERE created_at >= ? AND event = 'transport_error') AS recent_discovery_transport_errors,
    (SELECT COUNT(*) FROM discovery_container_events
      WHERE created_at >= ? AND event = 'recovery_failed') AS recent_discovery_recovery_failures,
    (SELECT COUNT(*) FROM pr_runs
      WHERE status IN ('queued', 'running') AND created_at <= ?) AS stuck_pr_runs`, [
    recentSince,
    recentSince,
    recentSince,
    recentSince,
    recentSince,
    recentSince,
    stuckJobSince,
    stuckJobSince,
    checkedAt,
    checkedAt,
    recentSince,
    recentSince,
    stuckPrRunSince
  ]);
  const artifactCheck = options.checkArtifacts ? env.ARTIFACTS.list({ limit: 1 }) : Promise.resolve();
  const [row] = await Promise.all([rowPromise, artifactCheck]);
  if (!row) throw new Error("The operational health query returned no result.");

  const signals = {
    recentIngestions: Number(row.recent_ingestions || 0),
    recentIngestionErrors: Number(row.recent_ingestion_errors || 0),
    recentIngestionServerErrors: Number(row.recent_ingestion_server_errors || 0),
    recentFailedReproRuns: Number(row.recent_failed_repro_runs || 0),
    recentInconclusiveReproRuns: Number(row.recent_inconclusive_repro_runs || 0),
    recentPlatformRetries: Number(row.recent_platform_retries || 0),
    stuckReproRuns: Number(row.stuck_repro_runs || 0),
    stuckRunnerJobs: Number(row.stuck_runner_jobs || 0),
    expiredDiscoverySessions: Number(row.expired_discovery_sessions || 0),
    recentDiscoveryTransportErrors: Number(row.recent_discovery_transport_errors || 0),
    recentDiscoveryRecoveryFailures: Number(row.recent_discovery_recovery_failures || 0),
    stuckPrRuns: Number(row.stuck_pr_runs || 0)
  };
  const reasons = [
    signals.recentIngestionServerErrors > 0 ? "ingestion_server_errors" : null,
    signals.stuckReproRuns > 0 ? "stuck_repro_runs" : null,
    signals.stuckRunnerJobs > 0 ? "stuck_runner_jobs" : null,
    signals.expiredDiscoverySessions > 0 ? "expired_discovery_sessions" : null,
    signals.recentDiscoveryRecoveryFailures > 0 ? "discovery_recovery_failures" : null,
    signals.stuckPrRuns > 0 ? "stuck_pr_runs" : null
  ].filter((reason): reason is string => Boolean(reason));

  const ok = reasons.length === 0;
  return {
    ok,
    status: ok ? "healthy" : "degraded",
    checkedAt,
    reasons,
    windows: {
      recentMinutes: RECENT_WINDOW_MS / 60_000,
      stuckJobMinutes: STUCK_JOB_WINDOW_MS / 60_000,
      stuckPrRunMinutes: STUCK_PR_RUN_WINDOW_MS / 60_000
    },
    dependencies: {
      d1: "ok",
      ...(options.checkArtifacts ? { r2: "ok" as const } : {})
    },
    signals
  };
}

export async function emitOperationalHealth(env: BugsprayBindings) {
  try {
    const health = await readOperationalHealth(env, { checkArtifacts: true });
    writeStructuredLog(health.ok ? "info" : "error", "operational_health_snapshot", {
      tenantId: env.BUGSPRAY_TENANT_ID,
      ...health
    });
  } catch (error) {
    writeStructuredError("operational_health_check_failed", error, {
      tenantId: env.BUGSPRAY_TENANT_ID
    });
    throw error;
  }
}
