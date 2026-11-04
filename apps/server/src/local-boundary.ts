import type express from "express";
import { isSameOriginFormSubmission } from "../../shared/form-submission.js";

export function isLoopbackHost(host: string) {
  return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(host.toLowerCase());
}

export function requiresRemoteAuthentication(host: string, publicOrigin: string) {
  return !isLoopbackHost(host) || Boolean(publicOrigin && !isLoopbackHost(new URL(publicOrigin).hostname));
}

export function createLocalBoundary(options: {
  host: string;
  port: number;
  publicOrigin: string;
  hasServiceCredential: (req: express.Request) => Promise<boolean>;
}) {
  const authorities = new Set([`localhost:${options.port}`, `127.0.0.1:${options.port}`, `[::1]:${options.port}`]);
  if (!["0.0.0.0", "::", "[::]"].includes(options.host)) {
    const host = options.host.includes(":") && !options.host.startsWith("[") ? `[${options.host}]` : options.host;
    authorities.add(new URL(`http://${host}:${options.port}`).host);
  }
  if (options.publicOrigin) authorities.add(new URL(options.publicOrigin).host);
  if (options.port === 80) {
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) authorities.add(host);
  }

  return async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    // Read the actual Host, never the untrusted X-Forwarded-Host header.
    const host = req.get("host")?.toLowerCase();
    if (!host || !authorities.has(host)) {
      return res.status(403).json({ error: "The request host is not allowed for this bugspray deployment." });
    }
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
    const origin = req.get("origin");
    const site = req.get("sec-fetch-site");
    const expected = options.publicOrigin || `${req.protocol}://${host}`;
    const foreignBrowser = (origin !== undefined && !isSameOriginFormSubmission(expected, (name) => req.get(name))) ||
      (site !== undefined && site !== "same-origin" && site !== "none");
    if (foreignBrowser && !await options.hasServiceCredential(req)) {
      return res.status(403).json({ error: "The request origin does not match this bugspray deployment." });
    }
    return next();
  };
}
