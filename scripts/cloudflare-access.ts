type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

type CloudflareEnvelope<T> = {
  success?: boolean;
  result?: T;
  errors?: Array<{ message?: unknown }>;
};

export type AccessApplication = {
  id: string;
  name: string;
  audience: string;
  domain: string;
  type: string;
};

export type AccessPolicy = {
  id: string;
  name: string;
  decision?: string;
  include?: unknown[];
};

export const MCP_PUBLIC_ACCESS_PATHS = {
  metadata: "/.well-known/*",
  registration: "/oauth/register",
  token: "/oauth/token",
  transport: "/mcp"
} as const;
export type McpPublicAccessKey = keyof typeof MCP_PUBLIC_ACCESS_PATHS;
export type McpPublicAccessClaim = {
  applicationId?: string;
  policyId?: string;
  pendingName?: string;
  pendingDomain?: string;
};
export type McpPublicAccessClaims = Partial<Record<McpPublicAccessKey, McpPublicAccessClaim>>;
export type TenantAccessResources = {
  applicationId?: string;
  humanPolicyId?: string;
  serviceTokenId?: string;
  servicePolicyId?: string;
  mcpPublicAccess?: McpPublicAccessClaims;
};

export function mcpPublicAccessApplications(id: string, hostname: string) {
  return Object.entries(MCP_PUBLIC_ACCESS_PATHS).map(([key, pathname]) => ({
    key: key as McpPublicAccessKey,
    name: `Bugspray ${id} MCP ${key}`,
    domain: `${hostname}${pathname}`
  }));
}

export function mcpPublicAccessPolicy(id: string, key: McpPublicAccessKey) {
  return {
    name: `Bugspray ${id} MCP ${key} public`,
    decision: "bypass",
    precedence: 1,
    include: [{ everyone: {} }]
  };
}

export async function verifyMcpPublicAccessClaims(
  api: Pick<CloudflareAccessApi, "getApplication" | "getPolicy">,
  id: string,
  hostname: string,
  claims: McpPublicAccessClaims | undefined
) {
  for (const expected of mcpPublicAccessApplications(id, hostname)) {
    const claim = claims?.[expected.key];
    if (!claim?.applicationId || !claim.policyId) {
      throw new Error(`MCP public Access claim ${expected.key} is incomplete for ${id}.`);
    }
    const application = await api.getApplication(claim.applicationId);
    if (!application || application.type !== "self_hosted" || application.name !== expected.name || application.domain !== expected.domain) {
      throw new Error(`MCP public Access application ${expected.key} is missing or does not match ${expected.domain}.`);
    }
    const policy = await api.getPolicy(claim.applicationId, claim.policyId);
    const allowsEveryone = policy?.include?.some((rule) =>
      Boolean(rule && typeof rule === "object" && !Array.isArray(rule) && "everyone" in rule)
    );
    if (!policy || policy.name !== mcpPublicAccessPolicy(id, expected.key).name ||
      policy.decision !== "bypass" || !allowsEveryone) {
      throw new Error(`MCP public Access policy ${expected.key} is missing or is not the expected Everyone bypass.`);
    }
  }
}

export type AccessIdentityProvider = {
  id: string;
  name: string;
  type: string;
};

export type ServiceToken = {
  clientId?: string;
  enabled?: boolean;
  id: string;
  name: string;
  expiresAt?: string;
};

export type ServiceTokenCredentials = ServiceToken & {
  clientId: string;
  clientSecret: string;
};

export class CloudflareAccessApi {
  readonly #baseUrl: string;
  readonly #request: Fetcher;
  readonly #token: string;

  constructor(accountId: string, token: string, request: Fetcher = fetch) {
    this.#baseUrl = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}`;
    this.#request = request;
    this.#token = token;
  }

  async organizationAuthDomain() {
    const organization = await this.#json<Record<string, unknown>>("GET", "/access/organizations");
    return requiredString(organization, "auth_domain", "Zero Trust organization auth domain");
  }

  async listApplications(domain: string) {
    const query = new URLSearchParams({ domain, exact: "true", per_page: "100" });
    const applications = await this.#json<unknown[]>("GET", `/access/apps?${query}`);
    return applications.flatMap((value) => {
      const application = record(value, "Access application");
      return application.type === "self_hosted" ? [parseApplication(application)] : [];
    });
  }

  async getApplication(id: string) {
    const application = await this.#json<Record<string, unknown>>(
      "GET",
      `/access/apps/${encodeURIComponent(id)}`,
      undefined,
      true
    );
    return application ? parseApplication(application) : null;
  }

  async createApplication(name: string, domain: string) {
    const application = await this.#json<Record<string, unknown>>("POST", "/access/apps", {
      app_launcher_visible: false,
      domain,
      name,
      session_duration: "24h",
      type: "self_hosted"
    });
    return parseApplication(application);
  }

  async getPolicy(applicationId: string, policyId: string) {
    const policy = await this.#json<Record<string, unknown>>(
      "GET",
      `/access/apps/${encodeURIComponent(applicationId)}/policies/${encodeURIComponent(policyId)}`,
      undefined,
      true
    );
    return policy ? parsePolicy(policy) : null;
  }

  async listPolicies(applicationId: string) {
    const policies = await this.#json<unknown[]>(
      "GET",
      `/access/apps/${encodeURIComponent(applicationId)}/policies?per_page=100`
    );
    return policies.map(parsePolicy);
  }

  async createPolicy(applicationId: string, body: Record<string, unknown>) {
    const policy = await this.#json<Record<string, unknown>>(
      "POST",
      `/access/apps/${encodeURIComponent(applicationId)}/policies`,
      body
    );
    return parsePolicy(policy);
  }

  async updatePolicy(applicationId: string, policyId: string, body: Record<string, unknown>) {
    const policy = await this.#json<Record<string, unknown>>(
      "PUT",
      `/access/apps/${encodeURIComponent(applicationId)}/policies/${encodeURIComponent(policyId)}`,
      body
    );
    return parsePolicy(policy);
  }

  async listIdentityProviders() {
    const query = new URLSearchParams({ per_page: "1000" });
    const providers = await this.#json<unknown[]>("GET", `/access/identity_providers?${query}`);
    return providers.map(parseIdentityProvider);
  }

  async createIdentityProvider(body: Record<string, unknown>) {
    const provider = await this.#json<Record<string, unknown>>("POST", "/access/identity_providers", body);
    return parseIdentityProvider(provider);
  }

  async listServiceTokens(name: string) {
    const query = new URLSearchParams({ name, per_page: "100" });
    const tokens = await this.#json<unknown[]>("GET", `/access/service_tokens?${query}`);
    return tokens.map(parseServiceToken);
  }

  async getServiceToken(id: string) {
    const token = await this.#json<Record<string, unknown>>(
      "GET",
      `/access/service_tokens/${encodeURIComponent(id)}`,
      undefined,
      true
    );
    return token ? parseServiceToken(token) : null;
  }

  async createServiceToken(name: string) {
    const token = await this.#json<Record<string, unknown>>("POST", "/access/service_tokens", {
      duration: "8760h",
      name
    });
    return parseServiceTokenCredentials(token);
  }

  async rotateServiceToken(id: string) {
    const token = await this.#json<Record<string, unknown>>(
      "POST",
      `/access/service_tokens/${encodeURIComponent(id)}/rotate`,
      {}
    );
    return parseServiceTokenCredentials(token);
  }

  async refreshServiceToken(id: string) {
    const token = await this.#json<Record<string, unknown>>(
      "POST",
      `/access/service_tokens/${encodeURIComponent(id)}/refresh`
    );
    const parsed = parseServiceToken(token);
    if (!parsed.expiresAt) throw new Error("Cloudflare returned no refreshed Access service token expiration.");
    if (Date.parse(parsed.expiresAt) <= Date.now()) {
      throw new Error("Cloudflare returned an expired Access service token after refresh.");
    }
    return { ...parsed, expiresAt: parsed.expiresAt };
  }

  async #json<T>(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    allowMissing?: false
  ): Promise<T>;
  async #json<T>(
    method: string,
    path: string,
    body: Record<string, unknown> | undefined,
    allowMissing: true
  ): Promise<T | null>;
  async #json<T>(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    allowMissing = false
  ): Promise<T | null> {
    const response = await this.#request(`${this.#baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.#token}`,
        ...(body ? { "Content-Type": "application/json" } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000)
    });
    const payload = await response.json().catch(() => null) as CloudflareEnvelope<T> | null;
    if (allowMissing && response.status === 404) return null;
    if (!response.ok || payload?.success !== true || payload.result === undefined) {
      const detail = payload?.errors
        ?.map((error) => typeof error.message === "string" ? error.message : "")
        .filter(Boolean)
        .join("; ");
      throw new Error(`Cloudflare API ${method} ${path} failed (${response.status})${detail ? `: ${detail}` : "."}`);
    }
    return payload.result;
  }
}

function parseApplication(value: unknown): AccessApplication {
  const application = record(value, "Access application");
  return {
    id: requiredString(application, "id", "Access application id"),
    name: requiredString(application, "name", "Access application name"),
    audience: requiredString(application, "aud", "Access application audience"),
    domain: requiredString(application, "domain", "Access application domain"),
    type: requiredString(application, "type", "Access application type")
  };
}

function parsePolicy(value: unknown): AccessPolicy {
  const policy = record(value, "Access policy");
  return {
    id: requiredString(policy, "id", "Access policy id"),
    name: requiredString(policy, "name", "Access policy name"),
    ...(typeof policy.decision === "string" ? { decision: policy.decision } : {}),
    ...(Array.isArray(policy.include) ? { include: policy.include } : {})
  };
}

function parseIdentityProvider(value: unknown): AccessIdentityProvider {
  const provider = record(value, "Access identity provider");
  return {
    id: requiredString(provider, "id", "Access identity provider id"),
    name: requiredString(provider, "name", "Access identity provider name"),
    type: requiredString(provider, "type", "Access identity provider type")
  };
}

function parseServiceToken(value: unknown): ServiceToken {
  const token = record(value, "Access service token");
  const expiresAt = typeof token.expires_at === "string" ? token.expires_at.trim() : undefined;
  if (expiresAt && Number.isNaN(Date.parse(expiresAt))) {
    throw new Error("Cloudflare returned an invalid Access service token expiration.");
  }
  return {
    ...(typeof token.client_id === "string" ? { clientId: token.client_id } : {}),
    ...(typeof token.enabled === "boolean" ? { enabled: token.enabled } : {}),
    id: requiredString(token, "id", "Access service token id"),
    name: requiredString(token, "name", "Access service token name"),
    ...(expiresAt ? { expiresAt } : {})
  };
}

function parseServiceTokenCredentials(value: unknown): ServiceTokenCredentials {
  const token = record(value, "Access service token");
  return {
    ...parseServiceToken(token),
    clientId: requiredString(token, "client_id", "Access service token client id"),
    clientSecret: requiredString(token, "client_secret", "Access service token client secret")
  };
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Cloudflare returned an invalid ${name}.`);
  }
  return value as Record<string, unknown>;
}

function requiredString(value: Record<string, unknown>, key: string, name: string) {
  const result = value[key];
  if (typeof result !== "string" || !result.trim()) throw new Error(`Cloudflare returned no ${name}.`);
  return result.trim();
}
