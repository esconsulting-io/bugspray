import assert from "node:assert/strict";
import type { AccessIdentityProvider } from "./cloudflare-access.js";
import { configureEmailCodeAccess } from "./email-code-access.js";

const createdBodies: Record<string, unknown>[] = [];
assert.deepEqual(await configureEmailCodeAccess({
  async listIdentityProviders() {
    return [];
  },
  async createIdentityProvider(body) {
    createdBodies.push(body);
    return provider("otp-id", "Email code");
  }
}), provider("otp-id", "Email code"));
assert.deepEqual(createdBodies, [{
  name: "Email code",
  type: "onetimepin",
  config: {}
}]);

assert.deepEqual(await configureEmailCodeAccess({
  async listIdentityProviders() {
    return [
      provider("google-id", "Google", "google"),
      provider("otp-id", "Customer email code"),
      provider("entra-id", "Microsoft Entra ID", "azureAD")
    ];
  },
  async createIdentityProvider() {
    throw new Error("must preserve the existing provider");
  }
}), provider("otp-id", "Customer email code"));

await assert.rejects(() => configureEmailCodeAccess({
  async listIdentityProviders() {
    return [provider("otp-1", "Email code 1"), provider("otp-2", "Email code 2")];
  },
  async createIdentityProvider() {
    throw new Error("must reject ambiguous providers");
  }
}), /Multiple one-time PIN/);

console.log("Email code Access self-check passed");

function provider(id: string, name: string, type = "onetimepin"): AccessIdentityProvider {
  return { id, name, type };
}
