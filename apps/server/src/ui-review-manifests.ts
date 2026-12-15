import { designRuleManifestSchema, type DesignRuleManifest } from "../../shared/design-rules.js";
import type { UiReviewManifestRequest, UiReviewManifestSource, UiReviewProject } from "../../shared/ui-review.js";
import type { ProjectRuleSets } from "./design-rule-types.js";
import type { GitHubManifestBlob } from "./github-app.js";
import type { LoadedManifest } from "./design-rule-selection.js";

/** Reads one file at a full commit through the tenant's GitHub App installation (direct or brokered). */
export type ManifestReader = (repository: { id: number; fullName: string }, commit: string, path: string) => Promise<GitHubManifestBlob>;

export class UiReviewManifestError extends Error {}

// Commit-pinned reads are immutable, so an isolate-level cache is always correct; the cap bounds memory.
const cache = new Map<string, DesignRuleManifest>();
const CACHE_LIMIT = 32;

/** Environment-configured projects (BUGSPRAY_UI_REVIEW_PROJECTS): manifests are read at a pinned or supplied commit. */
export async function loadProjectManifests(project: UiReviewProject, requests: UiReviewManifestRequest[] = [], reader?: ManifestReader) {
  const sources = project.manifests ?? [];
  for (const request of requests) {
    if (!request.repository) {
      throw new UiReviewManifestError(`Project ${project.id} is configured by the BUGSPRAY_UI_REVIEW_PROJECTS fallback, which has no rule sets; name manifests[].repository instead of ruleSet.`);
    }
    if (!sources.some(source => sameRepository(source, request.repository!))) {
      throw new UiReviewManifestError(`${request.repository} is not a configured rule source for project ${project.id}. Configured: ${sources.map(source => source.repository).join(", ") || "none"}.`);
    }
  }
  const notices: string[] = [];
  const manifests: LoadedManifest[] = [];
  for (const source of sources) {
    const request = requests.find(item => item.repository && sameRepository(source, item.repository));
    if (request?.content !== undefined) {
      manifests.push({ repository: source.repository, path: source.path, commit: request.commit, provenance: "submitted",
        manifest: parseManifest(request.content, `${source.repository}:${source.path} (submitted)`) });
      notices.push(`Rules from ${source.repository} were submitted by the agent and are not verified against GitHub.`);
      continue;
    }
    const commit = request?.commit ?? source.commit;
    if (!commit) {
      throw new UiReviewManifestError(`Supply manifests[].commit for ${source.repository}: a full SHA already pushed to GitHub, such as the merge base of your branch with the default branch. Submit content instead when the manifest itself is uncommitted.`);
    }
    if (!reader) {
      throw new UiReviewManifestError(`This workspace has no GitHub App connection to read ${source.repository}. Submit the manifest content instead.`);
    }
    manifests.push({ repository: source.repository, path: source.path, commit, provenance: "github",
      manifest: await readPinned(source, commit, reader) });
  }
  return { manifests, notices };
}

type DatabaseRuleSet = ProjectRuleSets["ruleSets"][number];

/**
 * Database projects: each rule set in precedence order, with every rule's revision. A manifests[] entry replaces one
 * set for this request (a local experiment) when it names the set or the repository the set is bound to.
 */
export async function loadDatabaseManifests(loaded: ProjectRuleSets, requests: UiReviewManifestRequest[] = [], reader?: ManifestReader) {
  const { project, ruleSets } = loaded;
  const replacements = new Map<string, UiReviewManifestRequest>();
  for (const request of requests) {
    const ruleSet = matchRuleSet(project.key, ruleSets, request);
    if (replacements.has(ruleSet.id)) throw new UiReviewManifestError(`Two manifests[] entries replace rule set ${ruleSet.name}; list each rule set once.`);
    replacements.set(ruleSet.id, request);
  }
  const notices: string[] = [];
  const manifests: LoadedManifest[] = [];
  for (const ruleSet of ruleSets) {
    const identity = { id: ruleSet.id, name: ruleSet.name };
    const bound = ruleSet.repository;
    const base = { repository: bound?.repository ?? null, path: bound?.path ?? null, ruleSet: identity, headRevisionId: ruleSet.headRevisionId };
    const request = replacements.get(ruleSet.id);
    if (!request) {
      manifests.push({ ...base, ...(bound?.branch ? { branch: bound.branch } : {}), provenance: "database",
        revisionIds: Object.fromEntries(ruleSet.rules.map(({ rule, revisionId }) => [rule.id, revisionId])),
        references: Object.fromEntries(ruleSet.rules.map(({ rule, reference }) => [rule.id, reference])),
        manifest: { version: 1, owner: ruleSet.owner, rules: ruleSet.rules.map(({ rule }) => rule) } });
      continue;
    }
    if (request.content !== undefined) {
      manifests.push({ ...base, repository: base.repository ?? request.repository ?? null, commit: request.commit, provenance: "submitted",
        manifest: parseManifest(request.content, `Rule set ${ruleSet.name} (submitted)`) });
      notices.push(`Rule set ${ruleSet.name} was replaced for this request by submitted rules, which are not verified against GitHub or the workspace.`);
      continue;
    }
    if (!bound) {
      throw new UiReviewManifestError(`Rule set ${ruleSet.name} is not bound to a repository, so Bugspray cannot read it at a commit. Submit the manifest content instead.`);
    }
    if (!reader) {
      throw new UiReviewManifestError(`This workspace has no GitHub App connection to read ${bound.repository}. Submit the manifest content instead.`);
    }
    manifests.push({ ...base, commit: request.commit!, provenance: "github", manifest: await readPinned(bound, request.commit!, reader) });
    notices.push(`Rule set ${ruleSet.name} was replaced for this request by ${bound.repository}:${bound.path} at ${request.commit}.`);
  }
  return { manifests, notices };
}

function matchRuleSet(projectKey: string, ruleSets: DatabaseRuleSet[], request: UiReviewManifestRequest): DatabaseRuleSet {
  if (request.ruleSet) {
    const named = ruleSets.find(ruleSet => ruleSet.name === request.ruleSet);
    if (!named) {
      throw new UiReviewManifestError(`${request.ruleSet} is not a rule set of project ${projectKey}. Rule sets: ${ruleSets.map(ruleSet => ruleSet.name).join(", ") || "none"}.`);
    }
    if (request.repository && !(named.repository && sameRepository(named.repository, request.repository))) {
      throw new UiReviewManifestError(`Rule set ${named.name} is ${named.repository ? `bound to ${named.repository.repository}` : "not bound to a repository"}, not ${request.repository}. Omit repository or name the matching one.`);
    }
    return named;
  }
  const repository = request.repository!;
  const bound = ruleSets.filter(ruleSet => ruleSet.repository && sameRepository(ruleSet.repository, repository));
  if (bound.length > 1) {
    throw new UiReviewManifestError(`${repository} is bound to several rule sets of project ${projectKey} (${bound.map(ruleSet => ruleSet.name).join(", ")}); name the one to replace with ruleSet.`);
  }
  if (!bound.length) {
    const repositories = ruleSets.flatMap(ruleSet => ruleSet.repository ? [`${ruleSet.repository.repository} (${ruleSet.name})`] : []);
    throw new UiReviewManifestError(`${repository} is not bound to a rule set of project ${projectKey}. Bound repositories: ${repositories.join(", ") || "none"}. Name an unbound set with ruleSet.`);
  }
  return bound[0];
}

async function readPinned(source: Pick<UiReviewManifestSource, "repository" | "repositoryId" | "path">, commit: string, reader: ManifestReader) {
  const key = `${source.repositoryId}@${commit}:${source.path}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const blob = await reader({ id: source.repositoryId, fullName: source.repository }, commit, source.path);
  if (blob.status !== "found") {
    throw new UiReviewManifestError(`${source.repository}:${source.path} at ${commit} is ${blob.status}: ${blob.reason}`);
  }
  const manifest = parseManifest(blob.text, `${source.repository}:${source.path}@${commit}`);
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  cache.set(key, manifest);
  return manifest;
}

function parseManifest(text: string, label: string): DesignRuleManifest {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new UiReviewManifestError(`${label} is not valid JSON.`); }
  const parsed = designRuleManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 5).map(issue => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
    throw new UiReviewManifestError(`${label} does not match design rule manifest version 1. ${issues.join("; ")}`);
  }
  return parsed.data;
}

const sameRepository = (source: { repository: string }, repository: string) => source.repository.toLowerCase() === repository.toLowerCase();
