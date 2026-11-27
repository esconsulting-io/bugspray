import { z } from "zod";

export const REGISTRY_MAX_BYTES = 256 * 1024;
const text = (max: number) => z.string().min(1).max(max).refine(v => v.trim() === v && !/[\u0000-\u001f\u007f]/u.test(v), "Use nonempty text without surrounding whitespace or control characters.");
const uuid = z.uuid().transform(v => v.toLowerCase());
const key = text(100).regex(/^[a-z0-9][a-z0-9._-]*$/);
export const registryRepository = text(140).regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_.-]{1,100}$/).refine(v => ![".", ".."].includes(v.split("/")[1]), "Use a GitHub repository name.").transform(v => v.toLowerCase());
export const registryPath = text(300).refine(v => !v.startsWith("/") && v.split("/").every(p => p !== "" && p !== "." && p !== "..") && /^[A-Za-z0-9_.\/-]+$/.test(v), "Use a relative repository path without traversal.");
export const registryScopeSchema = z.object({ workspaceId: key, repository: registryRepository, productId: uuid }).strict();
export const registryBindingSchema = z.object({ candidateCommit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/), manifestPath: registryPath, manifestDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
function unique(values: string[]) { return new Set(values).size === values.length; }
const suiteSchema = z.object({
  id: key,
  name: text(200),
  description: text(4000),
  // Exact repository files or directory/** prefixes. Declarative relevance only;
  // these cannot supply executable paths or authorize a credentialed runner.
  changePaths: z.array(registryPath.or(text(300).refine(v => v.endsWith('/**') && registryPath.safeParse(v.slice(0, -3)).success, "Use an exact file or directory/**."))).min(1).max(100).refine(unique, "Duplicate change paths.").optional(),
  workflowIds: z.array(uuid).max(50).refine(unique, "Duplicate workflow IDs."),
  runner: z.object({
    provider: z.literal("github-actions"),
    workflow: registryPath.refine(v => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(v), "Use a GitHub Actions workflow file."),
    job: key,
    suite: key
  }).strict(),
  fixtures: z.array(z.object({ id: key, version: text(100), description: text(1000) }).strict()).max(30).refine(v => unique(v.map(f => f.id)), "Duplicate fixture IDs."),
  environment: z.array(z.object({ service: key, revision: z.enum(["candidate", "compatible-baseline"]), description: text(1000) }).strict()).max(30).refine(v => unique(v.map(e => e.service)), "Duplicate environment services.")
}).strict();
export const suiteManifestSchema = z.object({
  schemaVersion: z.literal(1),
  repository: registryRepository,
  productId: uuid,
  suites: z.array(suiteSchema).max(100).refine(v => unique(v.map(s => s.id)), "Duplicate suite IDs.")
}).strict();
export const suiteIdsSchema = z.array(key).min(1).max(100).refine(unique, "Duplicate requested suite IDs.");
export type RegistryScope = z.infer<typeof registryScopeSchema>;
export type RegistryBinding = z.infer<typeof registryBindingSchema>;
export type SuiteManifest = z.infer<typeof suiteManifestSchema>;
export type RegisteredSuite = SuiteManifest["suites"][number];
export type SuiteInventory = RegistryScope & RegistryBinding & {
  id: string;
  importedAt: string;
  manifest: SuiteManifest;
  catalogResolution: "not_requested";
};
