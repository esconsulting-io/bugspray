import { isCatalogVideoMutation } from "../../shared/catalog-videos.js";
import { isCatalogBatchRead } from "../../shared/catalog-retrieval.js";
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
  const catalogReadViaMcp = requiredScope === "read" && /^\/api\/(?:products(?:\/[^/]+(?:\/areas)?)?|product-areas\/[^/]+(?:\/workflows)?|product-workflows(?:\/[^/]+(?:\/(?:move|archive|restore|definitions(?:\/[^/]+)?))?)?)$/.test(pathname) && scopes.includes("mcp");
  const videoReadViaMcp = requiredScope === "read" && /^\/api\/product-workflows\/[^/]+\/videos(?:\/[^/]+\/download)?$/.test(pathname) && scopes.includes("mcp");
  if (!scopes.includes(requiredScope) && !catalogReadViaMcp && !videoReadViaMcp) return null;
  const now = new Date();
  const lastUsed = row.last_used_at ? Date.parse(String(row.last_used_at)) : 0;
  if (!Number.isFinite(lastUsed) || now.getTime() - lastUsed > 60 * 60 * 1000) {
    await run(env.DB, "UPDATE service_tokens SET last_used_at = ? WHERE id = ?", [now.toISOString(), String(row.id)]);
  }
  return { id: String(row.id), name: String(row.name), scopes };
}

export function requiredServiceTokenScope(method: string, pathname: string): ServiceTokenScope | null {
  if (/^\/api\/suite-plans(?:\/[a-f0-9]{64}(?:\/current)?)?$/.test(pathname) && ["GET", "HEAD"].includes(method)) return "read";
  if (method === "POST" && pathname === "/api/suite-plans") return "mcp";
  if (isCatalogVideoMutation(method, pathname)) return "mcp";
  if (/^\/api\/product-workflows\/[^/]+\/video-uploads(?:\/[^/]+(?:\/(?:complete|parts\/[^/]+))?)?$/.test(pathname)) return ["GET","HEAD","POST","PUT"].includes(method) ? "mcp" : null;
  if (isCatalogBatchRead(method, pathname)) return "read";
  if (/^\/api\/product-workflows\/[^/]+\/videos(?:\/[^/]+\/download)?$/.test(pathname)) {
    if (["GET", "HEAD"].includes(method) || (method === "POST" && pathname.endsWith("/download"))) return "read";
    return method === "POST" && pathname.endsWith("/videos") ? "mcp" : null;
  }
  if (/^\/api\/(?:products(?:\/[^/]+(?:\/areas)?)?|product-areas\/[^/]+(?:\/workflows)?|product-workflows(?:\/[^/]+(?:\/(?:move|archive|restore|definitions(?:\/[^/]+)?))?)?)$/.test(pathname)) {
    if (["GET", "HEAD"].includes(method)) return "read";
    if ((method === "POST" && (/^\/api\/product-workflows\/[^/]+\/(?:move|archive|restore)$/.test(pathname) || pathname === "/api/products" || /^\/api\/product-areas\/[^/]+\/workflows$/.test(pathname) || /^\/api\/products\/[^/]+\/areas$/.test(pathname))) || (method === "PATCH" && /^\/api\/(?:products|product-areas|product-workflows)\/[^/]+$/.test(pathname))) return "mcp";
    return null;
  }
  if (method === "POST" && pathname === "/mcp") return "mcp";
  if (method === "POST" && pathname === "/api/slack-retests") return "mcp";
  if (method === "POST" && ["/api/agent-feedback", "/api/findings", "/api/uploads"].includes(pathname)) return "submit";
  if (method === "POST" && /^\/api\/findings\/[^/]+\/(?:comments|repro-validation|repro-script)$/.test(pathname)) return "submit";
  if (method === "DELETE" && /^\/api\/findings\/[^/]+\/validation-draft$/.test(pathname)) return "submit";
  if (method === "POST" && /^\/api\/findings\/[^/]+\/(?:repro|fix-verifications)$/.test(pathname)) return "submit";
  // The PR gate's blocking tier is started by CI, and it starts fix verifications, which is
  // exactly what a submit token already authorizes.
  if (method === "POST" && /^\/api\/pr-runs\/[^/]+\/replays$/.test(pathname)) return "submit";
  if (method === "POST" && /^\/api\/uploads\/[^/]+\/complete$/.test(pathname)) return "submit";
  if (method === "PUT" && /^\/api\/uploads\/[^/]+\/parts\/\d+$/.test(pathname)) return "submit";
  if (method === "PUT" && /^\/api\/auth-profiles\/[^/]+\/storage-state$/.test(pathname)) return "auth_state";
  if (method !== "GET" && method !== "HEAD") return null;
  if (pathname === "/api/ingestion-stats" || pathname === "/api/operational-health") return "read";
  if (/^\/api\/agent-feedback\/[^/]+$/.test(pathname)) return "read";
  if (/^\/api\/pr-runs\/[^/]+\/suite-validation$/.test(pathname)) return "read";
  if (/^\/api\/automatic-checks\/[^/]+\/[^/]+$/.test(pathname)) return "read";
  if (/^\/api\/(?:findings|auth-profiles|artifacts|repro-runs|pr-runs|suite-inventories|suite-planning)(?:\/[^/]+)?$/.test(pathname)) return "read";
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
