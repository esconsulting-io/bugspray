import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

export type AccessIdentity = {
  id: string;
  email: string;
  name: string | null;
  role?: "owner" | "admin" | "reviewer" | "read_only";
};

export type AccessJwtVerifier = (assertion: string) => Promise<AccessIdentity>;

/** Carries an already verified email when the account has no membership in this tenant. */
export class TenantMembershipRequiredError extends Error {
  constructor(readonly email: string) {
    super("The Cloudflare Access identity is not a member of this bugspray tenant.");
    this.name = "TenantMembershipRequiredError";
  }
}

export function createCloudflareAccessVerifier(
  teamDomain: string,
  audience: string,
  keySet: JWTVerifyGetKey = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`))
): AccessJwtVerifier {
  return async (assertion) => {
    const { payload } = await jwtVerify(assertion, keySet, {
      algorithms: ["RS256"],
      audience,
      issuer: teamDomain
    });
    const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
    if (!payload.sub || !email || email.length > 320) throw new Error("Cloudflare Access JWT is missing its subject or email.");
    return {
      id: payload.sub,
      email,
      name: typeof payload.name === "string" && payload.name.trim() ? payload.name.trim().slice(0, 200) : null
    };
  };
}
