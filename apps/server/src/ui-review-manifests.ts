import { designRuleManifestSchema, type DesignRuleManifest, type ManifestRequest } from "../../shared/design-rules.js";
import type { UiReviewManifestSource, UiReviewProject } from "../../shared/ui-review.js";
import type { GitHubManifestBlob } from "./github-app.js";
import type { LoadedManifest } from "./design-rule-selection.js";

/** Reads one file at a full commit through the tenant's GitHub App installation (direct or brokered). */
export type ManifestReader = (repository: { id: number; fullName: string }, commit: string, path: string) => Promise<GitHubManifestBlob>;

export class UiReviewManifestError extends Error {}

// Commit-pinned reads are immutable, so an isolate-level cache is always correct; the cap bounds memory.
const cache = new Map<string, DesignRuleManifest>();
const CACHE_LIMIT = 32;

export async function loadProjectManifests(project: UiReviewProject, requests: ManifestRequest[] = [], reader?: ManifestReader) {
  const sources = project.manifests ?? [];
  for (const request of requests) {
    if (!sources.some(source => sameRepository(source, request.repository))) {
      throw new UiReviewManifestError(`${request.repository} is not a configured rule source for project ${project.id}. Configured: ${sources.map(source => source.repository).join(", ") || "none"}.`);
    }
  }
  const notices: string[] = [];
  const manifests: LoadedManifest[] = [];
  for (const source of sources) {
    const request = requests.find(item => sameRepository(source, item.repository));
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

async function readPinned(source: UiReviewManifestSource, commit: string, reader: ManifestReader) {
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

const sameRepository = (source: UiReviewManifestSource, repository: string) => source.repository.toLowerCase() === repository.toLowerCase();
