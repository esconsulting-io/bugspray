import { readFileSync } from "node:fs";
import { CloudflareAccessApi, verifyMcpPublicAccessClaims, type McpPublicAccessClaims } from "./cloudflare-access.js";
import { tenantManifestPath } from "./operations-paths.js";
import { accessVerificationEnvironment } from "./tenant-secret-store.js";
import { runCommandLine } from "./command-line.js";

type VerificationApi = Pick<CloudflareAccessApi, "getApplication" | "getPolicy" | "getServiceToken" | "refreshServiceToken">;

export async function releaseVerificationEnvironment(id: string, makeApi: (account: string, token: string) => VerificationApi = (account, token) => new CloudflareAccessApi(account, token)): Promise<Record<string, string>> {
  const manifest = JSON.parse(readFileSync(tenantManifestPath(id), "utf8")) as {
    accountId?: unknown;
    publicUrl?: unknown;
    humanAccess?: {
      mode?: unknown;
      applicationId?: unknown;
      humanPolicyId?: unknown;
      serviceTokenId?: unknown;
      servicePolicyId?: unknown;
      audience?: unknown;
      releaseVerification?: { serviceTokenId?: unknown; servicePolicyId?: unknown };
      mcpPublicAccess?: McpPublicAccessClaims;
    };
  };
  if (manifest.humanAccess?.mode !== "cloudflare-access") return {};
  const managed = [
    manifest.humanAccess.applicationId,
    manifest.humanAccess.humanPolicyId,
    manifest.humanAccess.serviceTokenId,
    manifest.humanAccess.servicePolicyId
  ].some((value) => typeof value === "string" && value);
  const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (!apiToken || typeof manifest.accountId !== "string" || typeof manifest.publicUrl !== "string") {
    throw new Error(`CLOUDFLARE_API_TOKEN, tenant account id, and public URL are required to verify Access for ${id}.`);
  }
  const accessApi = makeApi(manifest.accountId, apiToken);
  await verifyMcpPublicAccessClaims(
    accessApi,
    id,
    new URL(manifest.publicUrl).hostname,
    manifest.humanAccess.mcpPublicAccess
  );
  const ci = manifest.humanAccess.releaseVerification;
  if (ci !== undefined) {
    if (typeof manifest.humanAccess.applicationId !== "string" || typeof ci.serviceTokenId !== "string" || !ci.serviceTokenId || typeof ci.servicePolicyId !== "string" || !ci.servicePolicyId) {
      throw new Error(`CI Access claims are incomplete for ${id}.`);
    }
    const application = await accessApi.getApplication(manifest.humanAccess.applicationId);
    if (!application || application.type !== "self_hosted" || application.domain !== new URL(manifest.publicUrl).hostname || application.audience !== manifest.humanAccess.audience) {
      throw new Error(`CI Access application does not match ${id}.`);
    }
    const policy = await accessApi.getPolicy(manifest.humanAccess.applicationId, ci.servicePolicyId);
    const expectedRule = [{ service_token: { token_id: ci.serviceTokenId } }];
    if (!policy || policy.name !== `Bugspray ${id} CI verification` || policy.decision !== "non_identity" || JSON.stringify(policy.include) !== JSON.stringify(expectedRule)) {
      throw new Error(`CI Access policy is not restricted to the selected machine identity for ${id}.`);
    }
    const environment = accessVerificationEnvironment(id, ci.serviceTokenId);
    const token = await accessApi.getServiceToken(ci.serviceTokenId);
    const expiresAt = token?.expiresAt ? Date.parse(token.expiresAt) : NaN;
    if (!token || token.name !== `Bugspray ${id} CI verification` || token.clientId !== environment.CF_ACCESS_CLIENT_ID || token.enabled === false || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      throw new Error(`CI Access credential is mismatched, disabled or expired for ${id}.`);
    }
    // A dedicated CI identity is checked, never refreshed or rotated here.
    return environment;
  }
  if (!managed) return accessVerificationEnvironment(id);
  if (typeof manifest.humanAccess.serviceTokenId !== "string" || !manifest.humanAccess.serviceTokenId) {
    throw new Error(`Managed Cloudflare Access metadata is incomplete for ${id}.`);
  }
  const environment = accessVerificationEnvironment(id, manifest.humanAccess.serviceTokenId);
  const refreshed = await accessApi.refreshServiceToken(manifest.humanAccess.serviceTokenId);
  if (refreshed.id !== manifest.humanAccess.serviceTokenId || refreshed.name !== `Bugspray ${id} runner`) {
    throw new Error(`Cloudflare refreshed an unexpected Access service token for ${id}.`);
  }
  return environment;
}

await runCommandLine(import.meta.url, async () => {
  const args = process.argv.slice(2);
  if (args.length !== 1) throw new Error("Select one tenant for read-only Access verification.");
  const id = args[0];
  const environment = await releaseVerificationEnvironment(id);
  const manifest = JSON.parse(readFileSync(tenantManifestPath(id), "utf8")) as { publicUrl: string };
  if (!environment.CF_ACCESS_CLIENT_ID || !environment.CF_ACCESS_CLIENT_SECRET) throw new Error("CI health verification requires a bound Access identity.");
  const response = await fetch(`${manifest.publicUrl}/api/health`, { headers: { "User-Agent": "Bugspray-CI/1.0", "Accept": "application/json", "CF-Access-Client-Id": environment.CF_ACCESS_CLIENT_ID, "CF-Access-Client-Secret": environment.CF_ACCESS_CLIENT_SECRET }, redirect: "manual", signal: AbortSignal.timeout(30_000) });
  const health = await response.json().catch(() => null) as { ok?: unknown; tenantId?: unknown; releaseSha?: unknown } | null;
  if (!response.ok || !health || health.ok !== true || health.tenantId !== id || response.headers.get("x-bugspray-tenant") !== id || typeof health.releaseSha !== "string") throw new Error(`CI health verification failed for ${id}.`);
  console.log(`Verified existing ${id} deployment ${health.releaseSha} through its CI identity; no release performed.`);
});
