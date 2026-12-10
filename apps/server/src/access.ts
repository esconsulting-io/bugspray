import { isCatalogVideoMutation } from "../../shared/catalog-videos.js";
import { isCatalogBatchRead } from "../../shared/catalog-retrieval.js";
import crypto from "node:crypto";
import type express from "express";
import { isSameOriginFormSubmission } from "../../shared/form-submission.js";
import type { AccessRecovery } from "../../shared/access.js";
import { TenantMembershipRequiredError, type AccessIdentity, type AccessJwtVerifier } from "./cloudflare-access.js";

const COOKIE_NAME = "bugspray_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_FAILURES = 5;
const MAX_TRACKED_CLIENTS = 1_000;
const ARTIFACT_DOWNLOAD_TTL_MS = 5 * 60 * 1000;
const ARTIFACT_DOWNLOAD_PATH_PREFIXES = ["/api/artifacts", "/mcp/artifacts"] as const;
type ArtifactDownloadPathPrefix = typeof ARTIFACT_DOWNLOAD_PATH_PREFIXES[number];

type AccessOptions = {
  enabled: boolean;
  adminPassword: string;
  apiToken: string;
  publicOrigin: string;
  secureCookie: boolean;
  accessJwtVerifier?: AccessJwtVerifier;
  workspaceName?: string;
  workspaceDomain?: string;
  authorizeIdentity?: (identity: AccessIdentity, req: express.Request) => boolean | Promise<boolean>;
  serviceTokenVerifier?: ServiceTokenVerifier;
  loginFailureStore?: LoginFailureStore;
};

export type ServiceTokenIdentity = { id: string; name: string };
export type ServiceTokenVerifier = (
  token: string,
  method: string,
  pathname: string
) => Promise<ServiceTokenIdentity | null>;

export type LoginFailureStore = {
  recentFailures: (clientKey: string, since: number) => number[] | Promise<number[]>;
  recordFailure: (clientKey: string, at: number) => void | Promise<void>;
  clearFailures: (clientKey: string) => void | Promise<void>;
};

export async function requestHasReadAccess(
  request: Request,
  adminPassword: string,
  apiToken: string,
  accessJwtVerifier?: AccessJwtVerifier,
  serviceTokenVerifier?: ServiceTokenVerifier
) {
  const token = bearerToken(request.headers.get("authorization") || "");
  return (
    (["GET", "HEAD"].includes(request.method) && hasArtifactDownloadAccess(request.url, apiToken)) ||
    hasApiTokenValue(request.headers.get("authorization") || "", apiToken) ||
    Boolean(token && await serviceTokenVerifier?.(token, request.method, new URL(request.url).pathname)) ||
    (!accessJwtVerifier && hasSessionValue(request.headers.get("cookie") || "", adminPassword, apiToken)) ||
    Boolean((await accessSession(request.headers.get("cf-access-jwt-assertion"), accessJwtVerifier)).identity)
  );
}

export function createAccessControl(options: AccessOptions) {
  const loginFailures = new Map<string, number[]>();
  const localFailureStore: LoginFailureStore = {
    recentFailures(clientKey, since) {
      const recent = (loginFailures.get(clientKey) || []).filter((time) => time >= since);
      if (recent.length) loginFailures.set(clientKey, recent);
      else loginFailures.delete(clientKey);
      return recent;
    },
    recordFailure(clientKey, at) {
      loginFailures.set(clientKey, [...(loginFailures.get(clientKey) || []), at]);
    },
    clearFailures(clientKey) {
      loginFailures.delete(clientKey);
    }
  };
  const failureStore = options.loginFailureStore || localFailureStore;

  async function sessionStatus(req: express.Request, res: express.Response) {
    const session = await humanSession(req);
    const { identity } = session;
    res.setHeader("Cache-Control", "no-store");
    res.json({
      accessControl: options.enabled,
      authenticated: !options.enabled || Boolean(identity) || hasApiToken(req),
      ...(options.accessJwtVerifier ? {
        authMode: "cloudflare-access",
        user: identity ? { email: identity.email, name: identity.name, role: identity.role } : null,
        ...(!identity ? { recovery: {
          email: session.deniedEmail || null,
          workspaceName: options.workspaceName || null,
          workspaceDomain: options.workspaceDomain || null
        } satisfies AccessRecovery } : {})
      } : {})
    });
  }

  async function login(req: express.Request, res: express.Response) {
    if (!options.enabled) return res.json({ accessControl: false, authenticated: true });
    if (options.accessJwtVerifier) {
      return res.status(409).json({ error: "Cloudflare Access handles sign-in for this bugspray deployment." });
    }

    let key = req.ip || req.socket.remoteAddress || "unknown";
    if (!options.loginFailureStore && !loginFailures.has(key) && loginFailures.size >= MAX_TRACKED_CLIENTS) key = "overflow";
    const now = Date.now();
    const recentFailures = await failureStore.recentFailures(key, now - LOGIN_WINDOW_MS);
    if (recentFailures.length >= MAX_LOGIN_FAILURES) {
      const oldestFailure = Math.min(...recentFailures);
      const retryAfter = Math.max(1, Math.ceil((LOGIN_WINDOW_MS - (now - oldestFailure)) / 1000));
      res.setHeader("Retry-After", String(retryAfter));
      return res.status(429).json({ error: "Too many sign-in attempts. Try again later." });
    }

    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!safeEqual(password, options.adminPassword)) {
      await failureStore.recordFailure(key, now);
      return res.status(401).json({ error: "Incorrect password." });
    }

    await failureStore.clearFailures(key);
    const expiresAt = now + SESSION_TTL_MS;
    res.cookie(COOKIE_NAME, `${expiresAt}.${sign(expiresAt)}`, {
      httpOnly: true,
      maxAge: SESSION_TTL_MS,
      path: "/",
      sameSite: "strict",
      secure: options.secureCookie
    });
    return res.json({ accessControl: true, authenticated: true });
  }

  function logout(_req: express.Request, res: express.Response) {
    if (options.accessJwtVerifier) {
      return res.json({ authenticated: false, logoutUrl: "/cdn-cgi/access/logout" });
    }
    res.clearCookie(COOKIE_NAME, {
      httpOnly: true,
      path: "/",
      sameSite: "strict",
      secure: options.secureCookie
    });
    res.json({ authenticated: false });
  }

  async function requireApiAccess(req: express.Request, res: express.Response, next: express.NextFunction) {
    if (!options.enabled) return next();
    if (["GET", "HEAD"].includes(req.method) && hasArtifactDownloadAccess(req.originalUrl, options.apiToken)) {
      return next();
    }
    const identity = await humanIdentity(req);
    if (identity && mutationOriginAllowed(req)) {
      if (options.authorizeIdentity && !await options.authorizeIdentity(identity, req)) {
        return res.status(403).json({ error: "Your bugspray role does not allow this action." });
      }
      res.locals.bugsprayActor = identity.email || identity.id;
      res.locals.bugsprayIdentity = identity;
      return next();
    }
    if (hasApiToken(req)) {
      if (serviceTokenRoute(req)) {
        if (!res.locals.bugsprayActor) res.locals.bugsprayActor = "bootstrap-service-token";
        return next();
      }
      return res.status(403).json({ error: "The bugspray service token cannot perform this administrator action." });
    }
    const managedToken = await managedServiceIdentity(req);
    if (managedToken) {
      Object.assign(res.locals, {
        bugsprayActor: `service-token:${managedToken.id}`,
        bugsprayServiceToken: managedToken
      });
      return next();
    }
    if (!identity) {
      res.setHeader("Cache-Control", "no-store");
      return res.status(401).json({ error: "Sign in to bugspray or provide a valid service token." });
    }
    return res.status(403).json({ error: "The request origin does not match this bugspray deployment." });
  }

  async function requireServiceToken(req: express.Request, res: express.Response, next: express.NextFunction) {
    if (!options.enabled && !options.apiToken) {
      res.locals.bugsprayServiceToken = { name: "Local MCP client" };
      return next();
    }
    if (hasApiToken(req)) {
      res.locals.bugsprayServiceToken = { name: "Default service token" };
      return next();
    }
    const managedToken = await managedServiceIdentity(req);
    if (managedToken) {
      res.locals.bugsprayServiceToken = managedToken;
      return next();
    }
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("WWW-Authenticate", "Bearer");
    return res.status(401).json({ error: "Provide a valid bugspray service token." });
  }

  async function requireHumanAccess(req: express.Request, res: express.Response, next: express.NextFunction) {
    const identity = await humanIdentity(req);
    if (identity && mutationOriginAllowed(req)) {
      res.locals.bugsprayActor = identity.email || identity.id;
      res.locals.bugsprayIdentity = identity;
      return next();
    }
    if (identity) return res.status(403).json({ error: "The request origin does not match this bugspray deployment." });
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "GET" && ["/oauth/authorize", "/oauth/gateway/authorize"].includes(req.path) &&
      req.originalUrl.length <= 8_192) {
      return res.redirect(302, `/?oauth_return=${encodeURIComponent(req.originalUrl)}`);
    }
    return res.status(401).json({ error: "Sign in to bugspray before authorizing this connection." });
  }

  function hasApiToken(req: express.Request) {
    return hasApiTokenValue(req.header("authorization") || "", options.apiToken);
  }

  async function hasServiceCredential(req: express.Request) {
    return hasApiToken(req) || Boolean(await managedServiceIdentity(req));
  }

  async function managedServiceIdentity(req: express.Request) {
    const token = bearerToken(req.header("authorization") || "");
    if (!token || !options.serviceTokenVerifier) return null;
    const pathname = new URL(req.originalUrl, "http://bugspray.local").pathname;
    return options.serviceTokenVerifier(token, req.method, pathname);
  }

  function hasSession(req: express.Request) {
    return hasSessionValue(req.header("cookie") || "", options.adminPassword, options.apiToken);
  }

  async function humanIdentity(req: express.Request): Promise<AccessIdentity | null> {
    return (await humanSession(req)).identity;
  }

  async function humanSession(req: express.Request): Promise<HumanSession> {
    if (options.accessJwtVerifier) {
      return accessSession(req.header("cf-access-jwt-assertion"), options.accessJwtVerifier);
    }
    return { identity: hasSession(req) ? { id: "password-admin", email: "", name: null } : null };
  }

  function sign(expiresAt: number) {
    return sessionSignature(expiresAt, options.adminPassword, options.apiToken);
  }

  function mutationOriginAllowed(req: express.Request) {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return true;
    const expected = options.publicOrigin || `${req.protocol}://${req.get("host")}`;
    return isSameOriginFormSubmission(expected, (name) => req.header(name));
  }

  return { login, logout, requireApiAccess, requireHumanAccess, requireServiceToken, sessionStatus, hasServiceCredential };
}

type HumanSession = { identity: AccessIdentity | null; deniedEmail?: string };

async function accessSession(assertion: string | null | undefined, verifier: AccessJwtVerifier | undefined): Promise<HumanSession> {
  if (!assertion || !verifier) return { identity: null };
  try {
    return { identity: await verifier(assertion) };
  } catch (error) {
    return {
      identity: null,
      ...(error instanceof TenantMembershipRequiredError ? { deniedEmail: error.email } : {})
    };
  }
}

function serviceTokenRoute(req: express.Request) {
  const pathname = new URL(req.originalUrl, "http://bugspray.local").pathname;
  if (isCatalogVideoMutation(req.method, pathname)) return true;
  if (isCatalogBatchRead(req.method, pathname)) return true;
  if (["GET","HEAD","POST","PUT"].includes(req.method) && /^\/api\/product-workflows\/[^/]+\/video-uploads(?:\/[^/]+(?:\/(?:complete|parts\/[^/]+))?)?$/.test(pathname)) return true;
  if ((["GET", "HEAD", "POST"].includes(req.method) && /^\/api\/product-workflows\/[^/]+\/videos(?:\/[^/]+\/download)?$/.test(pathname))) return true;
  if ((["GET", "HEAD"].includes(req.method) && /^\/api\/(?:products(?:\/[^/]+(?:\/areas)?)?|product-areas\/[^/]+|product-workflows(?:\/[^/]+(?:\/definitions(?:\/[^/]+)?)?)?)$/.test(pathname)) ||
    (req.method === "POST" && (/^\/api\/(?:products|product-areas|product-workflows)\/[^/]+\/(?:move|archive|restore)$/.test(pathname) || pathname === "/api/products" || /^\/api\/product-areas\/[^/]+\/workflows$/.test(pathname) || /^\/api\/products\/[^/]+\/areas$/.test(pathname))) ||
    (req.method === "PATCH" && /^\/api\/(?:products|product-areas|product-workflows)\/[^/]+$/.test(pathname))) return true;
  if ((["GET", "HEAD"].includes(req.method) && /^\/api\/suite-plans(?:\/[a-f0-9]{64}(?:\/current)?)?$/.test(pathname)) || (req.method === "POST" && pathname === "/api/suite-plans")) return true;
  if (req.method === "POST" && pathname === "/api/agent-feedback") return true;
  if (req.method === "POST" && pathname === "/api/slack-retests") return true;
  if (req.method === "POST" && pathname === "/api/findings") return true;
  if (req.method === "POST" && /^\/api\/findings\/[^/]+\/(?:comments|repro-validation|repro-script)$/.test(pathname)) return true;
  if (req.method === "DELETE" && /^\/api\/findings\/[^/]+\/validation-draft$/.test(pathname)) return true;
  if (req.method === "PATCH" && /^\/api\/findings\/[^/]+$/.test(pathname)) {
    const body = req.body && typeof req.body === "object" ? req.body as Record<string, unknown> : {};
    if (Object.keys(body).length !== 1) return false;
    if (Object.hasOwn(body, "assigneeEmail")) {
      return body.assigneeEmail === null || typeof body.assigneeEmail === "string";
    }
    return ["open", "in_progress", "fixed"].includes(String(body.status));
  }
  if (req.method === "POST" && pathname === "/api/uploads") return true;
  if (req.method === "POST" && /^\/api\/uploads\/[^/]+\/complete$/.test(pathname)) return true;
  if (req.method === "PUT" && /^\/api\/uploads\/[^/]+\/parts\/\d+$/.test(pathname)) return true;
  if (req.method === "PUT" && /^\/api\/auth-profiles\/[^/]+\/storage-state$/.test(pathname)) return true;
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  return pathname === "/api/ingestion-stats" ||
    pathname === "/api/operational-health" ||
    /^\/api\/agent-feedback\/[^/]+$/.test(pathname) ||
    /^\/api\/pr-runs\/[^/]+\/suite-validation$/.test(pathname) ||
    /^\/api\/automatic-checks\/[^/]+\/[^/]+$/.test(pathname) ||
    /^\/api\/(?:suite-inventories|suite-planning)(?:\/[^/]+)?$/.test(pathname) ||
    /^\/api\/findings(?:\/[^/]+)?$/.test(pathname) ||
    /^\/api\/auth-profiles(?:\/[^/]+)?$/.test(pathname) ||
    /^\/api\/artifacts\/[^/]+$/.test(pathname) ||
    /^\/api\/repro-runs\/[^/]+$/.test(pathname);
}

function hasApiTokenValue(authorization: string, apiToken: string) {
  const token = bearerToken(authorization);
  return Boolean(token) && safeEqual(token!, apiToken);
}

function bearerToken(authorization: string) {
  return authorization.startsWith("Bearer ") && authorization.length > 7 ? authorization.slice(7) : null;
}

function hasSessionValue(cookieHeader: string, adminPassword: string, apiToken: string) {
  const value = readCookie(cookieHeader, COOKIE_NAME);
  if (!value) return false;
  const separator = value.indexOf(".");
  if (separator < 1) return false;
  const expiresAt = Number(value.slice(0, separator));
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return false;
  return safeEqual(value.slice(separator + 1), sessionSignature(expiresAt, adminPassword, apiToken));
}

function sessionSignature(expiresAt: number, adminPassword: string, apiToken: string) {
  return crypto
    .createHmac("sha256", adminPassword)
    .update(`${expiresAt}:${apiToken}`)
    .digest("base64url");
}

export const createArtifactDownloadUrl = artifactDownloadUrlFor("/api/artifacts");
export const createMcpArtifactDownloadUrl = artifactDownloadUrlFor("/mcp/artifacts");

function artifactDownloadUrlFor(pathPrefix: ArtifactDownloadPathPrefix) {
  return (publicBaseUrl: string | URL, artifactId: string, apiToken: string, now = Date.now()) =>
    createSignedArtifactDownloadUrl(publicBaseUrl, artifactId, apiToken, pathPrefix, now);
}

export function isMcpArtifactDownloadPath(pathname: string) {
  return pathname === "/mcp/artifacts" || pathname.startsWith("/mcp/artifacts/");
}

function createSignedArtifactDownloadUrl(
  publicBaseUrl: string | URL,
  artifactId: string,
  apiToken: string,
  pathPrefix: ArtifactDownloadPathPrefix,
  now: number
) {
  if (!apiToken) throw new Error("QA_SUITE_TOKEN is required to create artifact download URLs.");
  const expires = now + ARTIFACT_DOWNLOAD_TTL_MS;
  const url = new URL(`${pathPrefix}/${encodeURIComponent(artifactId)}`, publicBaseUrl);
  url.searchParams.set("download", "1");
  url.searchParams.set("expires", String(expires));
  url.searchParams.set("signature", artifactDownloadSignature(pathPrefix, artifactId, expires, apiToken));
  return { downloadUrl: url.href, expiresAt: new Date(expires).toISOString() };
}

export function artifactDownloadTarget(pathname: string) {
  const pathPrefix = ARTIFACT_DOWNLOAD_PATH_PREFIXES.find((candidate) => pathname.startsWith(`${candidate}/`));
  if (!pathPrefix) return null;
  try {
    const artifactId = decodeURIComponent(pathname.slice(pathPrefix.length + 1));
    return artifactId && !artifactId.includes("/") ? { artifactId, pathPrefix } : null;
  } catch {
    return null;
  }
}

export function hasArtifactDownloadAccess(requestUrl: string | URL, apiToken: string, now = Date.now()) {
  if (!apiToken) return false;
  const url = new URL(requestUrl, "http://bugspray.local");
  const target = artifactDownloadTarget(url.pathname);
  const expires = Number(url.searchParams.get("expires"));
  const signature = url.searchParams.get("signature") || "";
  if (!target || !Number.isSafeInteger(expires) || expires <= now || expires - now > ARTIFACT_DOWNLOAD_TTL_MS) {
    return false;
  }
  return safeEqual(signature, artifactDownloadSignature(target.pathPrefix, target.artifactId, expires, apiToken));
}

function artifactDownloadSignature(
  pathPrefix: ArtifactDownloadPathPrefix,
  artifactId: string,
  expires: number,
  apiToken: string
) {
  const payload = pathPrefix === "/api/artifacts"
    ? `${artifactId}:${expires}`
    : `${pathPrefix}:${artifactId}:${expires}`;
  return crypto.createHmac("sha256", apiToken).update(payload).digest("base64url");
}

function readCookie(cookieHeader: string, name: string) {
  for (const pair of cookieHeader.split(";")) {
    const separator = pair.indexOf("=");
    if (separator < 0 || pair.slice(0, separator).trim() !== name) continue;
    try {
      return decodeURIComponent(pair.slice(separator + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

function safeEqual(left: string, right: string) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}
