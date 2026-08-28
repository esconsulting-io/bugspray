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
  if (
    ((pathname === "/api/members" || pathname.startsWith("/api/members/")) && !["GET", "HEAD"].includes(method)) ||
    pathname === "/api/audit-events" ||
    pathname === "/api/service-tokens" || pathname.startsWith("/api/service-tokens/")
  ) return "owner";
  if (pathname.startsWith("/api/integrations/")) return "admin";
  if (["GET", "HEAD", "OPTIONS"].includes(method)) return "read_only";
  if (
    pathname === "/api/settings" ||
    pathname.startsWith("/api/auth-profiles/") ||
    pathname === "/api/auth-profiles" ||
    pathname.startsWith("/api/repro-runs/") ||
    pathname.startsWith("/api/pr-runs/") ||
    /^\/api\/findings\/[^/]+\/(?:repro|fix-verifications)$/.test(pathname)
  ) return "admin";
  if (
    (method === "PATCH" && /^\/api\/agent-feedback\/[^/]+$/.test(pathname)) ||
    (method === "POST" && ["/api/agent-feedback", "/api/findings", "/api/uploads"].includes(pathname)) ||
    (method === "POST" && /^\/api\/findings\/[^/]+\/(?:comments|repro-validation|repro-script)$/.test(pathname)) ||
    (method === "DELETE" && /^\/api\/findings\/[^/]+\/validation-draft$/.test(pathname)) ||
    (method === "POST" && /^\/api\/uploads\/[^/]+\/complete$/.test(pathname)) ||
    (["PATCH", "DELETE"].includes(method) && /^\/api\/findings\/[^/]+$/.test(pathname)) ||
    (method === "POST" && /^\/api\/findings\/[^/]+\/(?:linear|github)$/.test(pathname))
  ) return "reviewer";
  return "owner";
}
