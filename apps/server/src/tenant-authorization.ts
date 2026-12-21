import { isCatalogVideoMutation } from "../../shared/catalog-videos.js";
import { isCatalogBatchRead } from "../../shared/catalog-retrieval.js";
import type { TenantRole } from "../../shared/types.js";

const rank: Record<TenantRole, number> = {
  read_only: 0,
  reviewer: 1,
  admin: 2,
  owner: 3
};

export const minimumPrWriterRole: TenantRole = "reviewer";

export function tenantRoleAtLeast(role: TenantRole, required: TenantRole) {
  return rank[role] >= rank[required];
}

export function tenantRoleAllowsRequest(role: TenantRole, method: string, pathname: string) {
  return tenantRoleAtLeast(role, requiredRole(method.toUpperCase(), pathname));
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
    routePath === "/api/preflight/re-enable" ||
    routePath === "/api/audit-events" ||
    routePath === "/api/service-tokens" || routePath.startsWith("/api/service-tokens/")
  ) return "owner";
  // Personal GitHub authorization does not grant Bugspray administrator privileges.
  if (routePath.startsWith("/api/github-review/")) return "read_only";
  if (method === "POST" && /^\/api\/repro-runs\/[^/]+\/(?:merge-pull-request|review-pull-request|pull-request-state)$/.test(routePath)) return minimumPrWriterRole;
  if (routePath.startsWith("/api/integrations/")) return "admin";
  const designRules = designRuleRole(method, routePath);
  if (designRules) return designRules;
  const blueprints = blueprintRole(method, routePath);
  if (blueprints) return blueprints;
  if (["GET", "HEAD", "OPTIONS"].includes(method)) return "read_only";
  if (
    routePath === "/api/settings" ||
    routePath === "/api/slack-retests" ||
    routePath === "/api/suite-discovery" ||
    routePath.startsWith("/api/merge-risk-settings/") ||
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

/**
 * Blueprints: reading, picking one (a POST that only reads) and checking a screen against one are the agent path, open
 * to every member like rule traces; authoring (create, draft, publish, archive, restore, image upload), agent
 * suggestions, adding an example screenshot, editing wording, checklist points and alternative links, and sending a check back or re-checking it against another blueprint are reviewer work.
 */
function blueprintRole(method: string, routePath: string): TenantRole | null {
  if (!/^\/api\/(?:blueprints|blueprint-(?:assets|checks|selection|suggestions))(?:\/|$)/.test(routePath)) return null;
  if (["GET", "HEAD", "OPTIONS"].includes(method)) return "read_only";
  if (method === "POST" && (routePath === "/api/blueprint-selection" || routePath === "/api/blueprint-checks")) return "read_only";
  if (
    (method === "POST" && /^\/api\/(?:blueprints|blueprint-assets|blueprint-suggestions|blueprints\/[^/]+\/(?:publish|archive|restore|examples|edits))$/.test(routePath)) ||
    (method === "POST" && /^\/api\/blueprint-checks\/[^/]+\/(?:return|recheck)$/.test(routePath)) ||
    (["PUT", "DELETE"].includes(method) && /^\/api\/blueprints\/[^/]+\/draft$/.test(routePath))
  ) return "reviewer";
  return "owner";
}

/**
 * Design rules and rule traces: reading is open to every member (traces are only read over HTTP), editing rules (and restoring revisions) is reviewer work, and
 * changing rule sets or projects, importing and exporting is admin work. Action segments match by method, so a
 * GET of a project keyed `import-environment` or a set named `import` stays a read.
 */
function designRuleRole(method: string, routePath: string): TenantRole | null {
  if (!/^\/api\/(?:ui-review\/(?:projects|traces)|design-rule-sets)(?:\/|$)/.test(routePath)) return null;
  if (["GET", "HEAD", "OPTIONS"].includes(method)) return "read_only";
  if (/^\/api\/design-rule-sets\/[^/]+\/rules(?:\/[^/]+)?$/.test(routePath) && ["POST", "PATCH", "DELETE"].includes(method)) return "reviewer";
  if (method === "POST" && /^\/api\/design-rule-sets\/[^/]+\/revisions\/[^/]+\/restore$/.test(routePath)) return "reviewer";
  if (
    (method === "POST" && /^\/api\/(?:ui-review\/projects(?:\/import-environment)?|design-rule-sets(?:\/import|\/[^/]+\/export)?)$/.test(routePath)) ||
    (["PATCH", "DELETE"].includes(method) && /^\/api\/ui-review\/projects\/[^/]+$/.test(routePath)) ||
    (method === "PATCH" && /^\/api\/design-rule-sets\/[^/]+$/.test(routePath))
  ) return "admin";
  return "owner";
}
