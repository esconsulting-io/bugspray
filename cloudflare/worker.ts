import { reconcileAutomaticPrs, rescoreMergeRiskCoverage, runAiReviewForHead } from "../apps/server/src/automatic-pr-runtime.js";
import { cleanupCatalogVideos } from "../apps/server/src/catalog-videos.js";
import { cleanupDiscoveryAuthState, cleanupStaleDiscoveryAuthStates } from "../apps/server/src/discovery-auth-state.js";
import { r2CatalogVideoStorage } from "../apps/server/src/catalog-video-storage.js";
import { createD1CatalogStore } from "../apps/server/src/catalog-d1.js";
import {
  Container,
  getContainer,
  type ContainerStartConfigOptions,
  type StopParams
} from "@cloudflare/containers";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { unsupportedMcpProtocolError } from "../apps/server/src/mcp-protocol.js";
import { env } from "cloudflare:workers";
import { httpServerHandler } from "cloudflare:node";
import { createServer } from "node:http";
import { artifactDownloadTarget, isMcpArtifactDownloadPath } from "../apps/server/src/access.js";
import {
  AUTOMATIC_REAUTH_ERROR_PREFIX,
  backfillHistoricalReproMedia,
  completeWorkerReproValidation,
  createWorkerApp,
  workerSlackFindingActions,
  workerSlackRetests,
  createWorkerArtifactResponse,
  createWorkerMcpApiRequest,
  markDiscoverySessionRunning,
  pruneExpiredReproLogs,
  recordDiscoveryContainerEvent,
  recoverWorkerPrGateAnalysis,
  resumeWorkerPrGatePreviewWait,
  settleWorkerPrGateRunById,
  sweepWorkerPrGateRuns,
  type DiscoveryContainerControl
} from "../apps/server/src/worker-app.js";
import { createDesignRules } from "../apps/server/src/design-rules.js";
import { createHostedUiReview } from "../apps/server/src/ui-review-hosted.js";
import { createUiRuleTraces } from "../apps/server/src/ui-rule-traces.js";
import { workerPreflightLookup, workerPreflightReceipts, workerUiRuleManifestReader } from "../apps/server/src/suite-inventory-provider.js";
import { createBugsprayMcpServer } from "../apps/server/src/mcp.js";
import {
  authenticateMcpOAuthToken,
  isMcpOAuthPath,
  mcpOAuthChallenge,
  pruneExpiredMcpOAuthGrants
} from "../apps/server/src/mcp-oauth.js";
import {
  authenticateMcpGatewayAssertion,
  isMcpGatewayTenantPath,
  mcpGatewayRequestMatches
} from "../apps/server/src/mcp-gateway.js";
import { readBoundedRequestBody } from "../apps/shared/http-body.js";
import {
  claimRunnerSlot,
  deferRunnerForCapacity,
  deferRunnerForClaimRecovery,
  first,
  hashToken,
  releaseRunnerClaim,
  resetRunnerClaimForRetry,
  RUNNER_CAPACITY_RETRY_DELAY_SECONDS,
  runnerClaimExpiration,
  runnerClaimIsCurrent,
  run,
  statement,
  wakeQueuedRunnerJobs,
  type BugsprayBindings,
  type ReproQueueMessage
} from "../apps/server/src/cloudflare-storage.js";
import { isSurfaceCoverageEnabled, readTenantDeployment, requestMatchesTenantOrigin, shouldBlockDiscoveryOnDrafts } from "../apps/server/src/tenant.js";
import { authenticateManagedServiceToken } from "../apps/server/src/service-tokens.js";
import {
  emitOperationalHealth,
  withFetchRequestTelemetry,
  writeStructuredError,
  writeStructuredLog
} from "../apps/server/src/observability.js";
import { responseWithHeaders } from "../apps/shared/http-response.js";
import { withSecurityHeaders } from "./security-headers.js";
import { rememberWorkspaceForTenantResponse } from "./workspace-portal.js";

const API_PORT = 3737;
const bindings = env as BugsprayBindings;
const apiServer = createServer(createWorkerApp(bindings, (jobId) => stopRunnerContainer(bindings as WorkerBindings, jobId)));
apiServer.listen(API_PORT);
const apiHandler = httpServerHandler({ port: API_PORT });

/** Stop an owned runner, destroying it if its graceful shutdown is unavailable. */
async function stopRunnerContainer(requestBindings: WorkerBindings, jobId: string) {
  const container = getContainer(requestBindings.REPRO_CONTAINER, jobId);
  try {
    await container.stop("SIGTERM");
  } catch {
    await container.destroy();
  }
}

export class BugsprayContainer extends Container<BugsprayBindings> {
  defaultPort = 8080;
  sleepAfter = "15m";
  enableInternet = true;

  async startJob(jobId: string, startOptions: ContainerStartConfigOptions, waitForPort: boolean) {
    await this.ctx.storage.put("bugspray:job-id", jobId);
    this.envVars = startOptions.envVars || {};
    this.entrypoint = startOptions.entrypoint;
    this.enableInternet = startOptions.enableInternet ?? true;
    this.labels = startOptions.labels || {};
    if (waitForPort) await this.startAndWaitForPorts({ startOptions, ports: this.defaultPort });
    else await this.start(startOptions);
  }

  override async fetch(request: Request) {
    const state = await this.getState();
    if (!this.ctx.container?.running || !["running", "healthy"].includes(state.status)) {
      return jsonResponse(503, { error: `Container state is ${state.status}.` }, {
        "X-Bugspray-Container-State": state.status
      });
    }
    return super.fetch(request);
  }

  override async onStart() {
    const jobId = await this.ctx.storage.get<string>("bugspray:job-id");
    if (jobId) await recordDiscoveryContainerEvent(this.env, jobId, "started");
  }

  override async onStop(params: StopParams) {
    const jobId = await this.ctx.storage.get<string>("bugspray:job-id");
    if (jobId) {
      await recordDiscoveryContainerEvent(this.env, jobId, "stopped", {
        exitCode: params.exitCode,
        stopReason: params.reason
      });
    }
  }

  override async onError(error: unknown) {
    const jobId = await this.ctx.storage.get<string>("bugspray:job-id");
    if (jobId) await recordDiscoveryContainerEvent(this.env, jobId, "error", { detail: error });
    return super.onError(error);
  }
}

type WorkerBindings = BugsprayBindings & {
  REPRO_CONTAINER: DurableObjectNamespace<BugsprayContainer>;
};

function runnerStartOptions(
  requestBindings: WorkerBindings,
  tenantId: string,
  jobId: string,
  token: string,
  jobKind: string
): ContainerStartConfigOptions {
  return {
    envVars: {
      RUN_ID: jobId,
      RUNNER_BASE_URL: requestBindings.QA_SUITE_PUBLIC_URL,
      RUNNER_TENANT_ID: tenantId,
      RUNNER_TOKEN: token,
      ...(requestBindings.CF_ACCESS_CLIENT_ID && requestBindings.CF_ACCESS_CLIENT_SECRET
        ? {
            CF_ACCESS_CLIENT_ID: requestBindings.CF_ACCESS_CLIENT_ID,
            CF_ACCESS_CLIENT_SECRET: requestBindings.CF_ACCESS_CLIENT_SECRET
          }
        : {})
    },
    enableInternet: true,
    labels: { job: jobKind }
  };
}

export default {
  async fetch(request, requestBindings, context) {
    const tenant = readTenantDeployment(requestBindings);
    if (!requestMatchesTenantOrigin(request, tenant)) {
      return withSecurityHeaders(jsonResponse(421, {
        error: "The request host does not match this bugspray tenant deployment."
      }), tenant.id);
    }
    if (requestBindings.BUGSPRAY_SUSPENDED?.trim() === "1") {
      return withSecurityHeaders(jsonResponse(503, {
        error: "This bugspray tenant is suspended.",
        suspended: true,
        tenantId: tenant.id
      }, { "Retry-After": "3600" }), tenant.id);
    }
    const pathname = new URL(request.url).pathname;
    let response: Response;
    if (pathname === "/api/preflight/lookup" && request.method === "POST") {
      const bytes = await readBoundedRequestBody(request, 3 * 1024 * 1024);
      if (!bytes) return withSecurityHeaders(jsonResponse(413, { covered: false, error: "Request too large" }), tenant.id);
      let body: unknown;
      try {
        body = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        return withSecurityHeaders(jsonResponse(400, { covered: false, error: "Invalid JSON" }), tenant.id);
      }
      const result = await workerPreflightLookup(requestBindings, request.headers.get("authorization") || "", body);
      response = jsonResponse(result.status, result.body, { "Cache-Control": "no-store" });
    } else if (pathname === "/mcp") {
      response = await handleMcpRequest(request, requestBindings);
    } else if (isMcpArtifactDownloadPath(pathname) ||
      (artifactDownloadTarget(pathname) && ["GET", "HEAD"].includes(request.method))) {
      response = await withFetchRequestTelemetry(
        request,
        tenant.id,
        isMcpArtifactDownloadPath(pathname) ? "/mcp/artifacts/:id" : "/api/artifacts/:id",
        (correlatedRequest) => createWorkerArtifactResponse(correlatedRequest, requestBindings)
      );
    } else if (pathname.startsWith("/api/") || isMcpOAuthPath(pathname) || isMcpGatewayTenantPath(pathname)) {
      response = await apiHandler.fetch!(request, requestBindings, context);
    } else {
      response = await requestBindings.ASSETS.fetch(request);
      response = rememberWorkspaceForTenantResponse(response, tenant.id, "https://bugspray.io");
    }
    return withSecurityHeaders(response, tenant.id);
  },

  async queue(batch: MessageBatch<ReproQueueMessage>, requestBindings: WorkerBindings) {
    const tenant = readTenantDeployment(requestBindings);
    if (requestBindings.BUGSPRAY_SUSPENDED?.trim() === "1") {
      for (const message of batch.messages) {
        const jobId = message.body?.jobId;
        const tenantMatches = message.body?.tenantId === tenant.id || (
          !message.body?.tenantId && requestBindings.BUGSPRAY_ACCEPT_LEGACY_RUNNER_CALLBACKS?.trim() === "1"
        );
        if (tenantMatches && typeof jobId === "string" && jobId) {
          let job = await first(requestBindings.DB, "SELECT * FROM runner_jobs WHERE id = ?", [jobId]);
          if (!job) {
            const discovery = await first(requestBindings.DB, "SELECT * FROM discovery_sessions WHERE id = ?", [jobId]);
            if (discovery) job = { ...discovery, kind: "discovery" };
          }
          if (job && job.status !== "finished") {
            await finishFailedJob(requestBindings, job, "The bugspray tenant was suspended.");
          }
        }
        message.ack();
      }
      return;
    }
    // Automatic-PR, merge-risk and AI-review messages each take up to minutes of GitHub reads. Handled one after
    // another, a wake waited behind up to four others; they touch different heads (leases keep one PR serial).
    await Promise.all(batch.messages.filter(message => AUTOMATIC_KINDS.has(String(message.body?.kind))).map(message => handleAutomaticMessage(message, requestBindings, tenant.id)));
    for (const message of batch.messages) {
      if (AUTOMATIC_KINDS.has(String(message.body?.kind))) continue;
      if (message.body?.kind === "slack-action" || message.body?.kind === "slack-retest") {
        if (message.body.tenantId !== tenant.id) { message.ack(); continue; }
        try {
          const handler = message.body.kind === "slack-retest" ? workerSlackRetests(requestBindings) : workerSlackFindingActions(requestBindings);
          await handler.process(message.body.actionId); message.ack();
        }
        catch (error) { console.error("Slack action queue failed", error); message.retry({ delaySeconds: 60 }); }
        continue;
      }
      if (message.body?.kind === "pr-gate-settle") {
        if (message.body.tenantId !== tenant.id) { message.ack(); continue; }
        try {
          await settleWorkerPrGateRunById(requestBindings, message.body.prRunId);
          message.ack();
        } catch (error) {
          console.error("Could not settle a pull request gate run", error);
          message.retry({ delaySeconds: 30 });
        }
        continue;
      }
      if (message.body?.kind === "pr-gate-preview") {
        if (message.body.tenantId !== tenant.id) { message.ack(); continue; }
        try {
          await resumeWorkerPrGatePreviewWait(requestBindings, message.body.prRunId, { poll: message.body.poll === true });
          message.ack();
        } catch (error) {
          console.error("Could not resume a gate run waiting for its preview", error);
          message.retry({ delaySeconds: 15 });
        }
        continue;
      }
      const jobId = message.body?.jobId;
      const tenantId = message.body?.tenantId;
      const token = message.body?.token;
      const tenantMatches = tenantId === tenant.id || (
        !tenantId && requestBindings.BUGSPRAY_ACCEPT_LEGACY_RUNNER_CALLBACKS?.trim() === "1"
      );
      if (!tenantMatches || typeof jobId !== "string" || !jobId || typeof token !== "string" || !token) {
        writeStructuredLog("error", "runner_queue_message_rejected", {
          tenantId: tenant.id,
          jobId: typeof jobId === "string" ? jobId : null,
          reason: "malformed_or_cross_tenant"
        });
        message.ack();
        continue;
      }

      let job = await first(requestBindings.DB, "SELECT * FROM runner_jobs WHERE id = ?", [jobId]);
      let discovery = false;
      if (!job) {
        job = await first(requestBindings.DB, "SELECT * FROM discovery_sessions WHERE id = ?", [jobId]);
        discovery = Boolean(job);
      }
      const discoveryRecovery = discovery && Boolean(job?.started_at);
      if (!job || job.status === "finished" || job.status === "running") {
        message.ack();
        continue;
      }
      const tokenHash = await hashToken(token);
      if (tokenHash !== job.token_hash) {
        // A waiting job is woken with a fresh token (`wakeQueuedRunnerJobs`), so its older capacity
        // retry arriving afterwards is expected, not a forged message.
        const superseded = job.status === "queued";
        writeStructuredLog(superseded ? "info" : "error", "runner_queue_message_rejected", {
          tenantId: tenant.id,
          jobId,
          reason: superseded ? "token_superseded" : "token_mismatch"
        });
        message.ack();
        continue;
      }
      if (discovery && String(job.hard_expires_at) <= new Date().toISOString()) {
        await finishFailedJob(requestBindings, { ...job, kind: "discovery" }, "Discovery session expired.");
        message.ack();
        continue;
      }

      // Admission and the claim are one statement, so concurrent batches cannot each decide there
      // is room for the same last slot. That is what lets max_concurrency match the pool size.
      const claimStartedAt = Date.now();
      const claimExpiresAt = runnerClaimExpiration(claimStartedAt);
      const admission = await claimRunnerSlot(requestBindings.DB, jobId, discovery, claimStartedAt, tokenHash);
      const claimIsCurrent = () => runnerClaimIsCurrent(
        requestBindings.DB,
        jobId,
        discovery,
        claimExpiresAt
      );
      if (admission === "unavailable") {
        message.ack();
        continue;
      }
      if (admission === "claimed_elsewhere") {
        try {
          await deferRunnerForClaimRecovery(requestBindings, message.body, discovery);
          message.ack();
        } catch (error) {
          retryRunnerDeferFailure(message, "runner_claim_recovery_defer_failed", error, tenant.id, jobId);
        }
        continue;
      }
      if (admission === "no_capacity") {
        try {
          await deferRunnerForCapacity(requestBindings, message.body, discovery);
          message.ack();
        } catch (error) {
          retryRunnerDeferFailure(message, "runner_capacity_defer_failed", error, tenant.id, jobId);
        }
        continue;
      }
      if (!(await claimIsCurrent())) {
        message.ack();
        continue;
      }

      const container = getContainer(requestBindings.REPRO_CONTAINER, jobId);
      try {
        if (!discovery && job.repro_run_id) {
          await run(
            requestBindings.DB,
            "UPDATE repro_runs SET runner_status = 'starting' WHERE id = ? AND runner_status = 'queued'",
            [String(job.repro_run_id)]
          );
        }
        const startOptions = runnerStartOptions(
          requestBindings,
          tenant.id,
          jobId,
          token,
          discovery ? "discovery" : String(job.kind)
        );
        if (discovery) {
          await container.startJob(jobId, startOptions, true);
          const ready = await container.fetch(new Request("http://container.local/ready"));
          if (!ready.ok) {
            const result = await ready.json() as { error?: unknown };
            throw new Error(typeof result.error === "string" ? result.error : "Discovery context initialization did not complete.");
          }
        } else {
          await container.startJob(jobId, startOptions, false);
        }
        const running = discovery
          ? await markDiscoverySessionRunning(requestBindings, jobId, claimExpiresAt)
          : await run(
            requestBindings.DB,
            `UPDATE runner_jobs SET status = 'running'
             WHERE id = ? AND status = 'starting' AND claim_expires_at = ?`,
            [jobId, claimExpiresAt]
          );
        if (!Number(running.meta.changes || 0)) {
          try {
            await container.stop("SIGTERM");
          } catch (error) {
            writeRunnerCleanupFailure(error, tenant.id, jobId, "cancelled_stop");
            await container.destroy().catch((destroyError) => {
              writeRunnerCleanupFailure(destroyError, tenant.id, jobId, "cancelled_destroy");
            });
          }
          message.ack();
          continue;
        }
        if (!discovery && job.repro_run_id) {
          const timestamp = new Date().toISOString();
          await run(
            requestBindings.DB,
            "UPDATE repro_runs SET runner_status = 'running', runner_started_at = ? WHERE id = ? AND runner_status IN ('queued', 'starting')",
            [timestamp, String(job.repro_run_id)]
          );
        }
        if (discoveryRecovery) {
          await recordDiscoveryContainerEvent(requestBindings, jobId, "recovery_succeeded", {
            detail: "The container became ready with a fresh runner token."
          });
        }
        await releaseRunnerClaim(requestBindings.DB, jobId, discovery, claimExpiresAt);
        message.ack();
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        await stopRunnerContainer(requestBindings, jobId).catch((destroyError) => {
          writeRunnerCleanupFailure(destroyError, tenant.id, jobId, "failed_destroy");
        });
        if (message.attempts < 3 && !(discovery && detail.includes(AUTOMATIC_REAUTH_ERROR_PREFIX))) {
          const reset = await resetRunnerClaimForRetry(
            requestBindings.DB,
            jobId,
            discovery,
            claimExpiresAt,
            detail
          );
          if (!Number(reset.meta.changes || 0)) {
            message.ack();
            continue;
          }
          if (!discovery && job.repro_run_id) {
            await run(
              requestBindings.DB,
              "UPDATE repro_runs SET runner_status = 'queued' WHERE id = ? AND runner_status = 'starting'",
              [String(job.repro_run_id)]
            );
          }
          message.retry({ delaySeconds: Math.min(message.attempts * 5, 30) });
          continue;
        }
        if (!(await claimIsCurrent())) {
          message.ack();
          continue;
        }
        await finishFailedJob(requestBindings, discovery ? { ...job, kind: "discovery" } : job, detail);
        message.ack();
      }
    }
  },

  scheduled(_event, requestBindings, context) {
    if (requestBindings.BUGSPRAY_SUSPENDED?.trim() === "1") return;
    // Recover interactive actions without waiting for cleanup or provider-heavy PR checks.
    context.waitUntil(Promise.resolve().then(() => workerSlackFindingActions(requestBindings).reconcile()));
    context.waitUntil(Promise.resolve().then(() => workerSlackRetests(requestBindings).reconcile()));
    context.waitUntil(runScheduledMaintenance(requestBindings));
  }
} satisfies ExportedHandler<WorkerBindings, ReproQueueMessage>;

async function runScheduledMaintenance(requestBindings: WorkerBindings) {
  const errors: unknown[] = [];
  for (const task of [runScheduledCleanup, (bindings: WorkerBindings)=>reconcileAutomaticPrs(bindings), emitOperationalHealth]) {
    try { await task(requestBindings); } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "Scheduled maintenance tasks failed.");
}

async function handleMcpRequest(
  request: Request,
  requestBindings: WorkerBindings
) {
  const authorization = request.headers.get("authorization") || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const origin = request.headers.get("origin");
  if (origin && origin !== requestBindings.QA_SUITE_PUBLIC_URL) {
    return jsonResponse(403, { error: "The request origin does not match this bugspray deployment." });
  }
  if (request.method !== "POST") {
    return jsonResponse(405, {
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed." },
      id: null
    }, { Allow: "POST" });
  }

  const tokenKind = mcpTokenKind(token, requestBindings.QA_SUITE_TOKEN);
  const oauthToken = tokenKind === "oauth"
    ? await authenticateMcpOAuthToken(requestBindings, token)
    : null;
  const managedToken = tokenKind === "managed"
    ? await authenticateManagedServiceToken(requestBindings, token, request.method, "/mcp")
    : null;
  const gatewayAssertion = tokenKind === "gateway"
    ? await authenticateMcpGatewayAssertion(requestBindings, token)
    : null;
  if ((tokenKind === "gateway" && !gatewayAssertion) ||
    (tokenKind !== "gateway" && tokenKind !== "bootstrap" && !managedToken && !oauthToken)) {
    return mcpUnauthorized(requestBindings);
  }
  const requestBody = await readBoundedRequestBody(request, 40 * 1024 * 1024);
  if (!requestBody) {
    return jsonResponse(413, { error: "MCP requests may not exceed 40 MB." });
  }
  if (gatewayAssertion && !await mcpGatewayRequestMatches(gatewayAssertion.requestHash, requestBody)) {
    return mcpUnauthorized(requestBindings);
  }
  const protocolError = unsupportedMcpProtocolError(request.headers.get("mcp-protocol-version"), requestBody);
  if (protocolError) return jsonResponse(400, protocolError);
  const interactiveIdentity = gatewayAssertion?.identity || oauthToken;
  const boundedRequest = new Request(request, { body: requestBody });

  const server = createBugsprayMcpServer({
    apiBaseUrl: requestBindings.QA_SUITE_PUBLIC_URL,
    apiToken: requestBindings.QA_SUITE_TOKEN,
    apiRequest: createWorkerMcpApiRequest(
      requestBindings,
      discoveryContainerControl(requestBindings),
      interactiveIdentity?.role,
      interactiveIdentity
        ? { type: "user", id: interactiveIdentity.id, email: interactiveIdentity.email, name: interactiveIdentity.name }
        : managedToken
          ? { type: "service", id: managedToken.id, name: managedToken.name }
          : { type: "service", id: "bootstrap-service-token", name: "Default service token" }
    ),
    artifactMode: "inline",
    preflight: interactiveIdentity
      ? { actor: interactiveIdentity, receipts: workerPreflightReceipts(requestBindings) }
      : undefined,
    ...hostedUiReviewTools(requestBindings, interactiveIdentity ? `user:${interactiveIdentity.id}`
      : managedToken ? `service:${managedToken.id}` : "service:bootstrap-service-token"),
    authenticatedDiscovery: true,
    surfaceCoverageEnabled: isSurfaceCoverageEnabled(requestBindings),
    draftRecoveryBlocksDiscovery: shouldBlockDiscoveryOnDrafts(requestBindings),
    localAuthentication: false,
    publicBaseUrl: requestBindings.QA_SUITE_PUBLIC_URL,
    activityActor: interactiveIdentity ? { name: interactiveIdentity.name } :
      managedToken || { name: "Default service token" }
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  await server.connect(transport);
  return withMcpHeaders(await transport.handleRequest(boundedRequest));
}

function hostedUiReviewTools(requestBindings: WorkerBindings, principal: string) {
  // UI review selects from the workspace's rule sets and never edits them; it only records the repository it was called
  // for on the project, which needs no write role. Traces are an audit record written straight to the store.
  const store = createD1CatalogStore(requestBindings.DB);
  const rules = createDesignRules(store, { principal, canWrite: false, administer: false, baseUrl: requestBindings.QA_SUITE_PUBLIC_URL });
  const uiReview = createHostedUiReview(requestBindings, { rules, readManifest: workerUiRuleManifestReader(requestBindings), traces: createUiRuleTraces(store, { principal }) });
  return uiReview ? { reviewUi: uiReview.review, selectUiRules: uiReview.select } : {};
}

function mcpTokenKind(token: string, bootstrapToken: string) {
  if (token === bootstrapToken) return "bootstrap";
  if (token.startsWith("bs_oauth_access_")) return "oauth";
  if (token.split(".").length === 3) return "gateway";
  return token ? "managed" : "invalid";
}

function discoveryContainerControl(requestBindings: WorkerBindings): DiscoveryContainerControl {
  return {
    request(sessionId, pathname, init) {
      const container = getContainer(requestBindings.REPRO_CONTAINER, sessionId);
      return container.fetch(new Request(new URL(pathname, "http://container.local"), init));
    },
    async stop(sessionId) {
      await stopRunnerContainer(requestBindings, sessionId);
    }
  };
}

function mcpUnauthorized(requestBindings: WorkerBindings) {
  return jsonResponse(401, { error: "Connect to bugspray with OAuth or provide a valid service token." }, {
    "WWW-Authenticate": mcpOAuthChallenge(requestBindings)
  });
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers }
  });
}

function withMcpHeaders(response: Response) {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  return responseWithHeaders(response, headers);
}

async function finishFailedJob(
  requestBindings: WorkerBindings,
  job: Record<string, unknown>,
  error: string
) {
  const timestamp = new Date().toISOString();
  const updates = [
    statement(
      requestBindings.DB,
      job.kind === "discovery"
        ? "UPDATE discovery_sessions SET status = 'finished', finished_at = ?, error = ? WHERE id = ?"
        : "UPDATE runner_jobs SET status = 'finished', finished_at = ?, error = ? WHERE id = ?",
      [timestamp, error, String(job.id)]
    )
  ];
  if (job.repro_run_id) {
    updates.push(statement(
      requestBindings.DB,
      `UPDATE repro_runs
       SET runner_status = 'finished', finished_at = ?, outcome = 'failed_to_run', summary = ?, error = ?
       WHERE id = ?`,
      [timestamp, "The disposable runner could not start.", error, String(job.repro_run_id)]
    ));
  }
  if (job.auth_profile_id && job.kind !== "discovery") {
    const profile = await first(
      requestBindings.DB,
      "SELECT storage_state_object_key FROM auth_profiles WHERE id = ?",
      [String(job.auth_profile_id)]
    );
    updates.push(statement(
      requestBindings.DB,
      "UPDATE auth_profiles SET status = ?, updated_at = ?, error = ? WHERE id = ?",
      [profile?.storage_state_object_key ? "ready" : "invalid", timestamp, error, String(job.auth_profile_id)]
    ));
    try {
      await requestBindings.ARTIFACTS.delete(`auth-pending/${String(job.id)}.json.enc`);
    } catch (deleteError) {
      console.error(`Could not delete pending auth state for ${String(job.id)}:`, deleteError);
    }
  }
  await requestBindings.DB.batch(updates);
  if (job.kind === "discovery" && job.started_at) {
    await recordDiscoveryContainerEvent(requestBindings, String(job.id), "recovery_failed", { detail: error });
  }
  try {
    if (job.kind === "discovery") await cleanupDiscoveryAuthState(requestBindings, String(job.id));
  } finally {
    await wakeWorkerRunnerQueue(requestBindings);
  }
  if (job.kind === "analyze_routes" && job.pr_run_id) {
    await recoverWorkerPrGateAnalysis(requestBindings, String(job.pr_run_id), error);
  }
  if (job.repro_run_id) {
    const reproRun = await first(requestBindings.DB, "SELECT * FROM repro_runs WHERE id = ?", [String(job.repro_run_id)]);
    if (reproRun?.validation_attempt !== null && reproRun?.validation_attempt !== undefined) {
      await completeWorkerReproValidation(requestBindings, reproRun, "failed_to_run", error);
    }
  }
}

/** Best effort: a job that cannot be woken now still has its own capacity retry on the queue. */
async function wakeWorkerRunnerQueue(requestBindings: WorkerBindings) {
  try {
    await wakeQueuedRunnerJobs(requestBindings);
  } catch (error) {
    console.error("Could not wake queued runner jobs:", error);
  }
}

async function runScheduledCleanup(requestBindings: WorkerBindings) {
  const timestamp = new Date().toISOString();
  await run(requestBindings.DB, "DELETE FROM login_failures WHERE failed_at < ?", [Date.now() - 15 * 60 * 1000]);
  const cleanupErrors: unknown[] = [];
  try {
    await pruneExpiredMcpOAuthGrants(requestBindings, timestamp);
  } catch (error) {
    cleanupErrors.push(error);
    console.error("Could not prune expired MCP OAuth state:", error);
  }
  const expiredJobs = await requestBindings.DB.prepare(
    "SELECT * FROM runner_jobs WHERE status != 'finished' AND token_expires_at <= ? ORDER BY created_at LIMIT 100"
  ).bind(timestamp).all<Record<string, unknown>>();
  for (const job of expiredJobs.results) {
    try {
      await finishFailedJob(requestBindings, job, "The disposable runner did not complete before its callback token expired.");
    } catch (error) {
      console.error(`Could not finish expired runner job ${String(job.id)}:`, error);
    }
  }

  const expiredSessions = await requestBindings.DB.prepare(
    `SELECT * FROM discovery_sessions
     WHERE status != 'finished' AND (idle_expires_at <= ? OR hard_expires_at <= ?)
     ORDER BY created_at LIMIT 100`
  ).bind(timestamp, timestamp).all<Record<string, unknown>>();
  const discoveryControl = discoveryContainerControl(requestBindings);
  for (const session of expiredSessions.results) {
    const sessionId = String(session.id);
    try {
      await discoveryControl.stop(sessionId);
      await run(
        requestBindings.DB,
        "UPDATE discovery_sessions SET status = 'finished', finished_at = ?, error = ? WHERE id = ?",
        [timestamp, "Discovery session expired.", sessionId]
      );
      await cleanupDiscoveryAuthState(requestBindings, sessionId);
    } catch (error) {
      cleanupErrors.push(error);
      writeRunnerCleanupFailure(
        error,
        requestBindings.BUGSPRAY_TENANT_ID,
        sessionId,
        "expired_discovery_stop"
      );
    }
  }

  await cleanupStaleDiscoveryAuthStates(requestBindings);
  await cleanupCatalogVideos(createD1CatalogStore(requestBindings.DB), r2CatalogVideoStorage(requestBindings), timestamp);

  const expiredUploads = await requestBindings.DB.prepare(
    "SELECT * FROM staged_uploads WHERE expires_at <= ? ORDER BY created_at LIMIT 100"
  ).bind(timestamp).all<Record<string, unknown>>();
  for (const upload of expiredUploads.results) {
    const status = String(upload.status);
    try {
      if (status === "pending") {
        try {
          await requestBindings.ARTIFACTS.resumeMultipartUpload(
            String(upload.object_key),
            String(upload.upload_id)
          ).abort();
        } catch (abortError) {
          const completedObject = await requestBindings.ARTIFACTS.head(String(upload.object_key));
          if (!completedObject) throw abortError;
          await requestBindings.ARTIFACTS.delete(String(upload.object_key));
        }
      } else if (status !== "consumed") {
        await requestBindings.ARTIFACTS.delete(String(upload.object_key));
      }
      await run(requestBindings.DB, "DELETE FROM staged_uploads WHERE id = ?", [String(upload.id)]);
    } catch (error) {
      console.error(`Could not clean staged upload ${String(upload.id)}:`, error);
    }
  }

  // Runner jobs above are finished by expiry, but a pull request gate run concludes from its
  // last replay's callback, so a job finished here leaves the check in progress unless the run
  // that was waiting on it is concluded too.
  await sweepWorkerPrGateRuns(requestBindings);

  const deletedMedia = await backfillHistoricalReproMedia(requestBindings);
  if (deletedMedia !== null) {
    console.log(`Historical repro media backfill removed ${deletedMedia} duplicate artifacts.`);
  }
  const deletedLogs = await pruneExpiredReproLogs(requestBindings);
  if (deletedLogs) console.log(`Expired ${deletedLogs} repro log artifacts.`);
  if (cleanupErrors.length === 1) throw cleanupErrors[0];
  if (cleanupErrors.length > 1) throw new AggregateError(cleanupErrors, "Scheduled cleanup tasks failed.");
}

function writeRunnerCleanupFailure(error: unknown, tenantId: string, jobId: string, phase: string) {
  writeStructuredError("runner_container_cleanup_failed", error, { tenantId, jobId, phase });
}

function retryRunnerDeferFailure(
  message: Message<ReproQueueMessage>,
  event: "runner_claim_recovery_defer_failed" | "runner_capacity_defer_failed",
  error: unknown,
  tenantId: string,
  jobId: string
) {
  writeStructuredError(event, error, { tenantId, jobId });
  message.retry({ delaySeconds: RUNNER_CAPACITY_RETRY_DELAY_SECONDS });
}

const AUTOMATIC_KINDS = new Set(["automatic-pr", "merge-risk-coverage", "ai-review"]);
// About 13 minutes of re-sent wakes (3 at 15 s, then 30 s), longer than one slow evaluation pass holds a lease.
const AUTOMATIC_WAKE_LIMIT = 25;
// A completed-run wake re-reads a still-collecting check for about 3 minutes (GitHub's run listing lags the webhook,
// usually by seconds); a run of another request for the same PR must not re-list runs for the whole wake budget.
const AFTER_RUN_COLLECT_WAKES = 8;
async function handleAutomaticMessage(message: Message<ReproQueueMessage>, requestBindings: WorkerBindings, tenantId: string) {
  if (message.body?.kind === "automatic-pr") {
    if (message.body.tenantId !== tenantId) { message.ack(); return; }
    const body = message.body;
    // A wake whose PR is mid-evaluation elsewhere, or deferred by GitHub, comes back shortly as a new message
    // rather than a retry: the queue drops a message after max_retries (2), and a wake dropped while another
    // pass held the lease waited for the 5-minute sweep.
    try {
      const afterRun = body.afterRun === true && (body.wake ?? 0) < AFTER_RUN_COLLECT_WAKES;
      if (await reconcileAutomaticPrs(requestBindings,body.pullRequestNumber,body.repositoryId,{ afterRun }) !== "retry") { message.ack(); return; }
      const wake = (body.wake ?? 0) + 1;
      if (wake <= AUTOMATIC_WAKE_LIMIT) await requestBindings.REPRO_QUEUE.send({ ...body, wake }, { delaySeconds: wake < 4 ? 15 : 30 });
      message.ack();
    } catch { message.retry({ delaySeconds: 15 }); }
    return;
  }
  if (message.body?.kind === "merge-risk-coverage") {
    if (message.body.tenantId !== tenantId) { message.ack(); return; }
    // Best-effort and idempotent: the re-score is claimed once per head, and a failure inside it is
    // contained there. Only a context that could not be built (a GitHub or D1 outage) is retried.
    try { await rescoreMergeRiskCoverage(requestBindings, message.body.repositoryId, message.body.pullRequestNumber, message.body.candidate); message.ack(); }
    catch { message.retry({ delaySeconds: 60 }); }
    return;
  }
  if (message.body?.kind === "ai-review") {
    if (message.body.tenantId !== tenantId) { message.ack(); return; }
    // The review is recorded once per head; a failed model call asks for one later attempt (the queue's
    // max_retries bounds them), and a failure before anything was recorded is retried the same way.
    try {
      const outcome = await runAiReviewForHead(requestBindings, message.body.repositoryId, message.body.pullRequestNumber, message.body.candidate);
      if (outcome === "failed") message.retry({ delaySeconds: 300 }); else message.ack();
    } catch { message.retry({ delaySeconds: 120 }); }
    return;
  }
}
