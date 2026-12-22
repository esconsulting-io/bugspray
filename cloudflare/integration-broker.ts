import { mergeSubmissionSchema, mergeRequestIdSchema } from "../apps/server/src/github-user-merge.js";
import { githubUserReview, stateChangeFields, githubReviewTargetSchema, parseReviewInput, reviewSubmissionSchema, type GitHubReviewOperation } from "../apps/server/src/github-user-review.js";
import { readDriftRun } from "../apps/server/src/preflight-drift-github.js";
import { recordsBrokerOperationMs } from "../apps/server/src/records-ci-timing.js";
import { readBoundedRequestBody } from "../apps/shared/http-body.js";
import { verifySlackSignature } from "../apps/server/src/slack-signature.js";
import { createAutomaticRecordsProvider } from "../apps/server/src/automatic-pr-records.js";
import { registryBindingSchema } from "../apps/shared/suite-registry.js";
import { directRecordsActions, recordsActionsOperationSchema } from "../apps/server/src/records-github-actions.js";
import { createRecordsPilotAdapters } from "../apps/server/src/records-pilot-adapter.js";
import { brokerCurrentRequest, brokerDispatchRegistered, brokerPublishRegistered, brokerRetireRegistered, directRegisteredSuiteActions, registeredSuiteOperationSchema, type RegisteredSuiteTarget } from "../apps/server/src/registered-suites.js";
import { automaticPrTenantSchema, type AutomaticPrTenant } from "../apps/shared/registered-suites.js";
import { directMergeRiskActions, mergeRiskOperationSchema } from "../apps/server/src/merge-risk-github.js";
import { AI_REVIEW_BUDGET_MS, AI_REVIEW_REQUEST_MAX_BYTES, aiReviewOperationSchema, directAiReviewActions } from "../apps/server/src/ai-review-github.js";
import { directMergeRiskMergeActions, linkedPullRequestReadiness, mergeRiskMergeOperationSchema } from "../apps/server/src/merge-risk-merge.js";
import { AUTO_MERGE_PERMISSION_MISSING } from "../apps/server/src/merge-risk-marker.js";
import { RECORDS_REPOSITORY, RECORDS_REPOSITORY_ID } from "../apps/shared/records-pilot.js";
import { designRuleManifestSchema } from "../apps/shared/design-rules.js";
import { REGISTRY_MAX_BYTES } from "../apps/shared/suite-registry.js";
import { z } from "zod";
import { jwtVerify, SignJWT } from "jose";
import type { FindingStatus, GitHubCheckRunConclusion, GitHubCheckRunStatus } from "../apps/shared/types.js";
import {
  createGitHubAppIssue,
  createGitHubCheckRun,
  createGitHubPullRequestComment,
  findGitHubCheckRun,
  getGitHubInstallation,
  getGitHubBranchHead,
  getGitHubManifestBlob,
  getGitHubPullRequestHead,
  getGitHubSuiteEvidence,
  getGitHubPullRequestStatus,
  getGitHubRepositoryTarball,
  githubInstallationUrl,
  listGitHubPullRequestComments,
  listGitHubPullRequestFiles,
  listGitHubRepositories,
  lookupGitHubRepository,
  getPreflightWriter,
  readGitHubAppConfig,
  updateGitHubCheckRun,
  updateGitHubFindingIssue,
  updateGitHubPullRequestComment,
  writeGitHubRepositoryFile,
  type GitHubCheckRunOutput,
  type GitHubRepositoryRef
} from "../apps/server/src/github-app.js";
import { decryptJson, encryptJson, first, hashToken, run } from "../apps/server/src/cloudflare-storage.js";
import { parseFindingSeverity } from "../apps/server/src/finding-update.js";
import {
  exchangeLinearCode,
  linearAuthorizationUrl,
  linearOAuthConfigFromEnv,
  refreshLinearTokens,
  revokeLinearTokens
} from "../apps/server/src/linear.js";
import {
  exchangeSlackCode,
  readSlackAppConfig,
  slackAuthorizationUrl
} from "../apps/server/src/slack.js";
import {
  handleMcpGatewayInternalRequest,
  handleMcpGatewayRequest,
  pruneExpiredMcpGatewayGrants,
  type McpGatewayBindings
} from "./mcp-gateway.js";
import { importBrokerSigningKeys } from "./broker-signing.js";
import { handleWorkspacePortalRequest, isWorkspacePortalRequest } from "./workspace-portal.js";
import { brokerGitHubWebhookPath, forwardGitHubWebhook, type GitHubWebhookRoute } from "./github-webhook-ingress.js";

type BrokerBindings = McpGatewayBindings & {
  BUGSPRAY_PORTAL_PUBLIC_URL: string;
  BUGSPRAY_RELEASE_SHA?: string;
  GITHUB_WEBHOOK_TENANT?: Fetcher;
  BUGSPRAY_GITHUB_WEBHOOK_TENANT_ID?: string;
  BUGSPRAY_GITHUB_WEBHOOK_INSTALLATION_ID?: string;
  // JSON [{ tenantId, installationId, binding }] for several installations; each binding is a GITHUB_WEBHOOK_TENANT_* service.
  BUGSPRAY_GITHUB_WEBHOOK_ROUTES?: string;
  // JSON allow-list of tenants that may drive the automatic registered-suites check (broker manifest `automaticPr`).
  BUGSPRAY_AUTOMATIC_PR_TENANTS?: string;
  BUGSPRAY_GITHUB_APP_ID?: string;
  BUGSPRAY_GITHUB_USER_CLIENT_ID?: string;
  BUGSPRAY_GITHUB_USER_CLIENT_SECRET?: string;
  BUGSPRAY_GITHUB_APP_PRIVATE_KEY?: string;
  BUGSPRAY_GITHUB_APP_SLUG?: string;
  BUGSPRAY_LINEAR_CLIENT_ID?: string;
  BUGSPRAY_LINEAR_CLIENT_SECRET?: string;
  BUGSPRAY_SLACK_CLIENT_ID?: string;
  BUGSPRAY_SLACK_CLIENT_SECRET?: string;
  BUGSPRAY_SLACK_SIGNING_SECRET?: string;
  // One independently managed JSON secret per tenant-owned Slack app.
  [key: `BUGSPRAY_SLACK_APP_${string}`]: string | undefined;
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
  GITHUB_API_URL?: string;
  LINEAR_API_URL?: string;
  LINEAR_OAUTH_URL?: string;
  SLACK_API_URL?: string;
};

type BrokerTenant = {
  id: string;
  public_origin: string;
};

export function githubWebhookRoutes(env: BrokerBindings): GitHubWebhookRoute[] {
  if (!env.BUGSPRAY_GITHUB_WEBHOOK_ROUTES) {
    return env.GITHUB_WEBHOOK_TENANT || env.BUGSPRAY_GITHUB_WEBHOOK_TENANT_ID ? [{
      tenantId: env.BUGSPRAY_GITHUB_WEBHOOK_TENANT_ID,
      installationId: env.BUGSPRAY_GITHUB_WEBHOOK_INSTALLATION_ID,
      fetcher: env.GITHUB_WEBHOOK_TENANT
    }] : [];
  }
  let routes: unknown;
  try { routes = JSON.parse(env.BUGSPRAY_GITHUB_WEBHOOK_ROUTES); } catch { return []; }
  if (!Array.isArray(routes)) return [];
  const bindings = env as unknown as Record<string, unknown>;
  // An invalid entry keeps its slot without a fetcher, so routing fails closed instead of dropping it.
  return routes.map((route: { tenantId?: unknown; installationId?: unknown; binding?: unknown }) => {
    const binding = typeof route?.binding === "string" && /^GITHUB_WEBHOOK_TENANT_[A-Z0-9_]{1,64}$/.test(route.binding) ? route.binding : "";
    const fetcher = binding ? bindings[binding] as Fetcher | undefined : undefined;
    return {
      tenantId: typeof route?.tenantId === "string" ? route.tenantId : undefined,
      installationId: typeof route?.installationId === "string" ? route.installationId : undefined,
      fetcher: typeof fetcher?.fetch === "function" ? fetcher : undefined
    };
  });
}

/**
 * Which tenants may use the automatic registered-suites routes, and for registered suites exactly
 * which installation, repository, workflow and ref. Absent keeps the original Syncly-only pilot so a
 * broker release cannot change who is allowed before its manifest does. Malformed allows nobody.
 */
export function automaticPrTenants(env: Pick<BrokerBindings, "BUGSPRAY_AUTOMATIC_PR_TENANTS">): AutomaticPrTenant[] {
  if (env.BUGSPRAY_AUTOMATIC_PR_TENANTS === undefined) return [{ tenantId: "syncly", mode: "records-pilot" }];
  try { return z.array(automaticPrTenantSchema).max(32).parse(JSON.parse(env.BUGSPRAY_AUTOMATIC_PR_TENANTS)); }
  catch { console.error("BUGSPRAY_AUTOMATIC_PR_TENANTS is invalid; automatic PR routes are disabled."); return []; }
}

const githubCallbackPath = "/oauth/github/callback";
const personalFlow = z.object({ state: z.string().regex(/^[a-f0-9]{64}$/), challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
const TRANSACTION_TTL_SECONDS = 10 * 60;
const CHECK_RUN_NAME_LIMIT = 255;
const CHECK_RUN_TITLE_LIMIT = 255;
const CHECK_RUN_TEXT_LIMIT = 65_535;
const COMMENT_BODY_LIMIT = 65_536;
const EXTERNAL_ID_LIMIT = 255;
const CHECK_RUN_CONCLUSIONS: GitHubCheckRunConclusion[] =
  ["success", "failure", "neutral", "cancelled", "timed_out", "action_required"];
let signingKeys: Promise<{ privateKey: CryptoKey; publicKey: CryptoKey }> | null = null;

// Internal errors are stable snake_case codes without URLs, tokens or bodies. Passing one on lets the
// tenant show which step failed instead of collapsing it to unexpected_error; other 5xx text stays hidden.
export function brokerErrorMessage(status: number, message: string) {
  return status < 500 || /^[a-z0-9_:.-]{1,120}$/.test(message) ? message : "The integration broker could not complete the request.";
}

export default {
  async fetch(request, env, context) {
    try {
      const url = new URL(request.url);
      if (isWorkspacePortalRequest(request, env.BUGSPRAY_PORTAL_PUBLIC_URL)) {
        return await handleWorkspacePortalRequest(request, env);
      }
      if (url.origin === env.BUGSPRAY_MCP_PUBLIC_URL) {
        return await handleMcpGatewayRequest(request, env, context);
      }
      await validateBindings(env);
      if (url.origin !== env.BUGSPRAY_BROKER_PUBLIC_URL) {
        return json({ error: "The request host does not match the integration broker." }, 421);
      }
      if (request.method === "GET" && url.pathname === "/health") {
        return json({ ok: true, releaseSha: env.BUGSPRAY_RELEASE_SHA?.trim() || null });
      }
      if (request.method === "POST" && url.pathname === "/api/integrations/slack/actions") {
        return await forwardSlackAction(request, env);
      }
      const slackEvents = url.pathname.match(/^\/api\/integrations\/slack\/events(?:\/([a-z0-9-]+))?$/);
      if (request.method === "POST" && slackEvents) return await forwardSlackEvent(request, env, slackEvents[1]);
      if (url.pathname === brokerGitHubWebhookPath) {
        return await forwardGitHubWebhook(request, {
          routes: githubWebhookRoutes(env),
          tenant: (installationId, tenantId) => first(env.CONTROL_DB,
            "SELECT t.id, t.public_origin FROM broker_tenants t JOIN broker_github_installations i ON i.tenant_id=t.id WHERE i.installation_id=? AND t.id=? AND t.active=1",
            [installationId, tenantId])
        });
      }
      if (request.method === "POST" && url.pathname.startsWith("/internal/")) {
        const tenant = await authenticateTenant(request, env);
        // An AI review carries its rendered output and annotations; every other internal request is small.
        const body = await smallJson(request, url.pathname === "/internal/github/ai-review" ? AI_REVIEW_REQUEST_MAX_BYTES
          : url.pathname === "/internal/github/repository/rules-export" ? RULES_EXPORT_REQUEST_MAX_BYTES : undefined);
        if (url.pathname.startsWith("/internal/mcp/")) {
          return await handleMcpGatewayInternalRequest(url.pathname, env, tenant, body);
        }
        if (url.pathname === "/internal/slack/authorize") return await slackAuthorize(env, tenant, body);
        if (url.pathname === "/internal/linear/authorize") return await linearAuthorize(env, tenant, body);
        if (url.pathname === "/internal/linear/refresh") return await linearRefresh(env, tenant, body);
        if (url.pathname === "/internal/linear/revoke") return await linearRevoke(env, tenant, body);
        if (url.pathname === "/internal/github/user-review") {
          const value = parseReviewInput(z.discriminatedUnion("kind", [
            z.object({ kind: z.literal("config"), flow: personalFlow.optional() }).strict(),
            z.object({ kind: z.literal("exchange"), code: z.string().min(1).max(4096), verifier: z.string().min(43).max(128),
              redirectUri: z.string(), flowState: personalFlow.shape.state.optional() }).strict(),
            z.object({ kind: z.literal("user"), token: z.string().min(1).max(2000) }),
            githubReviewTargetSchema.extend({ kind: z.literal("context") }).strict(),
            githubReviewTargetSchema.extend({ kind: z.literal("merge-context"), requestId: mergeRequestIdSchema.optional() }).strict(),
            githubReviewTargetSchema.extend({ kind: z.literal("merge"), sha: mergeSubmissionSchema.shape.expectedHeadSha, method: mergeSubmissionSchema.shape.method, bypassRules: z.boolean() }).strict(),
            githubReviewTargetSchema.extend({ kind: z.literal("state"), sha: mergeSubmissionSchema.shape.expectedHeadSha, ...stateChangeFields }).strict(),
            githubReviewTargetSchema.extend({ kind: z.literal("submit"), sha: z.string().regex(/^[a-f0-9]{40}$/), review: reviewSubmissionSchema }).strict()
          ]), body.operation) as GitHubReviewOperation;
          let reviewStatus = 500;
          try {
            if ("installationId" in value) await tenantInstallation(env, tenant.id, value.installationId);
            // Older tenant Workers can finish their existing direct flows during a rolling deployment.
            if (value.kind === "exchange") {
              if (value.flowState) value.code = await redeemGitHubHandoff(env, tenant, value);
              else if (value.redirectUri !== tenant.public_origin + "/api/github-review/callback" || value.code.length > 1024)
                throw badRequest("Invalid GitHub callback.");
            }
            const reviewResult = await githubUserReview({ clientId: env.BUGSPRAY_GITHUB_USER_CLIENT_ID || "", clientSecret: env.BUGSPRAY_GITHUB_USER_CLIENT_SECRET || "", apiUrl: env.GITHUB_API_URL || "https://api.github.com", app: githubConfig(env) }, value);
            if (value.kind === "config" && value.flow) {
              // Use the PKCE challenge as the opaque actor. Only the tenant cookie holds the verifier and user ID.
              const state = await createTransaction(env, tenant, "github", value.flow.state, value.flow.challenge, "personal");
              reviewResult.brokerFlow = { state, redirectUri: env.BUGSPRAY_BROKER_PUBLIC_URL + githubCallbackPath };
            }
            reviewStatus = 200;
            return json(reviewResult);
          } catch (error) {
            reviewStatus = Number((error as { status?: number }).status) || 500;
            throw error;
          } finally {
            if (value.kind === "state") await auditBestEffort(env, tenant.id, "CHANGE_LINKED_PULL_REQUEST_STATE", `${value.url}@${value.sha} ${value.expectedState} -> ${value.state} by ${value.login}`, reviewStatus);
            if (value.kind === "merge") await auditBestEffort(env, tenant.id, "MERGE_LINKED_PULL_REQUEST", `${value.url}@${value.sha} ${value.method}${value.bypassRules ? " override" : ""} by ${value.login}`, reviewStatus);
            if (value.kind === "submit") await auditBestEffort(env, tenant.id, "SUBMIT_LINKED_PULL_REQUEST_REVIEW", `${value.url}@${value.sha} ${value.review.event} by ${value.login}`, reviewStatus);
          }
        }
        if (url.pathname === "/internal/github/authorize") return await githubAuthorize(env, tenant, body);
        if (url.pathname === "/internal/github/installations") {
          const { results: installations } = await env.CONTROL_DB.prepare(
            "SELECT installation_id AS id, account FROM broker_github_installations WHERE tenant_id = ? ORDER BY account COLLATE NOCASE, installation_id"
          ).bind(tenant.id).all();
          return json({ installations });
        }
        if (url.pathname === "/internal/github/reconnect") return await reconnectGitHub(env, tenant, body);
        if (url.pathname === "/internal/github/repositories") return await githubRepositories(env, tenant, body);
        if (url.pathname === "/internal/github/issues") return await githubIssue(env, tenant, body);
        if (url.pathname === "/internal/github/issues/update") return await githubIssueUpdate(env, tenant, body);
        if (url.pathname === "/internal/github/pull-request/readiness") return await githubReadiness(env, tenant, body);
        if (url.pathname === "/internal/github/pull-request") return await githubPullRequest(env, tenant, body);
        if (url.pathname === "/internal/github/preflight-drift") {
          const installation = await tenantInstallation(env, tenant.id, body.installationId);
          return json(await readDriftRun(githubConfig(env), installation, githubRepositoryRef(body), body.run));
        }
        if (url.pathname === "/internal/github/repository/manifest") {
          const installationId = await tenantInstallation(env, tenant.id, body.installationId);
          const repository = githubRepositoryRef(body);
          const result = await getGitHubManifestBlob(githubConfig(env), installationId, repository,
            requiredCommitSha(body.candidate, "candidate"), typeof body.path === "string" ? body.path : "");
          await auditBestEffort(env, tenant.id, "READ_GITHUB_MANIFEST", `${repository.fullName}@${body.candidate}`, 200);
          return json(result);
        }
        if (url.pathname === "/internal/github/repository/lookup") return await githubRepositoryLookup(env, tenant, body);
        if (url.pathname === "/internal/github/repository/preflight-writer") {
          const installationId = await tenantInstallation(env, tenant.id, body.installationId);
          return json(await getPreflightWriter(githubConfig(env), installationId, githubRepositoryRef(body),
            requiredPositiveInteger(body.githubUserId, "githubUserId"),
            body.pullRequestNumber === undefined ? undefined : requiredPositiveInteger(body.pullRequestNumber, "pullRequestNumber")));
        }
        if (url.pathname === "/internal/github/repository/head") return await githubRepositoryHead(env, tenant, body);
        if (url.pathname === "/internal/github/repository/rules-export") return await githubRulesExport(env, tenant, body);
        if (url.pathname === "/internal/github/records-actions") {
          if (!automaticPrTenants(env).some(t => t.tenantId === tenant.id && t.mode === "records-pilot")) throw badRequest("Records pilot is not enabled for this tenant.");
          const installationId = await tenantInstallation(env, tenant.id, body.installationId);
          const repository = githubRepositoryRef(body);
          const operation = recordsActionsOperationSchema.parse(body.operation);
          const actions = directRecordsActions(githubConfig(env), installationId, repository);
          const signal = AbortSignal.any([request.signal, AbortSignal.timeout(recordsBrokerOperationMs(operation))]);
          let result: unknown;
          if (operation.kind === "dispatch") {
            // A tenant cannot turn this service binding into an arbitrary Actions dispatcher.
            // Independently read the human approval again through GitHub, never body authority.
            const adapters = createRecordsPilotAdapters({ scope: operation.request.identity.scope, actions });
            if (!adapters) throw badRequest("Records scope is not approved.");
            await adapters.transport.dispatch(operation.request, signal);
            result = { accepted: true };
          } else if (operation.kind === "dispatch-standing") {
            await createAutomaticRecordsProvider({ actions, signal }).transport.dispatch(operation.request, signal);
            result = { accepted: true };
          } else if (operation.kind === "suite-check") {
            await createAutomaticRecordsProvider({ actions, signal }).publish(operation.pr, operation.candidate, operation.policyDigest, operation.state, operation.request, operation.reason, operation.detail);
            result = { accepted: true };
          } else result = await actions(operation, signal);
          await auditBestEffort(env, tenant.id, ["dispatch", "dispatch-standing"].includes(operation.kind) ? "DISPATCH_RECORDS_CI" : operation.kind === "suite-check" ? "PUBLISH_REGISTERED_SUITE_CHECK" : "READ_RECORDS_CI", repository.fullName, 200);
          return json(result);
        }
        if (url.pathname === "/internal/github/suite-actions") return await registeredSuiteActions(request, env, tenant, body);
        if (url.pathname === "/internal/github/merge-risk") return await mergeRiskActions(request, env, tenant, body);
        if (url.pathname === "/internal/github/merge-risk/auto-merge") return await mergeRiskAutoMerge(request, env, tenant, body);
        if (url.pathname === "/internal/github/ai-review") return await aiReviewActions(request, env, tenant, body);
        if (url.pathname === "/internal/github/pull-request/suite-evidence") {
          const installationId = await tenantInstallation(env, tenant.id, body.installationId);
          const repository = githubRepositoryRef(body);
          if (!registryBindingSchema.shape.candidateCommit.safeParse(body.candidate).success) throw badRequest("Suite evidence requires a full candidate SHA.");
          const result = await getGitHubSuiteEvidence(githubConfig(env), installationId, repository,
            requiredPositiveInteger(body.pullRequestNumber, "pullRequestNumber"), requiredCommitSha(body.candidate, "candidate"));
          await auditBestEffort(env, tenant.id, "READ_GITHUB_SUITE_EVIDENCE", `${repository.fullName}#${body.pullRequestNumber}`, 200);
          return json(result);
        }
        if (url.pathname === "/internal/github/pull-request/head") return await githubPullRequestHead(env, tenant, body);
        if (url.pathname === "/internal/github/pull-request/files") return await githubPullRequestFiles(env, tenant, body);
        if (url.pathname === "/internal/github/repository/tarball") return await githubRepositoryTarball(env, tenant, body);
        if (url.pathname === "/internal/github/check-runs/find") return await githubFindCheckRun(env, tenant, body);
        if (url.pathname === "/internal/github/check-runs/create") return await githubCreateCheckRun(env, tenant, body);
        if (url.pathname === "/internal/github/check-runs/update") return await githubUpdateCheckRun(env, tenant, body);
        if (url.pathname === "/internal/github/comments/list") return await githubListComments(env, tenant, body);
        if (url.pathname === "/internal/github/comments/create") return await githubCreateComment(env, tenant, body);
        if (url.pathname === "/internal/github/comments/update") return await githubUpdateComment(env, tenant, body);
      }
      if (request.method === "GET" && url.pathname === "/oauth/slack/callback") return await slackCallback(env, url);
      if (request.method === "GET" && url.pathname === "/oauth/linear/callback") return await linearCallback(env, url);
      if (request.method === "GET" && url.pathname === githubCallbackPath) return await githubCallback(env, url);
      return json({ error: "Broker route not found." }, 404);
    } catch (error) {
      const status = Number((error as { status?: unknown }).status) || 500;
      const message = error instanceof Error ? error.message : String(error);
      if (status >= 500) console.error(message);
      return json({ error: brokerErrorMessage(status, message) }, status);
    }
  },

  async scheduled(_event, env) {
    await Promise.all([
      run(env.CONTROL_DB, "DELETE FROM oauth_transactions WHERE expires_at < ?", [Math.floor(Date.now() / 1000) - 24 * 60 * 60]),
      pruneExpiredMcpGatewayGrants(env)
    ]);
  }
} satisfies ExportedHandler<BrokerBindings>;

/**
 * The automatic registered-suites check for a tenant's own repository. Repository, workflow and ref
 * come from the broker allow-list; the request may only name them to match. Dispatch and success are
 * re-verified here against GitHub, so a tenant cannot use this as a general Actions dispatcher.
 */
async function registeredSuiteActions(request: Request, env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const entries = automaticPrTenants(env).filter((t): t is Extract<AutomaticPrTenant, { mode: "registered-suites" }> => t.tenantId === tenant.id && t.mode === "registered-suites");
  if (!entries.length) throw badRequest("Registered suites are not enabled for this tenant.");
  const installationId = await tenantInstallation(env, tenant.id, body.installationId);
  const repository = githubRepositoryRef(body);
  // A tenant may gate several repositories; each is its own allow-list entry.
  const entry = entries.find(t => t.repositoryId === repository.id);
  if (!entry || installationId !== entry.installationId || repository.fullName.toLowerCase() !== entry.repository.toLowerCase()) {
    throw Object.assign(new Error("The repository is not approved for registered suites."), { status: 403 });
  }
  const target: RegisteredSuiteTarget = { repositoryId: entry.repositoryId, repository: entry.repository.toLowerCase(), workflow: entry.workflow, ref: entry.ref };
  const operation = registeredSuiteOperationSchema(target).parse(body.operation);
  const actions = directRegisteredSuiteActions(githubConfig(env), installationId, target);
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(recordsBrokerOperationMs(operation))]);
  const slug = env.BUGSPRAY_GITHUB_APP_SLUG?.trim();
  let result: unknown;
  if (operation.kind === "dispatch-registered") result = await brokerDispatchRegistered(actions, target, operation, signal);
  else if (operation.kind === "publish-registered-preflight") {
    await brokerCurrentRequest(actions, target, operation.request, signal);
    const confirmation = await signedTenantRequest(env, tenant, "suite-preflight", {
      kind: "suite_preflight", requestId: operation.request.requestId, policyDigest: operation.policyDigest, receipt: operation.receipt
    }, AbortSignal.any([signal, AbortSignal.timeout(10000)]));
    if (!confirmation.ok || (await confirmation.json<{ confirmed?: boolean }>()).confirmed !== true) throw new Error("registered_preflight_unconfirmed");
    result = await actions(operation, signal);
  }
  else if (operation.kind === "suite-check") result = await brokerPublishRegistered(actions, target, operation, slug ? { login: `${slug}[bot]`, type: "Bot" } : null, signal);
  // Never through the read fall-through: a retire is honoured only once GitHub shows the work is over.
  else if (operation.kind === "retire-registered") result = await brokerRetireRegistered(actions, target, operation, signal);
  else result = await actions(operation, signal);
  await auditBestEffort(env, tenant.id, operation.kind === "dispatch-registered" ? "DISPATCH_REGISTERED_SUITES" : operation.kind === "publish-registered-preflight" ? "PUBLISH_REGISTERED_PREFLIGHT" : operation.kind === "suite-check" ? "PUBLISH_REGISTERED_SUITE_CHECK"
    : operation.kind === "retire-registered" ? "RETIRE_REGISTERED_SUITES" : "READ_REGISTERED_SUITES", repository.fullName, 200);
  return json(result);
}

/**
 * The "Bugspray / merge risk" check. It adds no repository of its own: a tenant may read pull requests and
 * publish this one check only on a repository the automatic PR allow-list already approves for it -- a
 * registered-suites entry's exact repository and installation, or the Records repository for the
 * records-pilot tenant. The operation schema is strict and carries no markdown; the publish re-reads the PR
 * and refuses any head but its current open one.
 */
function mergeRiskActions(request: Request, env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  return pullRequestCheckRoute(request, env, tenant, body, { code: "merge_risk", schema: mergeRiskOperationSchema, direct: directMergeRiskActions,
    timeoutMs: recordsBrokerOperationMs, audit: (operation, repository) => [operation.kind === "merge-risk-check" ? "PUBLISH_MERGE_RISK_CHECK" : operation.kind === "ticket-guidance" ? "PUBLISH_MERGE_RISK_TICKET_GUIDANCE" : "READ_MERGE_RISK", `${repository}#${operation.pr}`] });
}

/**
 * The "Bugspray / AI review" check: a second-opinion model review, informational like merge risk and gated by
 * the same allow-list. The tenant supplies only the check's output for a pull request head; the check name,
 * the `neutral` conclusion and the external id are fixed by ai-review-github.ts, which re-reads the pull
 * request and refuses any head but its current open one.
 */
function aiReviewActions(request: Request, env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  return pullRequestCheckRoute(request, env, tenant, body, { code: "ai_review", schema: aiReviewOperationSchema, direct: directAiReviewActions,
    timeoutMs: () => AI_REVIEW_BUDGET_MS, audit: (operation, repository) => ["PUBLISH_AI_REVIEW_CHECK", `${repository}#${operation.pullNumber}@${operation.headSha}`] });
}

/** One informational pull request check route: an allow-listed repository, a strict operation, run with a bounded signal and audited. */
async function pullRequestCheckRoute<O>(request: Request, env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>, route: {
  code: string; schema: z.ZodType<O>; timeoutMs: (operation: O) => number; audit: (operation: O, repository: string) => [action: string, target: string];
  direct: (config: ReturnType<typeof githubConfig>, installationId: number, repository: GitHubRepositoryRef) => (operation: O, signal: AbortSignal) => Promise<unknown>;
}) {
  const { installationId, repository } = await approvedMergeRiskRepository(env, tenant, body, route.code);
  const parsed = route.schema.safeParse(body.operation);
  if (!parsed.success) throw badRequest(`${route.code}_operation_invalid`);
  const operation = parsed.data;
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(route.timeoutMs(operation))]);
  const result = await route.direct(githubConfig(env), installationId, repository)(operation, signal);
  await auditBestEffort(env, tenant.id, ...route.audit(operation, repository.fullName), 200);
  return json(result);
}

/**
 * The merge step of the merge-risk check: the human override read, auto-merge, and turning off auto-merge
 * this App enabled. Its own route and token scopes keep contents write away from the reading and publishing
 * operations. The same allow-list as /internal/github/merge-risk decides the repository. `auto-merge` never
 * takes the tenant's word that a head is eligible: merge-risk-merge.ts re-reads the pull request and this
 * App's own merge-risk and registered-suites checks from GitHub first, and refuses anything else.
 */
async function mergeRiskAutoMerge(request: Request, env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const { installationId, repository } = await approvedMergeRiskRepository(env, tenant, body);
  const parsed = mergeRiskMergeOperationSchema.safeParse(body.operation);
  if (!parsed.success) throw badRequest("merge_risk_operation_invalid");
  const operation = parsed.data;
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]);
  const action = operation.kind === "override" ? "READ_MERGE_RISK_OVERRIDE" : operation.kind === "auto-merge" ? "MERGE_PULL_REQUEST" : "DISABLE_AUTO_MERGE";
  const target = `${repository.fullName}#${operation.pr}${"candidate" in operation ? `@${operation.candidate}` : ""}`;
  try {
    const result = await directMergeRiskMergeActions(githubConfig(env), installationId, repository)(operation, signal);
    await auditBestEffort(env, tenant.id, action, target, 200);
    return json(result);
  } catch (error) {
    // Every attempt is audited, refused or not; the error carries a stable code back to the tenant.
    const code = error instanceof Error ? error.message : "";
    await auditBestEffort(env, tenant.id, action, target, code === AUTO_MERGE_PERMISSION_MISSING ? 403 : 409);
    throw error;
  }
}

/**
 * The installation and repository of a merge-risk (or AI review) request, when the automatic PR allow-list
 * approves them for the tenant. Refusals carry the route's `code` prefix.
 */
async function approvedMergeRiskRepository(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>, code = "merge_risk") {
  const entries = automaticPrTenants(env).filter(t => t.tenantId === tenant.id);
  if (!entries.length) throw badRequest(`${code}_not_enabled`);
  const installationId = await tenantInstallation(env, tenant.id, body.installationId);
  const repository = githubRepositoryRef(body);
  const name = repository.fullName.toLowerCase();
  const approved = entries.some(t => t.mode === "registered-suites"
    ? t.repositoryId === repository.id && t.installationId === installationId && t.repository.toLowerCase() === name
    : repository.id === RECORDS_REPOSITORY_ID && name === RECORDS_REPOSITORY);
  if (!approved) throw Object.assign(new Error(`${code}_repository_not_approved`), { status: 403 });
  return { installationId, repository };
}

/** Resolve routing only from the authenticated Slack workspace, never a caller-supplied tenant URL. */
async function forwardSlackAction(request: Request, env: BrokerBindings) {
  const bytes = await readBoundedRequestBody(request, 64 * 1024);
  if (!bytes) return json({ error: "Slack interaction exceeds 64 KiB." }, 413);
  let interaction: { team?: { id?: string }; actions?: Array<{ action_id?: string }> };
  try { interaction = JSON.parse(new URLSearchParams(new TextDecoder().decode(bytes)).get("payload") || ""); }
  catch { return json({ error: "Invalid Slack interaction." }, 400); }
  if (!interaction || typeof interaction.team?.id !== "string") return json({ error: "Slack workspace is required." }, 400);
  const tenant = await first(env.CONTROL_DB, `SELECT t.id, t.public_origin FROM broker_tenants t
    JOIN broker_slack_workspaces s ON s.tenant_id=t.id WHERE s.team_id=? AND t.active=1`, [interaction.team.id]);
  if (!tenant) return json({ error: "Slack workspace is not connected." }, 403);
  // The unsigned workspace only selects a verifier; nothing is forwarded before its signature passes.
  const config = slackConfig(env, String(tenant.id));
  if (!verifySlackSignature(config.signingSecret, request.headers.get("x-slack-request-timestamp"),
    request.headers.get("x-slack-signature"), new Uint8Array(bytes))) return json({ error: "Invalid Slack signature." }, 401);
  if (Array.isArray(interaction.actions) && interaction.actions.length === 1 && interaction.actions[0]?.action_id === "slack_regenerate") {
    return forwardSignedSlack(env, tenant, "agent", { kind: "slack_agent", surface: "interactivity", delivery: slackDelivery(request, bytes) });
  }
  return forwardSignedSlack(env, tenant, "actions", { kind: "slack_action", interaction });
}

/** The tenant path only selects a verifier; signed workspace identity must agree before delivery. */
async function forwardSlackEvent(request: Request, env: BrokerBindings, tenantId?: string) {
  const bytes = await readBoundedRequestBody(request, 64 * 1024);
  if (!bytes) return json({ error: "Slack event exceeds 64 KiB." }, 413);
  let payload: { type?: unknown; team_id?: unknown; challenge?: unknown };
  try { payload = JSON.parse(new TextDecoder().decode(bytes)); }
  catch { return json({ error: "Invalid Slack event." }, 400); }
  if (!payload || typeof payload !== "object") return json({ error: "Invalid Slack event." }, 400);
  const challenge = payload.type === "url_verification";
  if (!challenge && (typeof payload.team_id !== "string" || payload.team_id.length > 200)) return json({ error: "Slack workspace is required." }, 400);
  const tenant = tenantId
    ? await first(env.CONTROL_DB, "SELECT id, public_origin FROM broker_tenants WHERE id=? AND active=1", [tenantId])
    : challenge ? null : await first(env.CONTROL_DB, `SELECT t.id, t.public_origin FROM broker_tenants t
      JOIN broker_slack_workspaces s ON s.tenant_id=t.id WHERE s.team_id=? AND t.active=1`, [String(payload.team_id)]);
  if (!tenant && (tenantId || !challenge)) return json({ error: "Slack tenant is not connected." }, 403);
  const config = slackConfig(env, tenant ? String(tenant.id) : undefined);
  if (!verifySlackSignature(config.signingSecret, request.headers.get("x-slack-request-timestamp"),
    request.headers.get("x-slack-signature"), new Uint8Array(bytes))) return json({ error: "Invalid Slack signature." }, 401);
  if (challenge) {
    if (typeof payload.challenge !== "string" || !payload.challenge || payload.challenge.length > 1000) return json({ error: "Invalid Slack challenge." }, 400);
    return json({ challenge: payload.challenge });
  }
  const workspace = await first(env.CONTROL_DB, "SELECT tenant_id FROM broker_slack_workspaces WHERE team_id=?", [String(payload.team_id)]);
  if (workspace?.tenant_id !== tenant!.id) return json({ error: "Slack workspace does not match this tenant." }, 403);
  return forwardSignedSlack(env, tenant!, "agent", { kind: "slack_agent", surface: "events", delivery: slackDelivery(request, bytes) });
}

function slackDelivery(request: Request, bytes: ArrayBuffer) {
  return { body: new TextDecoder().decode(bytes), timestamp: request.headers.get("x-slack-request-timestamp")!,
    signature: request.headers.get("x-slack-signature")! };
}

async function forwardSignedSlack(env: BrokerBindings, tenant: Record<string, unknown>,
  receiver: "actions" | "agent", claims: Record<string, unknown>) {
  const response = await signedTenantRequest(env, tenant, `slack/${receiver}`, claims, AbortSignal.timeout(2500));
  if (response.status >= 300 && response.status < 400) return json({ error: "Slack receiver redirects are not allowed." }, 502);
  if (!response.headers.get("content-type")?.startsWith("application/json")) return json({ error: "Invalid Slack receiver response." }, 502);
  return json(await response.json(), response.status);
}

async function signedTenantRequest(env: BrokerBindings, tenant: Record<string, unknown>,
  path: "slack/actions" | "slack/agent" | "suite-preflight", claims: Record<string, unknown>, signal: AbortSignal) {
  const origin = validatedOrigin(String(tenant.public_origin));
  const { privateKey } = await brokerKeys(env);
  const result = await new SignJWT({ ...claims, tenantId: tenant.id })
    .setProtectedHeader({ alg: "ES256", typ: "JWT" }).setIssuer(env.BUGSPRAY_BROKER_PUBLIC_URL)
    .setAudience(origin).setJti(crypto.randomUUID()).setIssuedAt().setExpirationTime("2m").sign(privateKey);
  return fetch(`${origin}/api/integrations/broker/${path}`, {
    method: "POST", redirect: "manual", signal,
    headers: { "Content-Type": "application/json", ...(env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET ? {
      "CF-Access-Client-Id": env.CF_ACCESS_CLIENT_ID, "CF-Access-Client-Secret": env.CF_ACCESS_CLIENT_SECRET
    } : {}) }, body: JSON.stringify({ result })
  });
}

async function slackAuthorize(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const state = requiredState(body.state);
  const actor = requiredActor(body.actor);
  const config = slackConfig(env, tenant.id);
  const transaction = await createTransaction(env, tenant, "slack", state, actor);
  return json({
    url: slackAuthorizationUrl(config, `${env.BUGSPRAY_BROKER_PUBLIC_URL}/oauth/slack/callback`, transaction, body.mentions === true)
  });
}

async function githubAuthorize(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const state = requiredState(body.state);
  const actor = requiredActor(body.actor);
  const transaction = await createTransaction(env, tenant, "github", state, actor);
  return json({ url: githubInstallationUrl(githubConfig(env), transaction) });
}

async function linearAuthorize(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const state = requiredState(body.state);
  const actor = requiredActor(body.actor);
  const transaction = await createTransaction(env, tenant, "linear", state, actor);
  return json({
    url: linearAuthorizationUrl(
      linearConfig(env),
      `${env.BUGSPRAY_BROKER_PUBLIC_URL}/oauth/linear/callback`,
      transaction
    )
  });
}

async function slackCallback(env: BrokerBindings, url: URL) {
  const transaction = await claimTransaction(env, requiredQuery(url, "state"), "slack");
  if (url.searchParams.get("error")) throw badRequest(`Slack authorization failed: ${url.searchParams.get("error")}.`);
  const connection = await exchangeSlackCode(
    slackConfig(env, transaction.tenantId),
    `${env.BUGSPRAY_BROKER_PUBLIC_URL}/oauth/slack/callback`,
    requiredQuery(url, "code")
  );
  if (!connection.teamId) throw Object.assign(new Error("Slack did not identify the connected workspace."), { status: 502 });
  await claimSlackWorkspace(env, transaction.tenantId, connection.teamId, connection.teamName);
  await deliverResult(env, transaction, {
    kind: "slack",
    accessToken: connection.accessToken,
    teamId: connection.teamId,
    teamName: connection.teamName
  });
  await auditBestEffort(env, transaction.tenantId, "CONNECT_SLACK", connection.teamId, 200);
  return Response.redirect(`${transaction.publicOrigin}/settings?slack=connected`, 302);
}

// The browser carries a short-lived encrypted handoff. Neither the code nor the verifier is stored in D1.
async function githubHandoffKey(env: BrokerBindings) {
  if (!env.BUGSPRAY_GITHUB_USER_CLIENT_SECRET) throw badRequest("Personal GitHub authorization is not configured.");
  return hashToken("bugspray/github-user-handoff/v1:" + env.BUGSPRAY_GITHUB_USER_CLIENT_SECRET);
}

async function personalGitHubCallback(env: BrokerBindings, url: URL, transaction: Awaited<ReturnType<typeof claimTransaction>>) {
  const params = url.searchParams;
  if (params.has("installation_id") || params.has("error") || params.getAll("code").length !== 1)
    throw badRequest("GitHub authorization did not complete. Return to Bugspray to reconnect.");
  const code = parseReviewInput(z.string().min(1).max(1024), params.get("code"));
  const { tenantId, publicOrigin, tenantState, actor, id } = transaction;
  const handoff = await encryptJson(await githubHandoffKey(env), {
    tenantId, publicOrigin, state: tenantState, challenge: actor, id, code, expires: Date.now() + 120_000
  });
  const destination = new URL("/api/github-review/callback", validatedOrigin(publicOrigin));
  destination.searchParams.set("state", tenantState);
  destination.searchParams.set("handoff", handoff);
  return new Response(null, { status: 303, headers: {
    Location: destination.toString(), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer"
  } });
}

async function redeemGitHubHandoff(env: BrokerBindings, tenant: BrokerTenant, value: Extract<GitHubReviewOperation, { kind: "exchange" }>) {
  const invalid = () => badRequest("Invalid or expired GitHub authorization. Connect again.");
  if (value.redirectUri !== env.BUGSPRAY_BROKER_PUBLIC_URL + githubCallbackPath) throw invalid();
  const key = await githubHandoffKey(env);
  const payload = await decryptJson<unknown>(key, value.code).catch(() => null);
  const ticket = z.object({
    tenantId: z.literal(tenant.id), publicOrigin: z.literal(tenant.public_origin), state: z.literal(value.flowState),
    challenge: z.literal(await hashToken(value.verifier)), id: z.string().uuid(), code: z.string().min(1).max(1024), expires: z.number()
  }).safeParse(payload);
  if (!ticket.success || ticket.data.expires <= Date.now()) throw invalid();
  // Atomic consumption prevents a second exchange, even for concurrent requests.
  const consumed = await run(env.CONTROL_DB,
    "DELETE FROM oauth_transactions WHERE id = ? AND tenant_id = ? AND provider = 'github' AND claimed_at IS NOT NULL AND expires_at >= ?",
    [ticket.data.id, tenant.id, Math.floor(Date.now() / 1000)]);
  if (!consumed.meta.changes) throw invalid();
  return ticket.data.code;
}

async function githubCallback(env: BrokerBindings, url: URL) {
  if (url.searchParams.getAll("state").length !== 1) throw badRequest("Expected one GitHub state.");
  const transaction = await claimTransaction(env, requiredQuery(url, "state"), "github");
  // Dispatch only on the verified transaction. A query parameter cannot select installation privileges.
  if (transaction.githubFlow === "personal") return personalGitHubCallback(env, url, transaction);
  if (transaction.githubFlow !== undefined) throw badRequest("Unknown GitHub authorization flow.");
  const installationId = Number(requiredQuery(url, "installation_id"));
  if (!Number.isSafeInteger(installationId) || installationId < 1) throw badRequest("GitHub returned an invalid installation ID.");
  const installation = await getGitHubInstallation(githubConfig(env), installationId);
  const timestamp = new Date().toISOString();
  await run(
    env.CONTROL_DB,
    `INSERT INTO broker_github_installations (installation_id, tenant_id, account, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(installation_id) DO UPDATE SET account = excluded.account, updated_at = excluded.updated_at
     WHERE broker_github_installations.tenant_id = excluded.tenant_id`,
    [installation.id, transaction.tenantId, installation.account, timestamp, timestamp]
  );
  const owner = await first(
    env.CONTROL_DB,
    "SELECT tenant_id FROM broker_github_installations WHERE installation_id = ?",
    [installationId]
  );
  if (owner?.tenant_id !== transaction.tenantId) {
    throw Object.assign(new Error("That GitHub installation belongs to another bugspray tenant."), { status: 409 });
  }
  await deliverResult(env, transaction, {
    kind: "github",
    installationId: installation.id,
    account: installation.account
  });
  await auditBestEffort(env, transaction.tenantId, "CONNECT_GITHUB", String(installation.id), 200);
  return Response.redirect(`${transaction.publicOrigin}/settings?github=connected`, 302);
}

async function linearCallback(env: BrokerBindings, url: URL) {
  const transaction = await claimTransaction(env, requiredQuery(url, "state"), "linear");
  if (url.searchParams.get("error")) throw badRequest(`Linear authorization failed: ${url.searchParams.get("error")}.`);
  const connection = await exchangeLinearCode(
    linearConfig(env),
    `${env.BUGSPRAY_BROKER_PUBLIC_URL}/oauth/linear/callback`,
    requiredQuery(url, "code")
  );
  await claimLinearWorkspace(env, transaction.tenantId, connection.workspaceId, connection.workspaceName);
  await deliverResult(env, transaction, {
    kind: "linear",
    accessToken: connection.tokens.accessToken,
    refreshToken: connection.tokens.refreshToken,
    expiresAt: connection.tokens.expiresAt,
    appUserId: connection.appUserId,
    workspaceId: connection.workspaceId,
    workspaceName: connection.workspaceName
  });
  await auditBestEffort(env, transaction.tenantId, "CONNECT_LINEAR", connection.workspaceId, 200);
  return Response.redirect(`${transaction.publicOrigin}/settings?linear=connected`, 302);
}

async function linearRefresh(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  await tenantLinearWorkspace(env, tenant.id, body.workspaceId);
  const refreshToken = requiredLinearToken(body.refreshToken);
  return json(await refreshLinearTokens(linearConfig(env), refreshToken));
}

async function linearRevoke(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  await tenantLinearWorkspace(env, tenant.id, body.workspaceId);
  await revokeLinearTokens(linearConfig(env), {
    accessToken: requiredLinearToken(body.accessToken),
    refreshToken: requiredLinearToken(body.refreshToken)
  });
  await auditBestEffort(env, tenant.id, "DISCONNECT_LINEAR", String(body.workspaceId), 200);
  return json({ revoked: true });
}

/** Only restore an installation already assigned to the authenticated workspace. */
async function reconnectGitHub(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const id = await tenantInstallation(env, tenant.id, body.installationId);
  const installation = await getGitHubInstallation(githubConfig(env), id).catch(error => {
    if (error.notFound) throw Object.assign(new Error("This GitHub installation is no longer available. Install the GitHub App again."), { status: 409 });
    throw error;
  });
  if (installation.suspended || installation.account !== body.account) {
    throw Object.assign(new Error("The GitHub installation is suspended or the account changed. Check the installation on GitHub."), { status: 409 });
  }
  return json({ id, account: installation.account });
}

async function githubRepositories(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const installationId = await tenantInstallation(env, tenant.id, body.installationId);
  return json({ repositories: await listGitHubRepositories(githubConfig(env), installationId) });
}

async function githubIssue(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const installationId = await tenantInstallation(env, tenant.id, body.installationId);
  const repositoryId = Number(body.repositoryId);
  const repository = typeof body.repository === "string" ? body.repository : "";
  const title = typeof body.title === "string" ? body.title : "";
  const issueBody = typeof body.body === "string" ? body.body : "";
  if (!Number.isSafeInteger(repositoryId) || repositoryId < 1 || !repository || !title || !issueBody) {
    throw badRequest("A valid repository, title, and issue body are required.");
  }
  const issue = await createGitHubAppIssue(
    githubConfig(env),
    installationId,
    { id: repositoryId, fullName: repository, private: false },
    title.slice(0, 256),
    issueBody.slice(0, 65_536)
  );
  await auditBestEffort(env, tenant.id, "CREATE_GITHUB_ISSUE", `${repository}#${issue.number}`, 201);
  return json(issue, 201);
}

async function githubIssueUpdate(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const installationId = await tenantInstallation(env, tenant.id, body.installationId);
  const repository = githubRepositoryRef(body);
  const issueNumber = requiredPositiveInteger(body.issueNumber, "issueNumber");
  const severity = parseFindingSeverity(body.severity);
  const status = body.status;
  if (!isFindingStatus(status)) throw badRequest("status is invalid.");
  await updateGitHubFindingIssue(githubConfig(env), installationId, repository, { issueNumber, severity, status });
  await auditBestEffort(env, tenant.id, "UPDATE_GITHUB_ISSUE", `${repository.fullName}#${issueNumber}`, 200);
  return json({ updated: true });
}

async function githubReadiness(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const installationId = await tenantInstallation(env, tenant.id, body.installationId);
  const parsed = z.object({
    pullRequestUrl: z.string().url().max(2048), expectedHeadSha: z.union([z.literal(""), z.string().regex(/^[a-f0-9]{40}$/)])
  }).safeParse(body);
  if (!parsed.success) throw badRequest("manual_merge_invalid_link");
  const { pullRequestUrl, expectedHeadSha } = parsed.data;
  return json(await linkedPullRequestReadiness(githubConfig(env), installationId, pullRequestUrl, expectedHeadSha));
}

async function githubPullRequest(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const installationId = await tenantInstallation(env, tenant.id, body.installationId);
  const pullRequestUrl = typeof body.pullRequestUrl === "string" ? body.pullRequestUrl : "";
  if (!pullRequestUrl) throw badRequest("pullRequestUrl is required.");
  return json({ status: await getGitHubPullRequestStatus(githubConfig(env), installationId, pullRequestUrl) });
}

// The pull request quality gate, proxied.
//
// A brokered tenant holds no GitHub App credentials, so every call the gate makes has to come
// through here: reading the head a comment trigger names, listing the changed files and reading
// the tree it has to analyze, opening and concluding the check run, and keeping the advisory
// comment. Each one guards the installation against the calling tenant first, then reuses the same
// github-app.ts function the self-hosted path calls directly -- so the scoped installation tokens
// (`checks: write` for a check run, `pull_requests: read` for a head or a changed-file list,
// `pull_requests: write` for a comment, `contents: read` for the archive, each pinned to the one
// repository) are minted identically on both paths. Writes are audited; reads follow /repositories
// and /pull-request, which are not -- except the archive, which leaves with source in it.

async function githubPullRequestHead(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const installationId = await tenantInstallation(env, tenant.id, body.installationId);
  const repository = githubRepositoryRef(body);
  return json(await getGitHubPullRequestHead(
    githubConfig(env),
    installationId,
    repository,
    requiredPositiveInteger(body.pullRequestNumber, "pullRequestNumber")
  ));
}

async function githubPullRequestFiles(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const installationId = await tenantInstallation(env, tenant.id, body.installationId);
  const repository = githubRepositoryRef(body);
  return json(await listGitHubPullRequestFiles(
    githubConfig(env),
    installationId,
    repository,
    requiredPositiveInteger(body.pullRequestNumber, "pullRequestNumber")
  ));
}

/**
 * The repository archive at a commit, streamed straight through to the tenant.
 *
 * The tenant holds no GitHub credentials, and this endpoint exists so that stays true: the broker
 * mints the `contents: read` token, spends it here, and passes on bytes -- it never hands the
 * tenant a token to fetch the archive with itself. Nothing is buffered on the way. `smallJson`'s
 * 64KB cap applies to the request body, which really is small JSON, and says nothing about the
 * response; a Worker can return an upstream `body` as a ReadableStream at constant memory however
 * large the archive is, and reading the request first does not change that.
 *
 * Unlike the other reads this one is audited: it takes a copy of the customer's source out of
 * GitHub, so it needs to be as visible in the audit trail as a write.
 */
async function githubRepositoryTarball(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const installationId = await tenantInstallation(env, tenant.id, body.installationId);
  const repository = githubRepositoryRef(body);
  const ref = requiredCommitSha(body.ref, "ref");
  const upstream = await getGitHubRepositoryTarball(githubConfig(env), installationId, repository, ref);
  await auditBestEffort(env, tenant.id, "READ_GITHUB_TARBALL", `${repository.fullName}@${ref}`, 200);
  // Not json(): that would read the archive into a string. The body is handed on as it arrives.
  return new Response(upstream.body, {
    status: 200,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/gzip",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff"
    }
  });
}

async function githubFindCheckRun(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const installationId = await tenantInstallation(env, tenant.id, body.installationId);
  const repository = githubRepositoryRef(body);
  const checkRun = await findGitHubCheckRun(githubConfig(env), installationId, repository, {
    name: requiredText(body.name, "name", CHECK_RUN_NAME_LIMIT),
    headSha: requiredCommitSha(body.headSha),
    externalId: requiredText(body.externalId, "externalId", EXTERNAL_ID_LIMIT)
  });
  return json({ checkRun });
}

async function githubCreateCheckRun(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const installationId = await tenantInstallation(env, tenant.id, body.installationId);
  const repository = githubRepositoryRef(body);
  const headSha = requiredCommitSha(body.headSha);
  const checkRun = await createGitHubCheckRun(githubConfig(env), installationId, repository, {
    name: requiredText(body.name, "name", CHECK_RUN_NAME_LIMIT),
    headSha,
    status: requiredCheckRunStatus(body.status),
    ...(body.detailsUrl === undefined ? {} : { detailsUrl: requiredHttpUrl(body.detailsUrl, "detailsUrl") }),
    ...(body.externalId === undefined ? {} : { externalId: requiredText(body.externalId, "externalId", EXTERNAL_ID_LIMIT) }),
    ...(body.output === undefined ? {} : { output: requiredCheckRunOutput(body.output) })
  });
  await auditBestEffort(env, tenant.id, "CREATE_GITHUB_CHECK_RUN", `${repository.fullName}@${headSha}`, 201);
  return json({ checkRun }, 201);
}

async function githubUpdateCheckRun(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const installationId = await tenantInstallation(env, tenant.id, body.installationId);
  const repository = githubRepositoryRef(body);
  const checkRunId = requiredPositiveInteger(body.checkRunId, "checkRunId");
  const status = requiredCheckRunStatus(body.status);
  const conclusion = optionalCheckRunConclusion(body.conclusion);
  if (status === "completed" && !conclusion) throw badRequest("A completed check run requires a conclusion.");
  const checkRun = await updateGitHubCheckRun(githubConfig(env), installationId, repository, checkRunId, {
    status,
    ...(conclusion ? { conclusion } : {}),
    ...(body.detailsUrl === undefined ? {} : { detailsUrl: requiredHttpUrl(body.detailsUrl, "detailsUrl") }),
    ...(body.output === undefined ? {} : { output: requiredCheckRunOutput(body.output) })
  });
  await auditBestEffort(env, tenant.id, "UPDATE_GITHUB_CHECK_RUN", `${repository.fullName}#${checkRunId}`, 200);
  return json({ checkRun });
}

async function githubListComments(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const installationId = await tenantInstallation(env, tenant.id, body.installationId);
  const repository = githubRepositoryRef(body);
  return json({
    comments: await listGitHubPullRequestComments(
      githubConfig(env),
      installationId,
      repository,
      requiredPositiveInteger(body.pullRequestNumber, "pullRequestNumber")
    )
  });
}

async function githubCreateComment(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const installationId = await tenantInstallation(env, tenant.id, body.installationId);
  const repository = githubRepositoryRef(body);
  const pullRequestNumber = requiredPositiveInteger(body.pullRequestNumber, "pullRequestNumber");
  const comment = await createGitHubPullRequestComment(
    githubConfig(env),
    installationId,
    repository,
    pullRequestNumber,
    requiredText(body.body, "body", COMMENT_BODY_LIMIT)
  );
  await auditBestEffort(env, tenant.id, "CREATE_GITHUB_PR_COMMENT", `${repository.fullName}#${pullRequestNumber}`, 201);
  return json({ comment }, 201);
}

/** Null rather than an error when the comment is gone: the gate writes a new one instead. */
async function githubUpdateComment(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const installationId = await tenantInstallation(env, tenant.id, body.installationId);
  const repository = githubRepositoryRef(body);
  const commentId = requiredPositiveInteger(body.commentId, "commentId");
  const comment = await updateGitHubPullRequestComment(
    githubConfig(env),
    installationId,
    repository,
    commentId,
    requiredText(body.body, "body", COMMENT_BODY_LIMIT)
  );
  await auditBestEffort(
    env,
    tenant.id,
    "UPDATE_GITHUB_PR_COMMENT",
    `${repository.fullName}#${commentId}`,
    comment ? 200 : 404
  );
  return json({ comment });
}

// Design rule sets: resolve a repository and a branch head for import and drift checks (reads, not audited, like
// /repositories), and write one rules.json for export. The write is the narrowest contents: write path the broker
// has: the tenant's own installation, a repository that installation reaches (re-read with the write token),
// a single repository-relative .json file whose content must be a valid design rule manifest, and a token
// minted for that one call. Every attempt is audited, refused or not.
const RULES_EXPORT_REQUEST_MAX_BYTES = REGISTRY_MAX_BYTES + 16 * 1024;

async function githubRepositoryLookup(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const installationId = await tenantInstallation(env, tenant.id, body.installationId);
  const repository = requiredText(body.repository, "repository", 200);
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repository)) throw badRequest("repository must be owner/name.");
  return json(await lookupGitHubRepository(githubConfig(env), installationId, repository));
}

async function githubRepositoryHead(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const installationId = await tenantInstallation(env, tenant.id, body.installationId);
  const branch = body.branch === undefined ? undefined : requiredText(body.branch, "branch", 200);
  return json(await getGitHubBranchHead(githubConfig(env), installationId, githubRepositoryRef(body), branch));
}

async function githubRulesExport(env: BrokerBindings, tenant: BrokerTenant, body: Record<string, unknown>) {
  const installationId = await tenantInstallation(env, tenant.id, body.installationId);
  const target = `${String(body.repository)}:${String(body.path)}@${String(body.branch)}`.slice(0, 600);
  try {
    const repository = githubRepositoryRef(body);
    const file = {
      branch: requiredText(body.branch, "branch", 200),
      path: requiredText(body.path, "path", 300),
      content: requiredText(body.content, "content", REGISTRY_MAX_BYTES),
      message: requiredText(body.message, "message", 200),
      expectedBlobSha: body.expectedBlobSha === null ? null : requiredCommitSha(body.expectedBlobSha, "expectedBlobSha")
    };
    if (new TextEncoder().encode(file.content).byteLength > REGISTRY_MAX_BYTES) throw badRequest("content exceeds 256 KiB.");
    let manifest: unknown;
    try { manifest = JSON.parse(file.content); } catch { manifest = null; }
    if (!designRuleManifestSchema.safeParse(manifest).success) throw badRequest("content must be a design rule manifest.");
    const written = await writeGitHubRepositoryFile(githubConfig(env), installationId, repository, file);
    await auditBestEffort(env, tenant.id, "EXPORT_DESIGN_RULES", target, 200);
    return json(written);
  } catch (error) {
    await auditBestEffort(env, tenant.id, "EXPORT_DESIGN_RULES", target, Number((error as { status?: unknown }).status) || 500);
    throw error;
  }
}

function githubRepositoryRef(body: Record<string, unknown>): GitHubRepositoryRef {
  const id = Number(body.repositoryId);
  const fullName = typeof body.repository === "string" ? body.repository.trim() : "";
  if (!Number.isSafeInteger(id) || id < 1 || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(fullName)) {
    throw badRequest("A valid repositoryId and owner/name repository are required.");
  }
  return { id, fullName };
}

function requiredPositiveInteger(value: unknown, name: string) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw badRequest(`${name} must be a positive integer.`);
  return parsed;
}

function isFindingStatus(value: unknown): value is FindingStatus {
  return value === "needs_review" || value === "open" || value === "in_progress" ||
    value === "fixed" || value === "dismissed" || value === "duplicate";
}

function requiredText(value: unknown, name: string, maxLength: number) {
  if (typeof value !== "string" || !value || value.length > maxLength) {
    throw badRequest(`${name} must be a string of 1 to ${maxLength} characters.`);
  }
  return value;
}

function requiredCommitSha(value: unknown, name = "headSha") {
  if (typeof value !== "string" || !/^[0-9a-f]{7,64}$/.test(value)) throw badRequest(`${name} must be a commit SHA.`);
  return value;
}

function requiredCheckRunStatus(value: unknown): GitHubCheckRunStatus {
  if (value !== "queued" && value !== "in_progress" && value !== "completed") {
    throw badRequest("status must be queued, in_progress, or completed.");
  }
  return value;
}

function optionalCheckRunConclusion(value: unknown): GitHubCheckRunConclusion | undefined {
  if (value === undefined || value === null) return undefined;
  if (!CHECK_RUN_CONCLUSIONS.includes(value as GitHubCheckRunConclusion)) {
    throw badRequest(`conclusion must be one of ${CHECK_RUN_CONCLUSIONS.join(", ")}.`);
  }
  return value as GitHubCheckRunConclusion;
}

function requiredCheckRunOutput(value: unknown): GitHubCheckRunOutput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw badRequest("output must be an object.");
  const output = value as Record<string, unknown>;
  return {
    title: requiredText(output.title, "output.title", CHECK_RUN_TITLE_LIMIT),
    summary: requiredText(output.summary, "output.summary", CHECK_RUN_TEXT_LIMIT),
    ...(output.text === undefined ? {} : { text: requiredText(output.text, "output.text", CHECK_RUN_TEXT_LIMIT) })
  };
}

function requiredHttpUrl(value: unknown, name: string) {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    throw badRequest(`${name} must be an absolute URL.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw badRequest(`${name} must be an HTTP URL.`);
  return url.toString();
}

async function createTransaction(
  env: BrokerBindings,
  tenant: BrokerTenant,
  provider: "slack" | "github" | "linear",
  tenantState: string,
  actor: string,
  githubFlow?: "personal"
) {
  const id = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  await run(
    env.CONTROL_DB,
    "INSERT INTO oauth_transactions (id, tenant_id, actor, provider, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    [id, tenant.id, actor, provider, now + TRANSACTION_TTL_SECONDS, new Date().toISOString()]
  );
  const { privateKey } = await brokerKeys(env);
  return new SignJWT({ actor, provider, githubFlow, publicOrigin: tenant.public_origin, tenantId: tenant.id, tenantState })
    .setProtectedHeader({ alg: "ES256", typ: "JWT" })
    .setIssuer(env.BUGSPRAY_BROKER_PUBLIC_URL)
    .setAudience(provider)
    .setJti(id)
    .setIssuedAt(now)
    .setExpirationTime(now + TRANSACTION_TTL_SECONDS)
    .sign(privateKey);
}

async function claimTransaction(env: BrokerBindings, state: string, provider: "slack" | "github" | "linear") {
  const { publicKey } = await brokerKeys(env);
  const { payload } = await jwtVerify(state, publicKey, {
    algorithms: ["ES256"],
    audience: provider,
    issuer: env.BUGSPRAY_BROKER_PUBLIC_URL
  }).catch(() => { throw badRequest("Invalid or expired OAuth state."); });
  const id = payload.jti || "";
  const tenantId = typeof payload.tenantId === "string" ? payload.tenantId : "";
  const tenantState = typeof payload.tenantState === "string" ? payload.tenantState : "";
  const publicOrigin = typeof payload.publicOrigin === "string" ? payload.publicOrigin : "";
  const actor = typeof payload.actor === "string" ? payload.actor : "";
  if (!id || !tenantId || !tenantState || !publicOrigin || !actor) throw badRequest("The OAuth transaction state is invalid.");
  const claimed = await run(
    env.CONTROL_DB,
    `UPDATE oauth_transactions SET claimed_at = ?
     WHERE id = ? AND tenant_id = ? AND actor = ? AND provider = ? AND claimed_at IS NULL AND expires_at >= ?`,
    [Math.floor(Date.now() / 1000), id, tenantId, actor, provider, Math.floor(Date.now() / 1000)]
  );
  if (!Number(claimed.meta.changes || 0)) throw badRequest("The OAuth transaction expired or was already used.");
  const tenant = await first(env.CONTROL_DB, "SELECT public_origin, active FROM broker_tenants WHERE id = ?", [tenantId]);
  if (!tenant || Number(tenant.active) !== 1 || tenant.public_origin !== publicOrigin) {
    throw badRequest("The OAuth transaction tenant is no longer active.");
  }
  return { actor, id, provider, publicOrigin, tenantId, tenantState, githubFlow: payload.githubFlow };
}

async function deliverResult(
  env: BrokerBindings,
  transaction: { actor: string; publicOrigin: string; tenantId: string; tenantState: string },
  result: Record<string, unknown>
) {
  const now = Math.floor(Date.now() / 1000);
  const { privateKey } = await brokerKeys(env);
  const signed = await new SignJWT({
    ...result,
    actor: transaction.actor,
    tenantId: transaction.tenantId,
    tenantState: transaction.tenantState
  })
    .setProtectedHeader({ alg: "ES256", typ: "JWT" })
    .setIssuer(env.BUGSPRAY_BROKER_PUBLIC_URL)
    .setAudience(transaction.publicOrigin)
    .setJti(crypto.randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + 120)
    .sign(privateKey);
  const kind = String(result.kind || "");
  if (!(["slack", "github", "linear"] as string[]).includes(kind)) throw new Error("Broker result kind is invalid.");
  const response = await fetch(`${transaction.publicOrigin}/api/integrations/broker/${kind}/callback`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET ? {
        "CF-Access-Client-Id": env.CF_ACCESS_CLIENT_ID,
        "CF-Access-Client-Secret": env.CF_ACCESS_CLIENT_SECRET
      } : {})
    },
    body: JSON.stringify({ result: signed }),
    signal: AbortSignal.timeout(15_000)
  });
  if (!response.ok) throw Object.assign(new Error(`Tenant callback returned HTTP ${response.status}.`), { status: 502 });
}

async function authenticateTenant(request: Request, env: BrokerBindings): Promise<BrokerTenant> {
  const tenantId = request.headers.get("x-bugspray-tenant") || "";
  const authorization = request.headers.get("authorization") || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(tenantId) || token.length < 32 || token.length > 512) {
    throw Object.assign(new Error("Valid tenant broker credentials are required."), { status: 401 });
  }
  const row = await first(env.CONTROL_DB, "SELECT * FROM broker_tenants WHERE id = ? AND active = 1", [tenantId]);
  if (!row || await hashToken(token) !== row.token_hash) {
    throw Object.assign(new Error("Valid tenant broker credentials are required."), { status: 401 });
  }
  return { id: tenantId, public_origin: validatedOrigin(String(row.public_origin)) };
}

async function tenantInstallation(env: BrokerBindings, tenantId: string, value: unknown) {
  const installationId = Number(value);
  if (!Number.isSafeInteger(installationId) || installationId < 1) throw badRequest("installationId must be a positive integer.");
  const row = await first(
    env.CONTROL_DB,
    "SELECT 1 AS found FROM broker_github_installations WHERE installation_id = ? AND tenant_id = ?",
    [installationId, tenantId]
  );
  if (!row) throw Object.assign(new Error("The GitHub installation does not belong to this tenant."), { status: 403 });
  return installationId;
}

async function claimSlackWorkspace(
  env: BrokerBindings,
  tenantId: string,
  teamId: string,
  teamName: string
) {
  const timestamp = new Date().toISOString();
  await run(
    env.CONTROL_DB,
    `INSERT INTO broker_slack_workspaces (team_id, tenant_id, team_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(team_id) DO UPDATE SET team_name = excluded.team_name, updated_at = excluded.updated_at
     WHERE broker_slack_workspaces.tenant_id = excluded.tenant_id`,
    [teamId, tenantId, teamName, timestamp, timestamp]
  );
  const owner = await first(env.CONTROL_DB, "SELECT tenant_id FROM broker_slack_workspaces WHERE team_id = ?", [teamId]);
  if (owner?.tenant_id !== tenantId) {
    throw Object.assign(new Error("That Slack workspace belongs to another bugspray tenant."), { status: 409 });
  }
}

async function claimLinearWorkspace(
  env: BrokerBindings,
  tenantId: string,
  workspaceId: string,
  workspaceName: string
) {
  const timestamp = new Date().toISOString();
  await run(
    env.CONTROL_DB,
    `INSERT INTO broker_linear_workspaces (workspace_id, tenant_id, workspace_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id) DO UPDATE SET workspace_name = excluded.workspace_name, updated_at = excluded.updated_at
     WHERE broker_linear_workspaces.tenant_id = excluded.tenant_id`,
    [workspaceId, tenantId, workspaceName, timestamp, timestamp]
  );
  const owner = await first(env.CONTROL_DB, "SELECT tenant_id FROM broker_linear_workspaces WHERE workspace_id = ?", [workspaceId]);
  if (owner?.tenant_id !== tenantId) {
    throw Object.assign(new Error("That Linear workspace belongs to another bugspray tenant."), { status: 409 });
  }
}

async function tenantLinearWorkspace(env: BrokerBindings, tenantId: string, value: unknown) {
  const workspaceId = typeof value === "string" ? value.trim() : "";
  if (!workspaceId) throw badRequest("workspaceId must be a non-empty string.");
  const row = await first(
    env.CONTROL_DB,
    "SELECT 1 AS found FROM broker_linear_workspaces WHERE workspace_id = ? AND tenant_id = ?",
    [workspaceId, tenantId]
  );
  if (!row) throw Object.assign(new Error("The Linear workspace does not belong to this tenant."), { status: 403 });
  return workspaceId;
}

async function brokerKeys(env: BrokerBindings) {
  if (!signingKeys) signingKeys = importBrokerSigningKeys(env);
  return signingKeys;
}

async function validateBindings(env: BrokerBindings) {
  const url = new URL(env.BUGSPRAY_BROKER_PUBLIC_URL);
  if (url.protocol !== "https:" || url.origin !== env.BUGSPRAY_BROKER_PUBLIC_URL || url.port) {
    throw new Error("BUGSPRAY_BROKER_PUBLIC_URL must be an HTTPS origin.");
  }
  const mcpUrl = new URL(env.BUGSPRAY_MCP_PUBLIC_URL);
  if (mcpUrl.protocol !== "https:" || mcpUrl.origin !== env.BUGSPRAY_MCP_PUBLIC_URL || mcpUrl.port ||
    mcpUrl.origin === url.origin) {
    throw new Error("BUGSPRAY_MCP_PUBLIC_URL must be a distinct HTTPS origin.");
  }
  const portalUrl = new URL(env.BUGSPRAY_PORTAL_PUBLIC_URL);
  if (portalUrl.protocol !== "https:" || portalUrl.origin !== env.BUGSPRAY_PORTAL_PUBLIC_URL || portalUrl.port ||
    [url.origin, mcpUrl.origin].includes(portalUrl.origin)) {
    throw new Error("BUGSPRAY_PORTAL_PUBLIC_URL must be a distinct HTTPS origin.");
  }
  if (Boolean(env.CF_ACCESS_CLIENT_ID) !== Boolean(env.CF_ACCESS_CLIENT_SECRET)) {
    throw new Error("CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET must be configured together.");
  }
  slackConfig(env);
  githubConfig(env);
  linearConfig(env);
  await brokerKeys(env);
}

const tenantSlackAppSchema = z.object({
  clientId: z.string().trim().min(1),
  clientSecret: z.string().trim().min(1),
  signingSecret: z.string().trim().min(1)
}).strict();

/** Selects a tenant-owned app when configured; a malformed secret never falls back to the shared app. */
function slackConfig(env: BrokerBindings, tenantId?: string) {
  const key = tenantId ? `BUGSPRAY_SLACK_APP_${tenantId.toUpperCase().replaceAll("-", "_")}` as const : undefined;
  const value = key ? env[key] : undefined;
  if (value !== undefined) {
    let app: z.infer<typeof tenantSlackAppSchema>;
    try {
      app = tenantSlackAppSchema.parse(JSON.parse(value));
    } catch {
      // Never expose provider credentials through JSON/Zod parse errors.
      throw new Error("tenant_slack_app_config_invalid");
    }
    return { ...readSlackAppConfig({ ...app, apiUrl: env.SLACK_API_URL })!, signingSecret: app.signingSecret };
  }
  const config = readSlackAppConfig({
    clientId: env.BUGSPRAY_SLACK_CLIENT_ID,
    clientSecret: env.BUGSPRAY_SLACK_CLIENT_SECRET,
    apiUrl: env.SLACK_API_URL
  });
  if (!config) throw new Error("The broker Slack app is not configured.");
  return { ...config, signingSecret: env.BUGSPRAY_SLACK_SIGNING_SECRET };
}

function githubConfig(env: BrokerBindings) {
  const config = readGitHubAppConfig({
    appId: env.BUGSPRAY_GITHUB_APP_ID,
    slug: env.BUGSPRAY_GITHUB_APP_SLUG,
    privateKey: env.BUGSPRAY_GITHUB_APP_PRIVATE_KEY,
    apiUrl: env.GITHUB_API_URL
  });
  if (!config) throw new Error("The broker GitHub App is not configured.");
  return config;
}

function linearConfig(env: BrokerBindings) {
  const config = linearOAuthConfigFromEnv(env);
  if (!config) throw new Error("The broker Linear OAuth app is not configured.");
  return config;
}

async function smallJson(request: Request, maxBytes = 64 * 1024) {
  if (Number(request.headers.get("content-length") || 0) > maxBytes) throw Object.assign(new Error("Request body is too large."), { status: 413 });
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > maxBytes) throw Object.assign(new Error("Request body is too large."), { status: 413 });
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    value = null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw badRequest("A JSON object is required.");
  return value as Record<string, unknown>;
}

function requiredState(value: unknown) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw badRequest("A valid tenant OAuth state is required.");
  return value;
}

function requiredActor(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.length > 320 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw badRequest("A valid initiating actor is required.");
  }
  return value.trim();
}

function requiredLinearToken(value: unknown) {
  if (typeof value !== "string" || value.length < 16 || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw badRequest("A valid Linear OAuth token is required.");
  }
  return value;
}

function requiredQuery(url: URL, name: string) {
  const value = url.searchParams.get(name);
  if (!value) throw badRequest(`Missing OAuth ${name}.`);
  return value;
}

async function auditBestEffort(env: BrokerBindings, tenantId: string, action: string, target: string, status: number) {
  try {
    await run(
      env.CONTROL_DB,
      "INSERT INTO broker_audit_events (id, tenant_id, action, target, status, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      [crypto.randomUUID(), tenantId, action, target.slice(0, 1000), status, new Date().toISOString()]
    );
  } catch (error) {
    console.error(`Could not record broker audit event ${action} for ${tenantId}:`, error);
  }
}

function validatedOrigin(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== value || url.username || url.password || url.port) {
    throw new Error("A broker tenant has an invalid public origin.");
  }
  return url.origin;
}

function badRequest(message: string) {
  return Object.assign(new Error(message), { status: 400 });
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/json",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff"
    }
  });
}
