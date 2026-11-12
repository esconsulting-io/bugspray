import { isCatalogVideoMutation } from "../../shared/catalog-videos.js";
import { isCatalogBatchRead } from "../../shared/catalog-retrieval.js";
import type { TenantRole } from "../../shared/types.js";

const rank: Record<TenantRole, number> = {
  read_only: 0,
  reviewer: 1,
  admin: 2,
  owner: 3
};

export function tenantRoleAllowsRequest(role: TenantRole, method: string, pathname: string) {
  const required = requiredRole(method.toUpperCase(), pathname);
  return rank[role] >= rank[required];
}

function requiredRole(method: string, pathname: string): TenantRole {
  const routePath = pathname.toLowerCase().replace(/\/+$/, "") || "/";
  if (isCatalogVideoMutation(method, routePath)) return "reviewer";
  if (/^\/api\/product-workflows\/[^/]+\/video-uploads(?:\/[^/]+(?:\/(?:complete|parts\/[^/]+))?)?$/.test(routePath)) return "reviewer";
  if (isCatalogBatchRead(method, routePath)) return "read_only";
  if (method === "POST" && /^\/api\/product-workflows\/[^/]+\/videos\/[^/]+\/download$/.test(routePath)) return "read_only";
  if (method === "POST" && /^\/api\/product-workflows\/[^/]+\/videos$/.test(routePath)) return "reviewer";
  if (method === "POST" && routePath === "/api/suite-plans") return "admin";
  if (method === "POST" && /^\/api\/suite-plans\/[^/]+\/(?:dispatch|collect)$/.test(routePath)) return "admin";
  if (routePath === "/api/admin/metrics") return "admin";
  if (
    ((routePath === "/api/members" || routePath.startsWith("/api/members/")) && !["GET", "HEAD"].includes(method)) ||
    routePath === "/api/audit-events" ||
    routePath === "/api/service-tokens" || routePath.startsWith("/api/service-tokens/")
  ) return "owner";
  if (routePath.startsWith("/api/integrations/")) return "admin";
  if (routePath.startsWith("/api/cursor-fixes/") && !["GET", "HEAD", "OPTIONS"].includes(method)) return "admin";
  if (["GET", "HEAD", "OPTIONS"].includes(method)) return "read_only";
  if (
    routePath === "/api/settings" ||
    routePath === "/api/suite-discovery" ||
    routePath.startsWith("/api/auth-profiles/") ||
    routePath === "/api/auth-profiles" ||
    routePath.startsWith("/api/repro-runs/") ||
    routePath.startsWith("/api/pr-runs/") ||
    /^\/api\/findings\/[^/]+\/(?:repro|fix-verifications)$/.test(routePath)
  ) return "admin";
  if (
    (method === "POST" && (/^\/api\/(?:products|product-areas|product-workflows)\/[^/]+\/(?:move|archive|restore)$/.test(routePath) || routePath === "/api/products" || /^\/api\/product-areas\/[^/]+\/workflows$/.test(routePath) || /^\/api\/products\/[^/]+\/areas$/.test(routePath))) ||
    (method === "PATCH" && /^\/api\/(?:products|product-areas|product-workflows)\/[^/]+$/.test(routePath)) ||
    (["POST", "DELETE"].includes(method) && routePath === "/api/surface-coverage") ||
    (method === "PATCH" && /^\/api\/agent-feedback\/[^/]+$/.test(routePath)) ||
    (method === "POST" && ["/api/agent-feedback", "/api/findings", "/api/uploads"].includes(routePath)) ||
    (method === "POST" && /^\/api\/findings\/[^/]+\/(?:comments|repro-validation|repro-script)$/.test(routePath)) ||
    (method === "DELETE" && /^\/api\/findings\/[^/]+\/validation-draft$/.test(routePath)) ||
    (method === "POST" && /^\/api\/uploads\/[^/]+\/complete$/.test(routePath)) ||
    (["PATCH", "DELETE"].includes(method) && /^\/api\/findings\/[^/]+$/.test(routePath)) ||
    (method === "POST" && /^\/api\/findings\/[^/]+\/(?:linear|github|slack)$/.test(routePath))
  ) return "reviewer";
  return "owner";
}
