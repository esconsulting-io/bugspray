import type { ServiceTokenScope } from "../../shared/types.js";
import { first, hashToken, run, type BugsprayBindings } from "./cloudflare-storage.js";

export const serviceTokenScopes = new Set<ServiceTokenScope>(["read", "submit", "auth_state", "mcp"]);

export async function authenticateManagedServiceToken(
  env: BugsprayBindings,
  token: string,
  method: string,
  pathname: string
) {
  const requiredScope = requiredServiceTokenScope(method.toUpperCase(), pathname);
  if (!requiredScope || token.length < 32 || token.length > 512) return null;
  const row = await first(env.DB, "SELECT * FROM service_tokens WHERE token_hash = ?", [await hashToken(token)]);
  if (!row || row.revoked_at || (row.expires_at && String(row.expires_at) <= new Date().toISOString())) return null;
  const scopes = parseScopes(row.scopes);
  if (!scopes.includes(requiredScope)) return null;
  const now = new Date();
  const lastUsed = row.last_used_at ? Date.parse(String(row.last_used_at)) : 0;
  if (!Number.isFinite(lastUsed) || now.getTime() - lastUsed > 60 * 60 * 1000) {
    await run(env.DB, "UPDATE service_tokens SET last_used_at = ? WHERE id = ?", [now.toISOString(), String(row.id)]);
  }
  return { id: String(row.id), name: String(row.name) };
}

export function requiredServiceTokenScope(method: string, pathname: string): ServiceTokenScope | null {
  if (method === "POST" && pathname === "/mcp") return "mcp";
  if (method === "POST" && ["/api/agent-feedback", "/api/findings", "/api/uploads"].includes(pathname)) return "submit";
  if (method === "POST" && /^\/api\/findings\/[^/]+\/(?:repro-validation|repro-script)$/.test(pathname)) return "submit";
  if (method === "DELETE" && /^\/api\/findings\/[^/]+\/validation-draft$/.test(pathname)) return "submit";
  if (method === "POST" && /^\/api\/findings\/[^/]+\/(?:repro|fix-verifications)$/.test(pathname)) return "submit";
  // The PR gate's blocking tier is started by CI, and it starts fix verifications, which is
  // exactly what a submit token already authorizes.
  if (method === "POST" && /^\/api\/pr-runs\/[^/]+\/replays$/.test(pathname)) return "submit";
  if (method === "POST" && /^\/api\/uploads\/[^/]+\/complete$/.test(pathname)) return "submit";
  if (method === "PUT" && /^\/api\/uploads\/[^/]+\/parts\/\d+$/.test(pathname)) return "submit";
  if (method === "PUT" && /^\/api\/auth-profiles\/[^/]+\/storage-state$/.test(pathname)) return "auth_state";
  if (method !== "GET" && method !== "HEAD") return null;
  // Resolving a run id from the commit CI just built is the first half of posting that run's
  // impact analysis, and must be reachable with the token that posts it. Deliberately `submit`
  // and not `read`: the read scope also opens every finding, artifact and repro run this tenant
  // holds, and a credential living in another repository's CI should carry the one gate run it
  // is about to advance and nothing else. Ordered before the collection rule below, which would
  // otherwise claim this path for `read`.
  if (pathname === "/api/pr-runs/lookup") return "submit";
  if (pathname === "/api/ingestion-stats") return "read";
  if (/^\/api\/agent-feedback\/[^/]+$/.test(pathname)) return "read";
  if (/^\/api\/(?:findings|auth-profiles|artifacts|repro-runs|pr-runs)(?:\/[^/]+)?$/.test(pathname)) return "read";
  return null;
}

function parseScopes(value: unknown): ServiceTokenScope[] {
  try {
    const parsed = JSON.parse(String(value));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((scope): scope is ServiceTokenScope => serviceTokenScopes.has(scope as ServiceTokenScope));
  } catch {
    return [];
  }
}
