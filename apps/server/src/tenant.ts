export type HumanAuthMode = "password" | "cloudflare-access";

export type TenantBindings = {
  BUGSPRAY_TENANT_ID: string;
  BUGSPRAY_TENANT_NAME: string;
  BUGSPRAY_HUMAN_AUTH_MODE?: string;
  BUGSPRAY_ACCESS_TEAM_DOMAIN?: string;
  BUGSPRAY_ACCESS_AUD?: string;
  BUGSPRAY_SIGNUP_DOMAINS?: string;
  BUGSPRAY_ENFORCE_PUBLIC_ORIGIN?: string;
  QA_SUITE_PUBLIC_URL: string;
};

export type TenantDeployment = {
  id: string;
  name: string;
  humanAuthMode: HumanAuthMode;
  accessAudience: string | null;
  accessTeamDomain: string | null;
  signupDomains: string[];
  enforcePublicOrigin: boolean;
  publicOrigin: string;
};

const tenantIdPattern = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
const PRIMARY_BUGSPRAY_ORIGIN = "https://syncly.bugspray.io";

export function isMcpActivityDeployment(publicOrigin: string | null | undefined) {
  return publicOrigin === PRIMARY_BUGSPRAY_ORIGIN;
}

export function readTenantDeployment(env: TenantBindings): TenantDeployment {
  const id = env.BUGSPRAY_TENANT_ID?.trim();
  const name = env.BUGSPRAY_TENANT_NAME?.trim();
  if (!tenantIdPattern.test(id)) {
    throw new Error("BUGSPRAY_TENANT_ID must be a lowercase slug between 3 and 40 characters.");
  }
  if (!name || name.length > 100 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new Error("BUGSPRAY_TENANT_NAME must contain between 1 and 100 printable characters.");
  }

  const publicOrigin = httpsOrigin(env.QA_SUITE_PUBLIC_URL, "QA_SUITE_PUBLIC_URL");
  const humanAuthMode = (env.BUGSPRAY_HUMAN_AUTH_MODE?.trim() || "password") as HumanAuthMode;
  if (!(["password", "cloudflare-access"] as string[]).includes(humanAuthMode)) {
    throw new Error("BUGSPRAY_HUMAN_AUTH_MODE must be password or cloudflare-access.");
  }

  let accessTeamDomain: string | null = null;
  let accessAudience: string | null = null;
  if (humanAuthMode === "cloudflare-access") {
    accessTeamDomain = httpsOrigin(env.BUGSPRAY_ACCESS_TEAM_DOMAIN, "BUGSPRAY_ACCESS_TEAM_DOMAIN");
    if (!accessTeamDomain.endsWith(".cloudflareaccess.com")) {
      throw new Error("BUGSPRAY_ACCESS_TEAM_DOMAIN must be a cloudflareaccess.com HTTPS origin.");
    }
    accessAudience = env.BUGSPRAY_ACCESS_AUD?.trim() || null;
    if (!accessAudience || accessAudience.length > 512 || /\s/.test(accessAudience)) {
      throw new Error("BUGSPRAY_ACCESS_AUD must contain the Cloudflare Access application audience.");
    }
  }

  let signupDomains: string[] = [];
  if (env.BUGSPRAY_SIGNUP_DOMAINS?.trim()) {
    const domainPattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
    let configured: unknown;
    try {
      configured = JSON.parse(env.BUGSPRAY_SIGNUP_DOMAINS);
    } catch {
      throw new Error("BUGSPRAY_SIGNUP_DOMAINS must be a JSON array of email domains.");
    }
    if (!Array.isArray(configured) || configured.length > 20 ||
      configured.some(domain => typeof domain !== "string" || !domainPattern.test(domain.toLowerCase()))) {
      throw new Error("BUGSPRAY_SIGNUP_DOMAINS must contain at most 20 exact email domains.");
    }
    signupDomains = [...new Set((configured as string[]).map(domain => domain.toLowerCase()))];
    if (signupDomains.length && humanAuthMode !== "cloudflare-access") {
      throw new Error("Domain signup requires Cloudflare Access authentication.");
    }
  }

  const enforcePublicOrigin = env.BUGSPRAY_ENFORCE_PUBLIC_ORIGIN?.trim() !== "0";
  return {
    id,
    name,
    humanAuthMode,
    accessAudience,
    accessTeamDomain,
    signupDomains,
    enforcePublicOrigin,
    publicOrigin
  };
}

export function requestMatchesTenantOrigin(request: Request, tenant: TenantDeployment) {
  return !tenant.enforcePublicOrigin || new URL(request.url).origin === tenant.publicOrigin;
}

export function requestHasTenantHeader(headers: Headers, tenantId: string, acceptLegacyMissing = false) {
  const value = headers.get("x-bugspray-tenant");
  return value === tenantId || (acceptLegacyMissing && !value);
}

function httpsOrigin(value: string | undefined, field: string) {
  const trimmed = value?.trim().replace(/\/$/, "") || "";
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`${field} must be an HTTPS origin.`);
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.pathname !== "/" || url.search || url.hash) {
    throw new Error(`${field} must be an HTTPS origin.`);
  }
  return url.origin;
}
