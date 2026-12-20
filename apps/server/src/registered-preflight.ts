import { z } from "zod";
import { PREFLIGHT_CONFIG_PATH, preflightConfigSchema, preflightKeySchema, preflightReceiptSchema } from "../../shared/preflight.js";
import type { SuiteCiRequest } from "../../shared/suite-ci.js";
import { getGitHubBranchHead, getGitHubManifestBlob, type GitHubAppConfig, type GitHubRepositoryRef } from "./github-app.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import type { GitHubRepositoryClient } from "./github-suite-actions.js";
import { registryDigest } from "./suite-registry.js";

export const suitePreflightSchema = preflightReceiptSchema.pick({
  id: true, recordedAt: true, mergedTreeSha: true, manifestDigest: true, manifestPath: true, githubUserId: true
}).extend({ githubLogin: z.string().regex(/^[a-zA-Z0-9-]{1,39}$/) });
export type SuitePreflight = z.infer<typeof suitePreflightSchema>;
export const suiteKeySchema = preflightKeySchema.extend({
  manifestPath: preflightConfigSchema.shape.manifestPath, maxAgeHours: z.number().positive()
});

// Reconstruct the key from GitHub on both lookup and publication. Only default-branch
// policy grants eligibility. Hash the raw checks manifest in the merge, not suites.json.
export async function registeredPreflightKey(config: GitHubAppConfig, installation: number, repo: GitHubRepositoryRef,
  client: GitHubRepositoryClient, request: SuiteCiRequest) {
  if (request.identity.scope.repository !== repo.fullName.toLowerCase()) return null;
  const { commit } = await getGitHubBranchHead(config, installation, repo);
  const file = await getGitHubManifestBlob(config, installation, repo, commit, PREFLIGHT_CONFIG_PATH);
  if (file.status !== "found") return null;
  const policy = preflightConfigSchema.parse(JSON.parse(file.text));
  if (!policy.enabled || !request.selectedSuiteIds.every(id => request.suiteIds.includes(id) && policy.eligibleChecks.includes(id))) return null;

  const { baseCommit, headCommit } = request.identity.candidate;
  const sha = z.string().regex(/^[a-f0-9]{40}$/);
  const pr = z.object({
    number: z.literal(request.pullRequestNumber), state: z.literal("open"), draft: z.literal(false),
    head: z.object({ sha: z.literal(headCommit), repo: z.object({ id: z.literal(repo.id) }) }),
    base: z.object({ sha: z.literal(baseCommit), repo: z.object({ id: z.literal(repo.id) }) }),
    merge_commit_sha: sha
  }).safeParse(await client.json(`/pulls/${request.pullRequestNumber}`));
  if (!pr.success) return null;
  const merge = z.object({
    sha: z.literal(pr.data.merge_commit_sha), tree: z.object({ sha }),
    parents: z.tuple([z.object({ sha: z.literal(baseCommit) }), z.object({ sha: z.literal(headCommit) })])
  }).safeParse(await client.json(`/git/commits/${pr.data.merge_commit_sha}`));
  if (!merge.success) return null;
  const manifest = await getGitHubManifestBlob(config, installation, repo, merge.data.sha, policy.manifestPath);
  if (manifest.status !== "found") return null;
  return { mergedTreeSha: merge.data.tree.sha, manifestDigest: await registryDigest(manifest.text),
    manifestPath: policy.manifestPath, maxAgeHours: policy.maxAgeHours };
}

// The broker has no tenant database. Confirm the exact decision via a signed
// callback to the tenant's registered origin before using its GitHub credentials.
export async function confirmSuitePreflight(store: SuiteRegistryStore, claims: unknown) {
  const digest = z.string().regex(/^[a-f0-9]{64}$/);
  const { requestId, policyDigest, receipt } = z.object({
    requestId: digest, policyDigest: digest, receipt: suitePreflightSchema
  }).parse(claims);
  const [row] = await store.all(`SELECT d.preflight_json FROM suite_ci_deliveries d
    JOIN automatic_pr_work w USING (workspace_id, repository, product_id, pull_request_number, request_id)
    WHERE d.request_id=? AND w.policy_digest=? AND d.delivery_status='satisfied_by_receipt'
      AND w.state IN ('dispatching','passed')`, [requestId, policyDigest]);
  return !!row && JSON.stringify(suitePreflightSchema.parse(JSON.parse(String(row.preflight_json)))) === JSON.stringify(receipt);
}
