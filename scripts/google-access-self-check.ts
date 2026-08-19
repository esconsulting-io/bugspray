import assert from "node:assert/strict";
import type { AccessIdentityProvider } from "./cloudflare-access.js";
import { configureGoogleAccess } from "./google-access.js";

const createdBodies: Record<string, unknown>[] = [];
assert.deepEqual(await configureGoogleAccess({
  async listIdentityProviders() {
    return [];
  },
  async createIdentityProvider(body) {
    createdBodies.push(body);
    return provider("google-id", "Google");
  }
}, { clientId: " client-id ", clientSecret: " client-secret " }), provider("google-id", "Google"));
assert.deepEqual(createdBodies, [{
  name: "Google",
  type: "google",
  config: { client_id: "client-id", client_secret: "client-secret" }
}]);

assert.deepEqual(await configureGoogleAccess({
  async listIdentityProviders() {
    return [provider("google-id", "Customer sign-in"), provider("otp-id", "Email code", "onetimepin")];
  },
  async createIdentityProvider() {
    throw new Error("must preserve the existing provider");
  }
}, { clientId: "client-id", clientSecret: "rotated-secret" }), provider("google-id", "Customer sign-in"));

await assert.rejects(() => configureGoogleAccess({
  async listIdentityProviders() {
    return [provider("google-1", "Google 1"), provider("google-2", "Google 2")];
  },
  async createIdentityProvider() {
    throw new Error("must reject ambiguous providers");
  }
}, { clientId: "client-id", clientSecret: "client-secret" }), /Multiple Google/);

await assert.rejects(() => configureGoogleAccess({
  async listIdentityProviders() {
    return [];
  },
  async createIdentityProvider() {
    throw new Error("credentials should fail before the request");
  }
}, { clientId: "", clientSecret: "client-secret" }), /BUGSPRAY_GOOGLE_CLIENT_ID/);

console.log("Google Access self-check passed");

function provider(id: string, name: string, type = "google"): AccessIdentityProvider {
  return { id, name, type };
}
