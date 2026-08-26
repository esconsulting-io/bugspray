import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CloudflareAccessApi } from "./cloudflare-access.js";

type GoogleCredentials = { clientId: string; clientSecret: string };

type GoogleAccessApi = Pick<
  CloudflareAccessApi,
  "createIdentityProvider" | "listIdentityProviders"
>;

export async function configureGoogleAccess(api: GoogleAccessApi, credentials: GoogleCredentials) {
  const providers = (await api.listIdentityProviders()).filter((provider) => provider.type === "google");
  if (providers.length > 1) {
    throw new Error(`Multiple Google Access identity providers exist (${providers.map((provider) => provider.id).join(", ")}); keep one before retrying.`);
  }
  return providers[0] || api.createIdentityProvider(googleProviderBody(credentials));
}

function googleProviderBody(credentials: GoogleCredentials) {
  const clientId = requiredCredential(credentials.clientId, "BUGSPRAY_GOOGLE_CLIENT_ID");
  const clientSecret = requiredCredential(credentials.clientSecret, "BUGSPRAY_GOOGLE_CLIENT_SECRET");
  return {
    name: "Google",
    type: "google",
    config: { client_id: clientId, client_secret: clientSecret }
  };
}

function requiredCredential(value: string, name: string) {
  const result = value.trim();
  if (!result || result.length > 4_096 || /[\r\n]/.test(result)) throw new Error(`${name} must contain one non-empty value.`);
  return result;
}

async function main() {
  const root = path.resolve(import.meta.dirname, "..");
  const manifest = JSON.parse(readFileSync(path.join(root, "broker", "manifest.json"), "utf8")) as { accountId?: unknown };
  if (typeof manifest.accountId !== "string" || !/^[a-f0-9]{32}$/.test(manifest.accountId)) {
    throw new Error("broker/manifest.json has no valid Cloudflare account id.");
  }
  const provider = await configureGoogleAccess(
    new CloudflareAccessApi(manifest.accountId, requiredEnvironment("CLOUDFLARE_API_TOKEN")),
    {
      clientId: requiredEnvironment("BUGSPRAY_GOOGLE_CLIENT_ID"),
      clientSecret: requiredEnvironment("BUGSPRAY_GOOGLE_CLIENT_SECRET")
    }
  );
  console.log(`Cloudflare Access identity provider ${provider.name} (${provider.id}) is available.`);
  console.log("Test the provider in Cloudflare Zero Trust, then verify sign-in through the canary tenant.");
}

function requiredEnvironment(name: string) {
  return requiredCredential(process.env[name] || "", name);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  await main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
