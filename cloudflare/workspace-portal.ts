import { isSameOriginFormSubmission } from "../apps/shared/form-submission.js";
import { readBoundedRequestBody } from "../apps/shared/http-body.js";
import { responseWithHeaders } from "../apps/shared/http-response.js";
import { first } from "../apps/server/src/cloudflare-storage.js";
import { workspaceSelectionPage } from "./workspace-selection-page.js";

export type WorkspacePortalBindings = {
  CONTROL_DB: D1Database;
  BUGSPRAY_PORTAL_PUBLIC_URL: string;
};

type WorkspaceTenant = {
  id: string;
  public_origin: string;
};

const WORKSPACE_COOKIE = "__Secure-bugspray-last-workspace";
const WORKSPACE_COOKIE_TTL_SECONDS = 180 * 24 * 60 * 60;
const WORKSPACE_PATTERN = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;

export async function handleWorkspacePortalRequest(request: Request, env: WorkspacePortalBindings) {
  const url = new URL(request.url);
  const configuredPortalOrigin = validatedPortalOrigin(env.BUGSPRAY_PORTAL_PUBLIC_URL);
  const configuredPortalUrl = new URL(configuredPortalOrigin);
  const localDevelopment = isLocalOrigin(configuredPortalUrl) && isLocalOrigin(url);
  const portalOrigin = localDevelopment ? url.origin : configuredPortalOrigin;
  const portalUrl = new URL(portalOrigin);
  if (url.hostname === `www.${portalUrl.hostname}`) {
    url.protocol = portalUrl.protocol;
    url.hostname = portalUrl.hostname;
    url.port = portalUrl.port;
    return portalRedirect(url.href, 308);
  }
  if (url.origin !== portalOrigin) {
    return portalJson(421, { error: "The request host does not match the Bugspray workspace portal." });
  }

  if (["/", "/choose"].includes(url.pathname) && ["GET", "HEAD"].includes(request.method)) {
    if (url.pathname === "/" && !url.searchParams.has("choose")) {
      const rememberedId = rememberedWorkspace(request.headers.get("cookie"));
      if (rememberedId) {
        const rememberedTenant = await activeTenant(env.CONTROL_DB, rememberedId);
        if (rememberedTenant) return portalRedirect(`${rememberedTenant.public_origin}/`);
        return portalHtml(
          200,
          workspacePage("Your remembered workspace is no longer available. Enter another workspace."),
          expiredWorkspaceCookie(portalOrigin)
        );
      }
    }
    return portalHtml(200, workspacePage());
  }

  if (url.pathname === "/workspace" && request.method === "POST") {
    if (!isSameOriginFormSubmission(portalOrigin, (name) => request.headers.get(name))) {
      return portalJson(403, { error: "The workspace selection must come from the Bugspray portal." });
    }
    if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/x-www-form-urlencoded")) {
      return portalJson(415, { error: "The workspace form must be URL encoded." });
    }
    const body = await readBoundedRequestBody(request, 4 * 1024);
    if (!body) return portalJson(413, { error: "The workspace form is too large." });
    const workspace = new URLSearchParams(new TextDecoder().decode(body)).get("workspace")?.trim().toLowerCase() || "";
    if (!WORKSPACE_PATTERN.test(workspace)) {
      return portalHtml(400, workspacePage("Enter a valid Bugspray workspace name.", workspace));
    }
    const tenant = await activeTenant(env.CONTROL_DB, workspace);
    if (!tenant) {
      return portalHtml(
        404,
        workspacePage("We could not find that workspace. Check the name and try again.", workspace)
      );
    }
    return portalRedirect(`${tenant.public_origin}/`, 303, workspaceCookie(tenant.id, portalOrigin));
  }

  if (url.pathname === "/workspace" && request.method !== "POST") {
    return portalJson(405, { error: "The workspace route accepts only POST requests." }, { Allow: "POST" });
  }
  return portalJson(404, { error: "Workspace portal route not found." });
}

export function isWorkspacePortalRequest(request: Request, portalPublicUrl: string) {
  const requestUrl = new URL(request.url);
  const portalUrl = new URL(validatedPortalOrigin(portalPublicUrl));
  if (isLocalOrigin(portalUrl)) return isLocalOrigin(requestUrl);
  return [portalUrl.hostname, `www.${portalUrl.hostname}`].includes(requestUrl.hostname);
}

export function rememberWorkspaceForTenantResponse(
  response: Response,
  tenantId: string,
  portalPublicUrl: string
) {
  const contentType = response.headers.get("content-type")?.toLowerCase() || "";
  if (!response.ok || !contentType.includes("text/html") || !WORKSPACE_PATTERN.test(tenantId)) return response;
  const headers = new Headers(response.headers);
  headers.append("Set-Cookie", workspaceCookie(tenantId, validatedPortalOrigin(portalPublicUrl)));
  return responseWithHeaders(response, headers);
}

async function activeTenant(database: D1Database, id: string) {
  const row = await first<WorkspaceTenant>(
    database,
    "SELECT id, public_origin FROM broker_tenants WHERE id = ? AND active = 1",
    [id]
  );
  if (!row) return null;
  return { id: row.id, public_origin: validatedTenantOrigin(row.public_origin, id) };
}

function workspacePage(error?: string, value?: string) {
  return workspaceSelectionPage({
    action: "/workspace",
    description: "Enter the workspace name your administrator provided. We’ll send you to its secure sign-in.",
    error,
    title: "Open your Bugspray workspace",
    value
  });
}

function rememberedWorkspace(cookieHeader: string | null) {
  for (const entry of cookieHeader?.split(";") || []) {
    const [name, ...parts] = entry.trim().split("=");
    if (name !== WORKSPACE_COOKIE) continue;
    try {
      const value = decodeURIComponent(parts.join("=")).toLowerCase();
      return WORKSPACE_PATTERN.test(value) ? value : null;
    } catch {
      return null;
    }
  }
  return null;
}

function workspaceCookie(tenantId: string, portalOrigin: string) {
  const hostname = new URL(portalOrigin).hostname;
  return [
    `${WORKSPACE_COOKIE}=${encodeURIComponent(tenantId)}`,
    "Path=/",
    `Domain=${hostname}`,
    `Max-Age=${WORKSPACE_COOKIE_TTL_SECONDS}`,
    "Secure",
    "HttpOnly",
    "SameSite=Lax"
  ].join("; ");
}

function expiredWorkspaceCookie(portalOrigin: string) {
  const hostname = new URL(portalOrigin).hostname;
  return `${WORKSPACE_COOKIE}=; Path=/; Domain=${hostname}; Max-Age=0; Secure; HttpOnly; SameSite=Lax`;
}

function validatedPortalOrigin(value: string) {
  const url = new URL(value);
  const localDevelopment = isLocalOrigin(url);
  if ((!localDevelopment && url.protocol !== "https:") || url.origin !== value || url.username || url.password ||
    url.pathname !== "/" || url.search || url.hash) {
    throw new Error("BUGSPRAY_PORTAL_PUBLIC_URL must be an HTTPS origin, or a localhost origin for development.");
  }
  return url.origin;
}

function isLocalOrigin(url: URL) {
  return url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
}

function validatedTenantOrigin(value: string, id: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== value || url.hostname !== `${id}.bugspray.io` || url.port) {
    throw new Error("A Bugspray workspace has an invalid public origin.");
  }
  return url.origin;
}

function portalHtml(status: number, body: string, setCookie?: string) {
  return portalResponse(new Response(body, {
    status,
    headers: responseHeaders({ "Content-Type": "text/html; charset=utf-8" }, setCookie)
  }));
}

function portalJson(status: number, body: unknown, headers: Record<string, string> = {}) {
  return portalResponse(new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers }
  }));
}

function portalRedirect(location: string, status = 302, setCookie?: string) {
  return portalResponse(new Response(null, {
    status,
    headers: responseHeaders({ Location: location }, setCookie)
  }));
}

function responseHeaders(values: Record<string, string>, setCookie?: string) {
  return { ...values, ...(setCookie ? { "Set-Cookie": setCookie } : {}) };
}

function portalResponse(response: Response) {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.set(
    "Content-Security-Policy",
    "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; style-src 'unsafe-inline'"
  );
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  headers.set("X-Bugspray-Surface", "workspace-portal");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  return responseWithHeaders(response, headers);
}
