import { brokerManifestPath, tenantManifestPath, brokerPrivateKeyPath } from "./operations-paths.js";
import { reportCommandFailure } from "./command-line.js";
import { assertReleaseCheckout, currentReleaseSha } from "./release-checkout.js";
import { putWranglerSecret } from "./wrangler-secret.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { exportJWK, generateKeyPair } from "jose";
import { z } from "zod";
import { automaticPrTenantSchema } from "../apps/shared/registered-suites.js";
import { encryptBackupBytes, parseBackupKey } from "./backup-crypto.js";
import { personalGitHubSecretNames, brokerPromptedSecretNames, brokerSigningSecretName, parseExternallyManagedSecrets } from "./broker-secrets.js";
import { cleanSensitiveEnvironment as cleanBrokerEnvironment } from "./sensitive-environment.js";

const root = path.resolve(import.meta.dirname, "..");
const manifestFile = brokerManifestPath();
const generatedConfig = path.join(root, ".wrangler", "broker.json");
const privateKeyFile = brokerPrivateKeyPath();
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const githubWebhookSchema = z.object({
  tenantId: z.string().regex(/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/),
  installationId: z.number().int().positive().safe(),
  serviceName: z.string().regex(/^[a-z][a-z0-9-]{1,62}$/)
}).strict();
const manifestSchema = z.object({
  accountId: z.string().regex(/^[a-f0-9]{32}$/),
  workerName: z.string().regex(/^[a-z][a-z0-9-]{1,62}$/),
  publicUrl: z.string().url(),
  mcpPublicUrl: z.string().url(),
  portalPublicUrl: z.string().url(),
  managePortalDomains: z.boolean().default(true),
  githubWebhook: githubWebhookSchema.optional(),
  githubWebhooks: z.array(githubWebhookSchema).min(1).max(32).optional(),
  // Tenants that may drive the automatic "Bugspray / registered suites" check; absent keeps the Syncly-only pilot.
  automaticPr: z.array(automaticPrTenantSchema).max(32).optional(),
  databaseName: z.string().regex(/^[a-z][a-z0-9-]{1,62}$/),
  databaseId: z.string().regex(uuid).nullable(),
  publicJwk: z.string(),
  accessServiceTokenId: z.string().regex(/^[a-z0-9-]{1,64}$/i).nullable()
}).strict().superRefine((manifest, context) => {
  if (manifest.githubWebhook && manifest.githubWebhooks) {
    context.addIssue({ code: "custom", path: ["githubWebhooks"], message: "Declare either githubWebhook or githubWebhooks, not both." });
  }
  // One records pilot per tenant; a registered-suites tenant may list several repositories, each once.
  if (manifest.automaticPr && new Set(manifest.automaticPr.map((entry) => entry.mode === "registered-suites" ? `${entry.tenantId}/${entry.repositoryId}` : entry.tenantId)).size !== manifest.automaticPr.length) {
    context.addIssue({ code: "custom", path: ["automaticPr"], message: "automaticPr entries need distinct tenantId values, or distinct repositories for one registered-suites tenant." });
  }
  const routes = manifest.githubWebhooks || [];
  for (const key of ["tenantId", "installationId", "serviceName"] as const) {
    if (new Set(routes.map((route) => route[key])).size !== routes.length) {
      context.addIssue({ code: "custom", path: ["githubWebhooks"], message: `githubWebhooks entries need distinct ${key} values.` });
    }
  }
});
type BrokerManifest = z.infer<typeof manifestSchema>;

const [command, ...rawArgs] = process.argv.slice(2);
const commandArgs = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
const [argument] = commandArgs;
try {
  switch (command) {
    case "keygen":
      await keygen();
      break;
    case "provision":
      provision();
      break;
    case "config":
      console.log(renderConfig(readManifest(true)));
      break;
    case "secrets":
      configureSecrets(commandArgs);
      break;
    case "access":
      if (!argument) throw new Error("The broker Cloudflare Access service-token id is required.");
      configureAccessServiceToken(argument);
      break;
    case "migrate":
      wrangler(["d1", "migrations", "apply", "CONTROL_DB", "--remote", "--config", renderConfig(readManifest(true))]);
      break;
    case "check": {
      const config = renderConfig(readManifest(true));
      pnpm(["build"]);
      wrangler(["deploy", "--dry-run", "--config", config]);
      break;
    }
    case "deploy": {
      if (!argument) throw new Error("A backup directory outside the repository is required.");
      assertReleaseCheckout("Broker releases");
      const config = renderConfig(readManifest(true));
      pnpm(["build"]);
      wrangler(["deploy", "--dry-run", "--config", config]);
      backupBroker(argument, config);
      wrangler(["d1", "migrations", "apply", "CONTROL_DB", "--remote", "--config", config]);
      wrangler(["deploy", "--config", config]);
      await verifyBroker();
      break;
    }
    case "backup":
      if (!argument) throw new Error("A backup directory outside the repository is required.");
      backupBroker(argument, renderConfig(readManifest(true)));
      break;
    case "register-tenant":
      if (!argument) throw new Error("A tenant id is required.");
      registerTenant(argument);
      break;
    case "suspend-tenant":
    case "resume-tenant":
      if (!argument) throw new Error("A tenant id is required.");
      setTenantActive(argument, command === "resume-tenant");
      break;
    default:
      throw new Error("Use broker:keygen, broker:provision, broker:config, broker:secrets, broker:access, broker:migrate, broker:check, broker:backup, broker:deploy, broker:register-tenant, broker:suspend-tenant, or broker:resume-tenant.");
  }
} catch (error) {
  reportCommandFailure(error);
}

async function keygen() {
  const manifest = readManifest(false);
  if (existsSync(privateKeyFile) || manifest.publicJwk) {
    throw new Error("Broker signing keys already exist. Refusing to overwrite them; use a reviewed key-rotation procedure.");
  }
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const privateJwk = JSON.stringify({ ...await exportJWK(privateKey), alg: "ES256", use: "sig" });
  const publicJwk = JSON.stringify({ ...await exportJWK(publicKey), alg: "ES256", use: "sig" });
  mkdirSync(path.dirname(privateKeyFile), { recursive: true });
  writeFileSync(privateKeyFile, `${privateJwk}\n`, { flag: "wx", mode: 0o600 });
  chmodSync(privateKeyFile, 0o600);
  manifest.publicJwk = publicJwk;
  writeJson(manifestFile, manifest);
  console.log(`Saved the private signing key to ignored file ${privateKeyFile} with mode 600.`);
  console.log("Saved the public signing key in broker/manifest.json. Back up the private key before deployment.");
}

function provision() {
  const manifest = readManifest(false);
  const bootstrap = bootstrapConfig(manifest);
  let database = wranglerJson(["d1", "info", manifest.databaseName, "--json", "--config", bootstrap], true);
  if (database && !manifest.databaseId) {
    throw new Error(`Broker D1 database ${manifest.databaseName} already exists but is not claimed by broker/manifest.json.`);
  }
  if (!database && manifest.databaseId) {
    throw new Error(`Claimed broker D1 database ${manifest.databaseName} could not be found; refusing to create a replacement.`);
  }
  if (!database) {
    wrangler(["d1", "create", manifest.databaseName, "--config", bootstrap]);
    database = wranglerJson(["d1", "info", manifest.databaseName, "--json", "--config", bootstrap]);
  }
  const databaseId = String(database?.uuid || "");
  if (!uuid.test(databaseId)) throw new Error("Wrangler returned an invalid broker D1 ID.");
  if (manifest.databaseId && manifest.databaseId !== databaseId) throw new Error("The broker manifest points at a different D1 database.");
  manifest.databaseId = databaseId;
  writeJson(manifestFile, manifest);
  if (manifest.publicJwk) console.log(renderConfig(readManifest(true)));
  console.log("Provisioned the broker D1 database. No existing resource was deleted.");
}

function configureSecrets(args: string[]) {
  const personalOnly = args.includes("--personal-github-only");
  const externallyManaged = parseExternallyManagedSecrets(args.filter(arg => arg !== "--personal-github-only"));
  const config = renderConfig(readManifest(true));
  if (!personalOnly && externallyManaged.has(brokerSigningSecretName)) {
    console.log(`Skipping externally managed ${brokerSigningSecretName}.`);
  } else if (!personalOnly) {
    const privateJwk = readFileSync(privateKeyFile, "utf8").trim();
    putWranglerSecret(root, childEnvironment(), config, brokerSigningSecretName, privateJwk);
  }
  for (const name of personalOnly ? personalGitHubSecretNames : brokerPromptedSecretNames) {
    if (externallyManaged.has(name)) {
      console.log(`Skipping externally managed ${name}.`);
      continue;
    }
    console.log(`Enter ${name} in Wrangler's secure prompt.`);
    wrangler(["secret", "put", name, "--config", config]);
  }
}

function configureAccessServiceToken(id: string) {
  if (!/^[a-z0-9-]{1,64}$/i.test(id)) throw new Error("The broker Access service-token id is invalid.");
  const manifest = readManifest(false);
  if (manifest.accessServiceTokenId && manifest.accessServiceTokenId !== id) {
    throw new Error("The broker Access service-token id is already claimed; use a reviewed rotation procedure.");
  }
  manifest.accessServiceTokenId = id;
  writeJson(manifestFile, manifest);
  console.log("Saved the broker Cloudflare Access service-token id in broker/manifest.json.");
}

function registerTenant(id: string) {
  if (!/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(id)) throw new Error("Tenant id must be a lowercase slug.");
  const tenantManifest = JSON.parse(readFileSync(tenantManifestPath(id), "utf8")) as {
    id?: unknown;
    publicUrl?: unknown;
  };
  if (tenantManifest.id !== id || typeof tenantManifest.publicUrl !== "string") throw new Error("Tenant manifest is invalid.");
  const tenantOrigin = new URL(tenantManifest.publicUrl);
  if (tenantOrigin.protocol !== "https:" || tenantOrigin.origin !== tenantManifest.publicUrl) {
    throw new Error("Tenant publicUrl must be an HTTPS origin.");
  }
  const tenantConfigResult = spawnSync("pnpm", ["tenant:config", "--", id], {
    cwd: root,
    encoding: "utf8",
    env: childEnvironment()
  });
  if (tenantConfigResult.status !== 0) throw new Error(tenantConfigResult.stderr || "Could not render tenant config.");
  const tenantConfig = tenantConfigResult.stdout.trim().split("\n").at(-1) || "";
  const token = `broker_${id}_${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
  putWranglerSecret(root, childEnvironment(), tenantConfig, "BUGSPRAY_BROKER_TOKEN", token);
  const tokenHash = createHash("sha256").update(token).digest("base64url");
  const now = new Date().toISOString();
  const sql = `INSERT INTO broker_tenants (id, public_origin, token_hash, active, created_at, updated_at) VALUES (${sqlLiteral(id)}, ${sqlLiteral(tenantOrigin.origin)}, ${sqlLiteral(tokenHash)}, 1, ${sqlLiteral(now)}, ${sqlLiteral(now)}) ON CONFLICT(id) DO UPDATE SET public_origin = excluded.public_origin, token_hash = excluded.token_hash, active = 1, updated_at = excluded.updated_at`;
  wrangler(["d1", "execute", "CONTROL_DB", "--remote", "--command", sql, "--config", renderConfig(readManifest(true))]);
  console.log(`Registered ${id} with a rotated broker credential; the plaintext token was not printed or committed.`);
}

function setTenantActive(id: string, active: boolean) {
  if (!/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(id)) throw new Error("Tenant id must be a lowercase slug.");
  const now = new Date().toISOString();
  const action = active ? "RESUME_TENANT" : "SUSPEND_TENANT";
  const sql = `UPDATE broker_tenants SET active = ${active ? 1 : 0}, updated_at = ${sqlLiteral(now)} WHERE id = ${sqlLiteral(id)}; INSERT INTO broker_audit_events (id, tenant_id, action, target, status, created_at) SELECT ${sqlLiteral(crypto.randomUUID())}, id, ${sqlLiteral(action)}, public_origin, 200, ${sqlLiteral(now)} FROM broker_tenants WHERE id = ${sqlLiteral(id)}`;
  wrangler(["d1", "execute", "CONTROL_DB", "--remote", "--command", sql, "--config", renderConfig(readManifest(true))]);
  console.log(`${id} is ${active ? "active" : "suspended"} in the integration broker.`);
}

function backupBroker(destination: string, config: string) {
  const key = parseBackupKey(process.env.BUGSPRAY_BACKUP_KEY?.trim() || "");
  const backupRoot = path.resolve(destination);
  const relativeToRepository = path.relative(root, backupRoot);
  if (!relativeToRepository.startsWith("..") && !path.isAbsolute(relativeToRepository)) {
    throw new Error("Backups must be written outside the repository to dedicated encrypted storage.");
  }
  const directory = path.join(backupRoot, "integration-broker", new Date().toISOString().replaceAll(":", "-"));
  if (existsSync(directory)) throw new Error(`Backup destination already exists: ${directory}`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const plaintext = path.join(directory, "d1.sql");
  const encrypted = `${plaintext}.enc`;
  try {
    wrangler(["d1", "export", "CONTROL_DB", "--remote", "--skip-confirmation", "--output", plaintext, "--config", config]);
    chmodSync(plaintext, 0o600);
    writeFileSync(encrypted, encryptBackupBytes(readFileSync(plaintext), key), { flag: "wx", mode: 0o600 });
  } finally {
    if (existsSync(plaintext)) unlinkSync(plaintext);
  }
  writeJson(path.join(directory, "backup.json"), {
    algorithm: "AES-256-GCM",
    createdAt: new Date().toISOString(),
    databaseId: readManifest(true).databaseId,
    file: path.basename(encrypted),
    releaseSha: currentReleaseSha()
  });
  chmodSync(path.join(directory, "backup.json"), 0o600);
  console.log(`Saved an authenticated encrypted integration-broker D1 export under ${directory}.`);
}

async function verifyBroker() {
  const manifest = readManifest(true);
  const healthResponse = await fetch(`${manifest.publicUrl}/health`, {
    redirect: "manual",
    signal: AbortSignal.timeout(15_000)
  });
  const healthBody = await healthResponse.json().catch(() => null) as { ok?: unknown; releaseSha?: unknown } | null;
  if (!healthResponse.ok || healthBody?.ok !== true || healthBody.releaseSha !== currentReleaseSha()) {
    throw new Error(`Integration broker verification failed: ${healthResponse.status} ${JSON.stringify(healthBody)}`);
  }
  const metadataResponse = await fetch(`${manifest.mcpPublicUrl}/.well-known/oauth-protected-resource/mcp`, {
    redirect: "manual",
    signal: AbortSignal.timeout(15_000)
  });
  const metadata = await metadataResponse.json().catch(() => null) as {
    resource?: unknown;
    authorization_servers?: unknown;
  } | null;
  if (
    !metadataResponse.ok
    || metadata?.resource !== `${manifest.mcpPublicUrl}/mcp`
    || !Array.isArray(metadata.authorization_servers)
    || metadata.authorization_servers.length !== 1
    || metadata.authorization_servers[0] !== manifest.mcpPublicUrl
  ) {
    throw new Error(`Universal MCP verification failed: ${metadataResponse.status} ${JSON.stringify(metadata)}`);
  }
}

function renderConfig(manifest: BrokerManifest) {
  if (!manifest.databaseId || !manifest.publicJwk) throw new Error("Provision the broker and generate its signing key first.");
  const brokerUrl = new URL(manifest.publicUrl);
  const mcpUrl = new URL(manifest.mcpPublicUrl);
  const portalUrl = new URL(manifest.portalPublicUrl);
  if (brokerUrl.protocol !== "https:" || brokerUrl.origin !== manifest.publicUrl || brokerUrl.port) {
    throw new Error("Broker publicUrl must be an HTTPS origin without a custom port.");
  }
  if (mcpUrl.protocol !== "https:" || mcpUrl.origin !== manifest.mcpPublicUrl || mcpUrl.port) {
    throw new Error("Broker mcpPublicUrl must be an HTTPS origin without a custom port.");
  }
  if (mcpUrl.origin === brokerUrl.origin) throw new Error("Broker publicUrl and mcpPublicUrl must be different origins.");
  if (portalUrl.protocol !== "https:" || portalUrl.origin !== manifest.portalPublicUrl || portalUrl.port) {
    throw new Error("Broker portalPublicUrl must be an HTTPS origin without a custom port.");
  }
  if ([brokerUrl.origin, mcpUrl.origin].includes(portalUrl.origin)) {
    throw new Error("Broker portalPublicUrl must be distinct from the broker and MCP origins.");
  }
  const publicJwk = JSON.parse(manifest.publicJwk) as Record<string, unknown>;
  if (publicJwk.kty !== "EC" || publicJwk.crv !== "P-256" || publicJwk.d) throw new Error("Broker publicJwk must be a public P-256 key.");
  writeJson(generatedConfig, {
    $schema: "../node_modules/wrangler/config-schema.json",
    name: manifest.workerName,
    account_id: manifest.accountId,
    main: "../cloudflare/integration-broker.ts",
    compatibility_date: "2026-07-13",
    compatibility_flags: ["nodejs_compat"],
    workers_dev: false,
    preview_urls: false,
    routes: [
      { pattern: brokerUrl.hostname, custom_domain: true },
      { pattern: mcpUrl.hostname, custom_domain: true },
      ...(manifest.managePortalDomains ? [
        { pattern: portalUrl.hostname, custom_domain: true },
        { pattern: `www.${portalUrl.hostname}`, custom_domain: true }
      ] : [])
    ],
    d1_databases: [{
      binding: "CONTROL_DB",
      database_name: manifest.databaseName,
      database_id: manifest.databaseId,
      migrations_dir: "../broker-migrations"
    }],
    triggers: { crons: ["0 * * * *"] },
    ...(manifest.githubWebhook ? { services: [{ binding: "GITHUB_WEBHOOK_TENANT", service: manifest.githubWebhook.serviceName }] } : {}),
    ...(manifest.githubWebhooks ? { services: manifest.githubWebhooks.map((route) => ({
      binding: githubWebhookBinding(route.tenantId), service: route.serviceName
    })) } : {}),
    vars: {
      ...(manifest.githubWebhook ? {
        BUGSPRAY_GITHUB_WEBHOOK_TENANT_ID: manifest.githubWebhook.tenantId,
        BUGSPRAY_GITHUB_WEBHOOK_INSTALLATION_ID: String(manifest.githubWebhook.installationId)
      } : {}),
      ...(manifest.githubWebhooks ? {
        BUGSPRAY_GITHUB_WEBHOOK_ROUTES: JSON.stringify(manifest.githubWebhooks.map((route) => ({
          tenantId: route.tenantId, installationId: String(route.installationId), binding: githubWebhookBinding(route.tenantId)
        })))
      } : {}),
      ...(manifest.automaticPr ? { BUGSPRAY_AUTOMATIC_PR_TENANTS: JSON.stringify(manifest.automaticPr) } : {}),
      BUGSPRAY_BROKER_PUBLIC_JWK: manifest.publicJwk,
      BUGSPRAY_BROKER_PUBLIC_URL: manifest.publicUrl,
      BUGSPRAY_MCP_PUBLIC_URL: manifest.mcpPublicUrl,
      BUGSPRAY_PORTAL_PUBLIC_URL: manifest.portalPublicUrl,
      BUGSPRAY_RELEASE_SHA: currentReleaseSha()
    }
  });
  return generatedConfig;
}

function githubWebhookBinding(tenantId: string) {
  return `GITHUB_WEBHOOK_TENANT_${tenantId.toUpperCase().replaceAll("-", "_")}`;
}

function bootstrapConfig(manifest: BrokerManifest) {
  const file = path.join(root, ".wrangler", "broker.bootstrap.json");
  writeJson(file, {
    name: manifest.workerName,
    account_id: manifest.accountId,
    main: "../cloudflare/integration-broker.ts",
    compatibility_date: "2026-07-13"
  });
  return file;
}

function readManifest(ready: boolean) {
  const parsed = manifestSchema.parse(JSON.parse(readFileSync(manifestFile, "utf8")));
  if (ready && (!parsed.databaseId || !parsed.publicJwk)) throw new Error("Provision the broker and run broker:keygen first.");
  return parsed;
}

function wrangler(args: string[]) {
  const result = spawnSync("pnpm", ["exec", "wrangler", ...args], { cwd: root, env: childEnvironment(), stdio: "inherit" });
  if (result.status !== 0) throw new Error(`wrangler ${args.slice(0, 3).join(" ")} failed.`);
}

function wranglerJson(args: string[], optional = false) {
  const result = spawnSync("pnpm", ["exec", "wrangler", ...args], {
    cwd: root,
    encoding: "utf8",
    env: childEnvironment()
  });
  if (result.status !== 0) {
    if (optional) return null;
    throw new Error(result.stderr || "Wrangler failed.");
  }
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

function pnpm(args: string[]) {
  const result = spawnSync("pnpm", args, { cwd: root, env: childEnvironment(), stdio: "inherit" });
  if (result.status !== 0) throw new Error(`pnpm ${args.join(" ")} failed.`);
}

function writeJson(file: string, value: unknown) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function sqlLiteral(value: string) {
  return `'${value.replaceAll("'", "''")}'`;
}

function childEnvironment() {
  return cleanBrokerEnvironment();
}
