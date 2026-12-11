import { z } from "zod";
import { testTenantRequestSchema, testTenantResultSchema, type TestTenantRequest } from "../../shared/test-tenant-controls.js";
import { boundedBytes, ResponseReadLimitError } from "./github-actions-artifact.js";

const MAX_ADAPTER_RESPONSE_BYTES = 64 * 1024;
const adapterUrl = z.url().refine(value => {
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash &&
    (url.protocol === "https:" || url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
}, "Use HTTPS, or loopback HTTP for a local adapter, without credentials, query or fragment.");
const adapterSchema = z.object({
  profileId: z.string().min(1).max(200),
  applicationOrigin: adapterUrl.refine(value => new URL(value).origin === value, "Use an exact origin without a path."),
  endpoint: adapterUrl,
  token: z.string().min(16).max(4096),
  isolation: z.literal("disposable"),
  outboundEffects: z.literal("contained")
}).strict();

export type TestTenantScope = {
  sessionId: string;
  profileId: string;
  applicationOrigin: string;
  expiresAt: string;
};

/** Resolve only deployment-owned configuration; callers cannot choose an endpoint or target tenant. */
export function configuredTestTenantAdapter(configuration: string | undefined, scope: TestTenantScope) {
  if (!configuration) return undefined;
  let entries: z.infer<typeof adapterSchema>[];
  try {
    entries = z.array(adapterSchema).max(50).parse(JSON.parse(configuration));
  } catch {
    // Configuration contains the adapter's service credential; never include it in tool errors.
    throw new Error("Invalid BUGSPRAY_TEST_TENANT_ADAPTERS configuration.");
  }
  const matches = entries.filter(entry => entry.profileId === scope.profileId && entry.applicationOrigin === scope.applicationOrigin);
  if (matches.length > 1) throw new Error("Multiple test-tenant adapters match this profile and application origin.");
  return matches[0];
}

async function readAdapterResponse(response: Response) {
  if (!response.ok) throw new Error(`Test-tenant adapter returned HTTP ${response.status}; operation outcome is unverified. Retry mutations only with the same requestId.`);
  let bytes: Uint8Array;
  try {
    bytes = await boundedBytes(response, MAX_ADAPTER_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof ResponseReadLimitError) throw new Error("Test-tenant adapter response exceeds 64 KiB.");
    throw new Error("Test-tenant adapter response could not be read; operation outcome is unverified.");
  }
  try {
    return testTenantResultSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    throw new Error("Test-tenant adapter returned an invalid response. Check the adapter protocol; operation outcome is unverified.");
  }
}

/**
 * Invoke an app-owned fixture service for the session's disposable workspace. The app owns
 * persistence, request deduplication, isolation, contained side effects, and expiry cleanup.
 * No application credentials or arbitrary commands cross the agent-facing boundary.
 */
export async function controlTestTenant({ configuration, scope, input, fetcher = fetch }: {
  configuration: string | undefined;
  scope: TestTenantScope;
  input: TestTenantRequest;
  fetcher?: typeof fetch;
}) {
  const request = testTenantRequestSchema.parse(input);
  const adapter = configuredTestTenantAdapter(configuration, scope);
  if (!adapter) throw new Error("No disposable test-tenant adapter is configured for this profile and application origin.");
  let response: Response;
  try {
    response = await fetcher(adapter.endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adapter.token}` },
      body: JSON.stringify({ protocolVersion: 1, ...scope, ...request })
    });
  } catch {
    throw new Error("Test-tenant adapter could not be reached; operation outcome is unverified. Retry mutations only with the same requestId.");
  }
  const result = await readAdapterResponse(response);
  if (result.sessionId !== scope.sessionId || result.applicationOrigin !== scope.applicationOrigin) {
    throw new Error("Test-tenant adapter returned a different session or application origin.");
  }
  if (result.workspace) {
    const start = new URL(result.workspace.startUrl);
    if (start.origin !== scope.applicationOrigin || !["http:", "https:"].includes(start.protocol) || start.username || start.password) {
      throw new Error("Test workspace startUrl must stay on this discovery's application origin.");
    }
    if (!result.scenarios.some(scenario => scenario.id === result.workspace!.scenarioId)) {
      throw new Error("Test workspace references an unavailable scenario.");
    }
  }
  if (["setup", "reset"].includes(request.operation) && !result.workspace) throw new Error("Test-tenant adapter did not return a ready workspace.");
  if (request.operation === "setup" && result.workspace?.scenarioId !== request.scenarioId) throw new Error("Test-tenant adapter set up a different scenario.");
  if (request.operation === "release" && result.workspace) throw new Error("Test-tenant adapter did not confirm workspace cleanup.");
  return result;
}
