import { readBoundedRequestBody } from "../apps/shared/http-body.js";

export const brokerGitHubWebhookPath = "/api/integrations/github/webhook";
type WebhookTenant = { id: string; public_origin: string };
export type GitHubWebhookRoute = { tenantId?: string; installationId?: string; fetcher?: Pick<Fetcher, "fetch"> };
export async function forwardGitHubWebhook(request: Request, configuration: {
  routes: GitHubWebhookRoute[];
  tenant(installationId: number, tenantId: string): Promise<WebhookTenant | null>;
}): Promise<Response> {
  const reject = (status: number, error: string) => Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
  if (request.method !== "POST") return reject(405, "GitHub webhook requires POST.");
  const { routes } = configuration;
  if (!routes.length || routes.some((route) => !route.fetcher || !route.tenantId || !/^[1-9][0-9]*$/.test(route.installationId || "")) ||
    new Set(routes.map((route) => route.installationId)).size !== routes.length) {
    return reject(503, "GitHub webhook routing is not configured.");
  }
  const event = request.headers.get("x-github-event") || "";
  const delivery = request.headers.get("x-github-delivery") || "";
  const signature = request.headers.get("x-hub-signature-256") || "";
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json") ||
    !/^[a-z_]{1,50}$/.test(event) || !/^[a-f0-9-]{36}$/i.test(delivery) || !/^sha256=[a-f0-9]{64}$/i.test(signature)) {
    return reject(400, "Invalid GitHub webhook headers.");
  }
  const body = await readBoundedRequestBody(request, 2 * 1024 * 1024);
  if (!body) return reject(413, "GitHub webhook exceeds 2 MiB.");
  if (!["pull_request", "issue_comment", "workflow_run"].includes(event)) {
    return Response.json({ ignored: "Unsupported webhook event." }, { status: 202 });
  }
  let installationId: number;
  try {
    const payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    installationId = payload?.installation?.id;
    if (!Number.isSafeInteger(installationId) || installationId <= 0) throw new Error("installation");
  } catch { return reject(400, "GitHub webhook requires an installation identity."); }
  const route = routes.find((candidate) => candidate.installationId === String(installationId));
  if (!route?.fetcher || !route.tenantId) return reject(404, "GitHub installation is not routed.");
  const tenant = await configuration.tenant(installationId, route.tenantId);
  if (!tenant || tenant.id !== route.tenantId) return reject(404, "GitHub installation is not routed.");
  const origin = new URL(tenant.public_origin);
  if (origin.protocol !== "https:" || origin.origin !== tenant.public_origin) return reject(503, "Invalid webhook tenant origin.");
  // Service bindings reach the existing receiver without weakening the workspace Access policy.
  // The receiver still authenticates GitHub's signature against these exact, unchanged bytes.
  const response = await route.fetcher.fetch(new Request(origin.origin + brokerGitHubWebhookPath, {
    method: "POST", body, redirect: "manual", signal: AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]),
    headers: { "Content-Type": "application/json", "X-GitHub-Event": event,
      "X-GitHub-Delivery": delivery, "X-Hub-Signature-256": signature }
  }));
  if (!response.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return reject(502, "Invalid webhook receiver response.");
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > 1024 * 1024 || response.status >= 300 && response.status < 400) return reject(502, "Invalid webhook receiver response.");
  return new Response(bytes, { status: response.status, headers: {
    "Content-Type": response.headers.get("content-type") || "application/json", "Cache-Control": "no-store"
  } });
}
