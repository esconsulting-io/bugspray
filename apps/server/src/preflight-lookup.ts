import { PROVIDER_DEADLINE_MS, withProviderDeadline } from "./provider-deadline.js";
import { createRemoteJWKSet, errors, jwtVerify } from "jose";
import { registryRepository } from "../../shared/suite-registry.js";
import { PREFLIGHT_CONFIG_PATH, preflightConfigSchema, preflightLookupSchema, type PreflightLookupResult } from "../../shared/preflight.js";
import { createPreflightReceipts } from "./preflight-receipts.js";
import type { RuleRepositoryAccess } from "./design-rule-types.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import type { getGitHubPullRequestHead } from "./github-app.js";

const issuer = "https://token.actions.githubusercontent.com";
const keys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks`), {
  cacheMaxAge: 300_000, cooldownDuration: 30_000, timeoutDuration: PROVIDER_DEADLINE_MS
});

type Context = {
  audience?: string;
  workspaceId: string;
  store: SuiteRegistryStore;
  installation(id: number, signal: AbortSignal): Promise<{
    access: RuleRepositoryAccess;
    head(repo: { id: number; fullName: string }, number: number): ReturnType<typeof getGitHubPullRequestHead>;
  } | null>;
};

async function authenticate(header: string, audience: string) {
  const token = /^Bearer ([\w.-]+)$/i.exec(header)?.[1];
  if (!token || token.length > 16384) return null;
  const { payload } = await jwtVerify(token, keys, {
    algorithms: ["RS256"], issuer, audience, requiredClaims: ["exp", "nbf"]
  });
  const repository = registryRepository.safeParse(payload.repository);
  if (!repository.success || typeof payload.repository_id !== "string" || typeof payload.ref !== "string") return null;
  // head_ref is only a branch name. Resolve the PR identified by GitHub's
  // signed merge ref (including the PR entering the merge queue) below.
  const match = payload.event_name === "pull_request" ? /^refs\/pull\/(\d+)\/merge$/.exec(payload.ref)
    : payload.event_name === "merge_group" ? /^refs\/heads\/gh-readonly-queue\/.+\/pr-(\d+)-[a-f0-9]+$/.exec(payload.ref)
    : null;
  const number = Number(match?.[1]);
  if (!Number.isSafeInteger(number) || number < 1) return null;
  return { repository: repository.data, id: payload.repository_id, number };
}

async function lookup(context: Context, header: string, body: unknown, signal: AbortSignal) {
  const input = preflightLookupSchema.safeParse(body);
  if (!input.success) return { status: 400, body: { covered: false, error: input.error.issues[0].message } } as const;
  const job = await authenticate(header, context.audience?.trim() || "bugspray-preflight");
  if (!job) return refused;
  signal.throwIfAborted();
  const [settings] = await context.store.all("SELECT github_installation_id FROM settings WHERE id = 1", []);
  const id = Number(settings?.github_installation_id);
  if (!Number.isSafeInteger(id) || id < 1) return miss;
  const provider = await context.installation(id, signal);
  if (!provider) return miss;
  const { access } = provider;
  const repo = await access.lookupRepository(job.repository);
  if (String(repo.id) !== job.id || repo.fullName.toLowerCase() !== job.repository) return miss;
  signal.throwIfAborted();
  const head = await provider.head(repo, job.number);
  if (head.baseRepositoryId !== repo.id || head.headRepositoryId !== repo.id) return miss;
  signal.throwIfAborted();
  const { commit } = await access.resolveHead(repo);
  signal.throwIfAborted();
  const file = await access.read(repo, commit, PREFLIGHT_CONFIG_PATH);
  if (file.status !== "found") return miss;
  const config = preflightConfigSchema.parse(JSON.parse(file.text));
  const { checks, ...key } = input.data;
  if (!config.enabled || !checks.every(name => config.eligibleChecks.includes(name))) return miss;

  // Pin the same policy snapshot for eligibility and the store's age and pass checks.
  const receipts = createPreflightReceipts({
    workspaceId: context.workspaceId, store: context.store,
    access: async () => ({ config, async writer() { throw new Error("Read-only preflight lookup"); } })
  });
  signal.throwIfAborted();
  const receipt = await receipts.lookup(job.repository, key, checks);
  if (!receipt) return miss;
  signal.throwIfAborted();
  await context.store.batch([{ sql: `INSERT OR REPLACE INTO preflight_usage
    (workspace_id,repository,pr,head,check_name,receipt_id) SELECT ?,?,?,?,value,? FROM json_each(?)`,
    values: [context.workspaceId, job.repository, job.number, head.headSha, receipt.id, JSON.stringify(checks)] }]);
  return { status: 200, body: { covered: true, receiptId: receipt.id, githubLogin: receipt.githubLogin } as const };
}

const miss = { status: 200, body: { covered: false } } as const;
const refused = { ...miss, status: 401 };

export async function preflightLookup(context: Context, header: string, body: unknown):
  Promise<{ status: number; body: PreflightLookupResult & { error?: string } }> {
  try {
    return await withProviderDeadline(
      signal => lookup(context, header, body, signal),
      () => new DOMException("Preflight timeout", "TimeoutError")
    );
  } catch (error) {
    if (error instanceof errors.JWTInvalid || error instanceof errors.JWTClaimValidationFailed ||
        error instanceof errors.JWTExpired || error instanceof errors.JWSInvalid ||
        error instanceof errors.JWSSignatureVerificationFailed || error instanceof errors.JOSEAlgNotAllowed ||
        error instanceof errors.JWKSNoMatchingKey) return refused;
    console.warn("Preflight lookup unavailable", error instanceof Error ? error.name : "Unknown error");
    return miss;
  }
}
