import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { z } from "zod";

const root = path.resolve(import.meta.dirname, "..");
const slugPattern = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;

export const tenantSecretBundleSchema = z.object({
  version: z.literal(1),
  tenantId: z.string().regex(slugPattern),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  accessServiceTokenId: z.string().min(1),
  secrets: z.object({
    BUGSPRAY_DATA_KEY: z.string().min(40),
    QA_SUITE_TOKEN: z.string().min(32),
    BUGSPRAY_BOOTSTRAP_OWNER_EMAIL: z.string().email(),
    CF_ACCESS_CLIENT_ID: z.string().min(1),
    CF_ACCESS_CLIENT_SECRET: z.string().min(1)
  }).strict()
}).strict();

export type TenantSecretBundle = z.infer<typeof tenantSecretBundleSchema>;

export function tenantSecretBundleFile(id: string) {
  return privateStoreFile(id, "BUGSPRAY_TENANT_SECRETS_DIR", true);
}

export const accessVerificationBundleSchema = z.object({
  version: z.literal(1),
  tenantId: z.string().regex(slugPattern),
  accessServiceTokenId: z.string().min(1),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1)
}).strict();

function privateStoreFile(id: string, variable: string, create: boolean) {
  if (!slugPattern.test(id)) throw new Error("Tenant id must be a lowercase slug between 3 and 40 characters.");
  const configured = process.env[variable]?.trim();
  if (!configured) throw new Error(`${variable} must be configured for tenant operations.`);
  if (!path.isAbsolute(configured)) throw new Error(`${variable} must be an absolute path.`);
  if (create) mkdirSync(configured, { recursive: true, mode: 0o700 });
  const directory = realpathSync(configured);
  const relative = path.relative(root, directory);
  if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
    throw new Error(`${variable} must be outside the repository.`);
  }
  const stats = lstatSync(directory);
  if (!stats.isDirectory() || (stats.mode & 0o077) !== 0) {
    throw new Error(`${variable} must be a directory accessible only to its owner (mode 0700).`);
  }
  return path.join(directory, `${id}.json`);
}

function assertPrivateRegularFile(file: string) {
  const stats = lstatSync(file);
  if (!stats.isFile() || (stats.mode & 0o077) !== 0) {
    throw new Error(`${file} must be a regular file accessible only to its owner (mode 0600).`);
  }
}

function readPrivateJson(file: string): unknown {
  assertPrivateRegularFile(file);
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`${file} must contain valid JSON.`);
  }
}

export function readAccessVerificationBundle(file: string, id: string, serviceTokenId?: string) {
  const parsed = accessVerificationBundleSchema.safeParse(readPrivateJson(file));
  if (!parsed.success) throw new Error("Invalid tenant Access verification bundle.");
  if (parsed.data.tenantId !== id || (serviceTokenId && parsed.data.accessServiceTokenId !== serviceTokenId)) {
    throw new Error("Access verification bundle does not match the selected tenant and service token.");
  }
  return parsed.data;
}

export function readTenantSecretBundle(file: string, id: string, ownerEmail?: string) {
  if (!existsSync(file)) return null;
  const value = readPrivateJson(file);
  const parsed = tenantSecretBundleSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`Invalid tenant recovery bundle: ${parsed.error.issues.map((issue) => issue.path.join(".")).join(", ")}.`);
  }
  if (parsed.data.tenantId !== id) throw new Error(`${file} belongs to tenant ${parsed.data.tenantId}, not ${id}.`);
  if (ownerEmail && parsed.data.secrets.BUGSPRAY_BOOTSTRAP_OWNER_EMAIL !== ownerEmail) {
    throw new Error(`--owner does not match the bootstrap owner stored in ${file}.`);
  }
  return parsed.data;
}

export function accessVerificationEnvironment(id: string, serviceTokenId?: string) {
  if (serviceTokenId) {
    if (process.env.BUGSPRAY_ACCESS_VERIFICATION_DIR !== undefined) {
      const file = privateStoreFile(id, "BUGSPRAY_ACCESS_VERIFICATION_DIR", false);
      const bundle = readAccessVerificationBundle(file, id, serviceTokenId);
      return { CF_ACCESS_CLIENT_ID: bundle.clientId, CF_ACCESS_CLIENT_SECRET: bundle.clientSecret };
    }
    const file = tenantSecretBundleFile(id);
    const bundle = readTenantSecretBundle(file, id);
    if (!bundle) throw new Error(`Tenant recovery bundle ${file} is missing; restore it before releasing ${id}.`);
    if (bundle.accessServiceTokenId !== serviceTokenId) {
      throw new Error(`Tenant recovery bundle ${file} does not match the service token claimed by ${id}.`);
    }
    return {
      CF_ACCESS_CLIENT_ID: bundle.secrets.CF_ACCESS_CLIENT_ID,
      CF_ACCESS_CLIENT_SECRET: bundle.secrets.CF_ACCESS_CLIENT_SECRET
    };
  }
  const clientId = process.env.CF_ACCESS_CLIENT_ID?.trim();
  const clientSecret = process.env.CF_ACCESS_CLIENT_SECRET?.trim();
  if (clientId && clientSecret) return { CF_ACCESS_CLIENT_ID: clientId, CF_ACCESS_CLIENT_SECRET: clientSecret };
  throw new Error(`No Cloudflare Access verification credentials are available for ${id}.`);
}

export function writeTenantSecretBundle(file: string, bundle: TenantSecretBundle) {
  const contents = `${JSON.stringify(tenantSecretBundleSchema.parse(bundle), null, 2)}\n`;
  if (!existsSync(file)) {
    writeFileSync(file, contents, { flag: "wx", mode: 0o600 });
    chmodSync(file, 0o600);
    return;
  }
  assertPrivateRegularFile(file);
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, contents, { flag: "wx", mode: 0o600 });
    renameSync(temporary, file);
    chmodSync(file, 0o600);
  } finally {
    rmSync(temporary, { force: true });
  }
}
