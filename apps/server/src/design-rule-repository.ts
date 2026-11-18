import { designRuleManifestSchema, type DesignRuleManifest } from "../../shared/design-rules.js";
import { exportRuleSetSchema, importEnvironmentProjectsSchema, importRuleSetSchema, type EnvironmentUiReviewProject, type RuleSetExportState, type RuleSetRepository, type RuleSetSummary } from "../../shared/design-rule-sets.js";
import { uiReviewProjectsSchema, type UiReviewProjects } from "../../shared/ui-review.js";
import { REGISTRY_MAX_BYTES } from "../../shared/suite-registry.js";
import { CatalogError, parseCatalog } from "./catalog-common.js";
import { getGitHubBranchHead, getGitHubManifestBlob, lookupGitHubRepository, writeGitHubRepositoryFile, type GitHubAppConfig } from "./github-app.js";
import type { DesignRuleContext, DesignRules, RuleRepositoryAccess } from "./design-rule-types.js";

type Repo = { id: number; fullName: string };
type ManifestSource = { repository: string; path: string; commit: string };
const FULL_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** RuleRepositoryAccess straight through the GitHub App (self-hosted and unbrokered workers). */
export function directRuleRepositoryAccess(config: GitHubAppConfig, installationId: number): RuleRepositoryAccess {
  return {
    lookupRepository: fullName => lookupGitHubRepository(config, installationId, fullName),
    resolveHead: (repository, branch) => getGitHubBranchHead(config, installationId, repository, branch),
    read: (repository, commit, path) => getGitHubManifestBlob(config, installationId, repository, commit, path),
    write: (repository, file) => writeGitHubRepositoryFile(config, installationId, repository, file)
  };
}

/** The BUGSPRAY_UI_REVIEW_PROJECTS fallback as the project list reports it. */
export function describeEnvironmentProjects(text: string | undefined) {
  const configured = Boolean(text?.trim());
  const projects = configured ? parseEnvironment(text!) : null;
  return {
    configured, valid: Boolean(projects), parsed: projects,
    projects: (projects ?? []).map((project): EnvironmentUiReviewProject => ({
      key: project.id,
      manifests: (project.manifests ?? []).map(source => ({ repository: source.repository, repositoryId: source.repositoryId, path: source.path, commit: source.commit ?? null })),
      legacyRuleCount: project.rules?.length ?? 0,
      clefMinConfidence: project.clefMinConfidence ?? null
    }))
  };
}

function parseEnvironment(text: string): UiReviewProjects | null {
  let raw: unknown = null;
  try { raw = JSON.parse(text); } catch { /* Unparseable JSON is reported as an invalid configuration. */ }
  return uiReviewProjectsSchema.safeParse(raw).data ?? null;
}

/**
 * Import, export and drift checks of rule sets against their bound rules.json, plus seeding from the env
 * fallback. GitHub failures become CatalogErrors: 403/404/409 keep their status and message, anything else is
 * 502. Administration is checked before GitHub is touched so a refused caller never causes a commit.
 */
export function createDesignRuleRepository(rules: DesignRules, context: DesignRuleContext, access: RuleRepositoryAccess | null, environment?: string) {
  const github = () => {
    if (!access) throw new CatalogError(409, "github_unavailable", "GitHub App access is not configured for this workspace. Connect a GitHub installation in Settings first.");
    return access;
  };
  const administer = (action: string) => {
    if (!context.administer) throw new CatalogError(403, "forbidden", `Only workspace admins can ${action}.`);
  };

  async function readManifest(repo: Repo, commit: string, path: string) {
    const blob = await viaGitHub(() => github().read(repo, commit, path));
    if (blob.status !== "found") throw new CatalogError(blob.status === "missing" ? 404 : 400, `manifest_${blob.status}`, `${repo.fullName}:${path} at ${commit} is ${blob.status}: ${blob.reason}`);
    return parseManifest(blob.text, `${repo.fullName}:${path}@${commit}`);
  }
  async function commitFor(repo: Repo, ref?: string) {
    return ref && FULL_SHA.test(ref) ? ref : (await viaGitHub(() => github().resolveHead(repo, ref))).commit;
  }
  async function findRuleSet(name: string) {
    try { return await rules.getRuleSet(name); }
    catch (error) { if (error instanceof CatalogError && error.status === 404) return null; throw error; }
  }
  /** Creates the set bound to the source (or reuses one with the same name and binding), then imports its rules. */
  async function seedRuleSet(requestId: string, name: string, manifest: DesignRuleManifest, binding: RuleSetRepository, source: ManifestSource) {
    const existing = await findRuleSet(name);
    if (existing && !sameBinding(existing.repository, binding)) throw new CatalogError(409, "name_conflict", `A rule set named ${name} already exists with a different repository binding.`, { name: ["Choose another name."] });
    const created = existing ? null : await rules.createRuleSet({ requestId: await subRequestId(requestId, "create"), name, owner: manifest.owner, repository: binding });
    const target = created?.result.ruleSetId ?? existing!.id;
    const imported = await rules.importRules(target, { owner: manifest.owner, rules: manifest.rules }, source, await subRequestId(requestId, "import"));
    return { created: Boolean(created && !created.replayed), mutation: imported, ruleSet: await rules.getRuleSet(target) };
  }

  return {
    async importRuleSet(body: unknown) {
      administer("import rule sets");
      const input = parseCatalog(importRuleSetSchema, body);
      const repo = input.repositoryId ? { id: input.repositoryId, fullName: input.repository } : await viaGitHub(() => github().lookupRepository(input.repository));
      const commit = await commitFor(repo, input.ref);
      const manifest = await readManifest(repo, commit, input.path);
      const source = { repository: repo.fullName, path: input.path, commit };
      if (input.ruleSet) {
        const mutation = await rules.importRules(input.ruleSet, { owner: manifest.owner, rules: manifest.rules }, source, input.requestId);
        return { created: false, body: { ...mutation, ruleSet: await rules.getRuleSet(input.ruleSet), source } };
      }
      const branch = input.ref && !FULL_SHA.test(input.ref) ? input.ref : undefined;
      const binding = { repository: repo.fullName, repositoryId: repo.id, path: input.path, ...(branch ? { branch } : {}) };
      const seeded = await seedRuleSet(input.requestId, input.name ?? manifest.owner, manifest, binding, source);
      return { created: seeded.created, body: { ...seeded.mutation, ruleSet: seeded.ruleSet, source } };
    },

    async exportRuleSet(ruleSet: string, body: unknown) {
      administer("export rule sets");
      const input = parseCatalog(exportRuleSetSchema, body);
      const summary = await rules.getRuleSet(ruleSet);
      const bound = boundRepository(summary);
      const document = await rules.exportDocument(summary.id);
      if (!document.revisionId) throw new CatalogError(409, "nothing_to_export", `${summary.name} has no revisions to export yet.`);
      const contentBytes = new TextEncoder().encode(document.content).byteLength;
      if (contentBytes > REGISTRY_MAX_BYTES) throw new CatalogError(409, "export_too_large", `${summary.name} exports to ${contentBytes} bytes; rules.json files are limited to 256 KiB.`);
      parseManifest(document.content, `${summary.name} @ ${document.revisionId}`, 409);
      const head = await viaGitHub(() => github().resolveHead(bound.repo, bound.branch));
      const current = await viaGitHub(() => github().read(bound.repo, head.commit, bound.path));
      if (current.status === "invalid") throw new CatalogError(409, "export_target_invalid", `${bound.repo.fullName}:${bound.path} on ${head.branch} cannot be replaced: ${current.reason}`);
      const location = { repository: bound.repo.fullName, path: bound.path, branch: head.branch };
      const notices: string[] = [];
      if (current.status === "found" && current.text === document.content && current.blobSha) {
        const recorded = await rules.recordExport(summary.id, { revisionId: document.revisionId, commit: head.commit, blobSha: current.blobSha, branch: head.branch });
        return { ruleSet: recorded, export: { ...location, revisionId: document.revisionId, commit: head.commit, blobSha: current.blobSha, written: false }, notices: [`${bound.path} on ${head.branch} already matches revision ${document.revisionId}; nothing was committed.`] };
      }
      const expectedBlobSha = current.status === "found" ? current.blobSha ?? null : null;
      if (current.status === "found" && !expectedBlobSha) throw new CatalogError(502, "github_unavailable", "GitHub did not report the current blob of the rules file; retry after the integration broker is updated.");
      const last = summary.export.lastExport;
      if (last && expectedBlobSha && last.blobSha !== expectedBlobSha) notices.push(`${bound.path} on ${head.branch} had changed in the repository since the last export; those changes were replaced. Import first to keep them.`);
      const message = input.message ?? `Update ${bound.path.split("/").at(-1)} from Bugspray (${summary.name} @ ${document.revisionId})`;
      const written = await viaGitHub(() => github().write(bound.repo, { branch: head.branch, path: bound.path, content: document.content, message, expectedBlobSha }));
      const recorded = await rules.recordExport(summary.id, { revisionId: document.revisionId, commit: written.commit, blobSha: written.blobSha, branch: head.branch });
      return { ruleSet: recorded, export: { ...location, revisionId: document.revisionId, ...written, written: true }, notices };
    },

    async exportStatus(ruleSet: string): Promise<RuleSetExportState> {
      const summary = await rules.getRuleSet(ruleSet);
      const state = summary.export;
      if (!summary.repository) return state;
      const checkedAt = new Date().toISOString();
      const unknown = (message: string, commit = "", blobSha: string | null = null): RuleSetExportState => ({ ...state, status: "unknown", repository: { commit, blobSha, checkedAt, message } });
      if (!access) return unknown("GitHub App access is not configured for this workspace, so the repository file cannot be checked.");
      const bound = boundRepository(summary);
      try {
        const head = await access.resolveHead(bound.repo, bound.branch);
        const blob = await access.read(bound.repo, head.commit, bound.path);
        if (blob.status === "invalid") return unknown(`${bound.path} on ${head.branch} cannot be read: ${blob.reason}`, head.commit);
        const blobSha = blob.status === "found" ? blob.blobSha ?? null : null;
        if (blob.status === "found" && !blobSha) return unknown("GitHub did not report the file's blob; the integration broker may need an update.", head.commit);
        const repository = { commit: head.commit, blobSha, checkedAt };
        const last = state.lastExport;
        const status: RuleSetExportState["status"] = !last ? "never_exported" : !blobSha ? "missing" : blobSha !== last.blobSha ? "repository_changed"
          : summary.headRevisionId !== last.revisionId ? "behind" : "in_sync";
        return { ...state, status, repository };
      } catch (error) {
        return unknown(error instanceof Error ? error.message : "GitHub could not be read.");
      }
    },

    /** Seeds rule sets and projects from the env fallback: every manifest is read and validated before any write. */
    async importEnvironment(body: unknown) {
      administer("import the environment configuration");
      const { requestId } = parseCatalog(importEnvironmentProjectsSchema, body);
      if (await rules.countProjects() > 0) throw new CatalogError(409, "projects_exist", "UI review projects already exist in the database; the environment configuration is no longer used.");
      const env = describeEnvironmentProjects(environment);
      if (!env.configured) throw new CatalogError(409, "environment_not_configured", "BUGSPRAY_UI_REVIEW_PROJECTS is not set, so there is nothing to import.");
      if (!env.parsed) throw new CatalogError(409, "environment_invalid", "BUGSPRAY_UI_REVIEW_PROJECTS does not match the UI review project schema; fix it before importing.");
      const notices: string[] = [];
      const sources = new Map<string, { binding: RuleSetRepository; source: ManifestSource; manifest: DesignRuleManifest }>();
      const plans: { key: string; sourceKeys: string[]; clefMinConfidence: number | null }[] = [];
      for (const project of env.parsed) {
        if (project.rules?.length) notices.push(`${project.id}: ${project.rules.length} hand-copied rule${project.rules.length === 1 ? "" : "s"} in the environment configuration ${project.rules.length === 1 ? "was" : "were"} not imported; add ${project.rules.length === 1 ? "it" : "them"} to a rule set if still needed.`);
        if (!project.manifests?.length) { notices.push(`${project.id} has no manifest sources and was not created.`); continue; }
        const sourceKeys: string[] = [];
        for (const manifest of project.manifests) {
          const repo = { id: manifest.repositoryId, fullName: manifest.repository };
          const commit = await commitFor(repo, manifest.commit);
          const key = `${repo.id}:${manifest.path}@${commit}`;
          if (!sources.has(key)) sources.set(key, { binding: { repository: repo.fullName, repositoryId: repo.id, path: manifest.path },
            source: { repository: repo.fullName, path: manifest.path, commit }, manifest: await readManifest(repo, commit, manifest.path) });
          sourceKeys.push(key);
        }
        plans.push({ key: project.id, sourceKeys, clefMinConfidence: project.clefMinConfidence ?? null });
      }
      const owners = new Map<string, string>();
      for (const [key, item] of sources) {
        const other = owners.get(item.manifest.owner);
        if (other) throw new CatalogError(409, "name_conflict", `Two manifest sources (${other} and ${key}) declare owner ${item.manifest.owner}; import one of them manually under another name.`);
        owners.set(item.manifest.owner, key);
      }
      const ruleSets = [];
      for (const [key, item] of sources) {
        const seeded = await seedRuleSet(await subRequestId(requestId, `set:${key}`), item.manifest.owner, item.manifest, item.binding, item.source);
        ruleSets.push({ id: seeded.ruleSet.id, name: seeded.ruleSet.name, source: item.source, revisionId: seeded.mutation.result.revisionId });
      }
      const projects = [];
      for (const plan of plans) {
        const created = await rules.createProject({ requestId: await subRequestId(requestId, `project:${plan.key}`), key: plan.key, name: plan.key,
          ruleSets: plan.sourceKeys.map(key => sources.get(key)!.manifest.owner), clefMinConfidence: plan.clefMinConfidence });
        projects.push(await rules.getProject(created.result.key));
      }
      return { projects, ruleSets, notices };
    }
  };
}

function boundRepository(summary: RuleSetSummary) {
  const repository = summary.repository;
  if (!repository) throw new CatalogError(409, "not_bound", `${summary.name} is not bound to a repository file. Set its repository first.`);
  return { repo: { id: repository.repositoryId, fullName: repository.repository }, path: repository.path, branch: repository.branch };
}

const sameBinding = (current: RuleSetRepository | null, wanted: RuleSetRepository) =>
  Boolean(current && current.repositoryId === wanted.repositoryId && current.path === wanted.path);

function parseManifest(text: string, label: string, status = 400): DesignRuleManifest {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new CatalogError(status, "manifest_invalid", `${label} is not valid JSON.`); }
  const parsed = designRuleManifestSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.slice(0, 8).map(issue => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
  throw new CatalogError(status, "manifest_invalid", `${label} does not match design rule manifest version 1. ${issues.join("; ")}`);
}

/** Deterministic per-step request IDs so one client retry ID replays every mutation it fanned out to. */
async function subRequestId(requestId: string, step: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${requestId}\u0000${step}`)));
  return `drr-${Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** GitHub errors carry `status`; 403/404/409 pass through with their message, everything else is a 502. */
async function viaGitHub<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (error) {
    if (error instanceof CatalogError) throw error;
    const status = Number((error as { status?: unknown }).status);
    const message = error instanceof Error ? error.message : "GitHub could not be reached.";
    if ([400, 403, 404, 409].includes(status)) throw new CatalogError(status, String((error as { code?: unknown }).code || (status === 404 ? "github_not_found" : status === 403 ? "github_forbidden" : status === 409 ? "github_conflict" : "github_invalid")), message);
    throw new CatalogError(502, "github_unavailable", message);
  }
}
