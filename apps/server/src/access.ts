import crypto from "node:crypto";
import type express from "express";

const COOKIE_NAME = "bugspray_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_FAILURES = 5;
const MAX_TRACKED_CLIENTS = 1_000;

type AccessOptions = {
  enabled: boolean;
  adminPassword: string;
  apiToken: string;
  publicOrigin: string;
  secureCookie: boolean;
  loginFailureStore?: LoginFailureStore;
};

export type LoginFailureStore = {
  recentFailures: (clientKey: string, since: number) => number[] | Promise<number[]>;
  recordFailure: (clientKey: string, at: number) => void | Promise<void>;
  clearFailures: (clientKey: string) => void | Promise<void>;
};

export function requestHasReadAccess(request: Request, adminPassword: string, apiToken: string) {
  return (
    hasApiTokenValue(request.headers.get("authorization") || "", apiToken) ||
    hasSessionValue(request.headers.get("cookie") || "", adminPassword, apiToken)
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

  function sessionStatus(req: express.Request, res: express.Response) {
    res.json({
      accessControl: options.enabled,
      authenticated: !options.enabled || isAuthorized(req)
    });
  }

  async function login(req: express.Request, res: express.Response) {
    if (!options.enabled) return res.json({ accessControl: false, authenticated: true });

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
    res.clearCookie(COOKIE_NAME, {
      httpOnly: true,
      path: "/",
      sameSite: "strict",
      secure: options.secureCookie
    });
    res.json({ authenticated: false });
  }

  function requireApiAccess(req: express.Request, res: express.Response, next: express.NextFunction) {
    if (!options.enabled) return next();
    const session = hasSession(req);
    if (session && mutationOriginAllowed(req)) return next();
    if (hasApiToken(req)) {
      if (serviceTokenRoute(req)) return next();
      return res.status(403).json({ error: "The bugspray service token cannot perform this administrator action." });
    }
    if (session) return res.status(403).json({ error: "The request origin does not match this bugspray deployment." });
    res.setHeader("Cache-Control", "no-store");
    return res.status(401).json({ error: "Sign in to bugspray or provide a valid service token." });
  }

  function requireServiceToken(req: express.Request, res: express.Response, next: express.NextFunction) {
    if ((!options.enabled && !options.apiToken) || hasApiToken(req)) return next();
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("WWW-Authenticate", "Bearer");
    return res.status(401).json({ error: "Provide a valid bugspray service token." });
  }

  function isAuthorized(req: express.Request) {
    return hasApiToken(req) || hasSession(req);
  }

  function hasApiToken(req: express.Request) {
    return hasApiTokenValue(req.header("authorization") || "", options.apiToken);
  }

  function hasSession(req: express.Request) {
    return hasSessionValue(req.header("cookie") || "", options.adminPassword, options.apiToken);
  }

  function sign(expiresAt: number) {
    return sessionSignature(expiresAt, options.adminPassword, options.apiToken);
  }

  function mutationOriginAllowed(req: express.Request) {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return true;
    const expected = options.publicOrigin || `${req.protocol}://${req.get("host")}`;
    return req.header("origin") === expected;
  }

  return { login, logout, requireApiAccess, requireServiceToken, sessionStatus };
}

function serviceTokenRoute(req: express.Request) {
  const pathname = new URL(req.originalUrl, "http://bugspray.local").pathname;
  if (req.method === "POST" && pathname === "/api/agent-feedback") return true;
  if (req.method === "POST" && pathname === "/api/findings") return true;
  if (req.method === "POST" && /^\/api\/findings\/[^/]+\/repro-validation$/.test(pathname)) return true;
  if (req.method === "POST" && pathname === "/api/uploads") return true;
  if (req.method === "POST" && /^\/api\/uploads\/[^/]+\/complete$/.test(pathname)) return true;
  if (req.method === "PUT" && /^\/api\/uploads\/[^/]+\/parts\/\d+$/.test(pathname)) return true;
  if (req.method === "PUT" && /^\/api\/auth-profiles\/[^/]+\/storage-state$/.test(pathname)) return true;
  if (req.method !== "GET") return false;
  return pathname === "/api/ingestion-stats" ||
    /^\/api\/findings(?:\/[^/]+)?$/.test(pathname) ||
    /^\/api\/auth-profiles(?:\/[^/]+)?$/.test(pathname) ||
    /^\/api\/artifacts\/[^/]+$/.test(pathname) ||
    /^\/api\/repro-runs\/[^/]+$/.test(pathname);
}

function hasApiTokenValue(authorization: string, apiToken: string) {
  return authorization.startsWith("Bearer ") && safeEqual(authorization.slice(7), apiToken);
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
