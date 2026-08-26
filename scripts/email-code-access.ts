import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CloudflareAccessApi } from "./cloudflare-access.js";

type EmailCodeAccessApi = Pick<
  CloudflareAccessApi,
  "createIdentityProvider" | "listIdentityProviders"
>;

export async function configureEmailCodeAccess(api: EmailCodeAccessApi) {
  const providers = (await api.listIdentityProviders()).filter((provider) => provider.type === "onetimepin");
  if (providers.length > 1) {
    throw new Error(`Multiple one-time PIN Access identity providers exist (${providers.map((provider) => provider.id).join(", ")}); keep one before retrying.`);
  }
  return providers[0] || api.createIdentityProvider({
    name: "Email code",
    type: "onetimepin",
    config: {}
  });
}

async function main() {
  const root = path.resolve(import.meta.dirname, "..");
  const manifest = JSON.parse(readFileSync(path.join(root, "broker", "manifest.json"), "utf8")) as { accountId?: unknown };
  if (typeof manifest.accountId !== "string" || !/^[a-f0-9]{32}$/.test(manifest.accountId)) {
    throw new Error("broker/manifest.json has no valid Cloudflare account id.");
  }
  const provider = await configureEmailCodeAccess(
    new CloudflareAccessApi(manifest.accountId, requiredEnvironment("CLOUDFLARE_API_TOKEN"))
  );
  console.log(`Cloudflare Access identity provider ${provider.name} (${provider.id}) is available.`);
  console.log("Verify email-code sign-in through the canary tenant before changing a production tenant from password mode.");
}

function requiredEnvironment(name: string) {
  const value = (process.env[name] || "").trim();
  if (!value || value.length > 4_096 || /[\r\n]/.test(value)) {
    throw new Error(`${name} must contain one non-empty value.`);
  }
  return value;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  await main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
