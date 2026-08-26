const MARKETING_HOSTNAME = "bugspray.io";
const MARKETING_ALIAS_HOSTNAME = "www.bugspray.io";

interface MarketingAssets {
  fetch(request: Request): Promise<Response>;
}

export interface MarketingBindings {
  ASSETS: MarketingAssets;
}

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": [
    "default-src 'self'",
    "base-uri 'self'",
    "connect-src 'self'",
    "font-src 'self'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "img-src 'self' data:",
    "media-src 'none'",
    "object-src 'none'",
    "script-src 'none'",
    "style-src 'self'",
    "upgrade-insecure-requests"
  ].join("; "),
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Bugspray-Surface": "marketing",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY"
};

function withSecurityHeaders(response: Response) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

function jsonResponse(status: number, body: Record<string, string>, headers?: HeadersInit) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers }
  });
}

export async function handleMarketingRequest(request: Request, bindings: MarketingBindings) {
  const url = new URL(request.url);
  if (url.hostname === MARKETING_ALIAS_HOSTNAME) {
    url.protocol = "https:";
    url.hostname = MARKETING_HOSTNAME;
    url.port = "";
    return withSecurityHeaders(new Response(null, {
      status: 308,
      headers: { Location: url.toString() }
    }));
  }

  if (url.hostname !== MARKETING_HOSTNAME) {
    return withSecurityHeaders(jsonResponse(421, {
      error: "The request host does not match the Bugspray marketing deployment."
    }));
  }

  if (!["GET", "HEAD"].includes(request.method)) {
    return withSecurityHeaders(jsonResponse(405, {
      error: "The Bugspray marketing site accepts only GET and HEAD requests."
    }, { Allow: "GET, HEAD" }));
  }

  return withSecurityHeaders(await bindings.ASSETS.fetch(request));
}

export default {
  fetch(request: Request, bindings: MarketingBindings) {
    return handleMarketingRequest(request, bindings);
  }
};
