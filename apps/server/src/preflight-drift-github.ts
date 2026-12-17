import { z } from "zod";
import { githubRepositoryClient } from "./github-suite-actions.js";
import type { GitHubAppConfig, GitHubRepositoryRef } from "./github-app.js";

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const positive = z.int().positive();
export const driftRun = z.object({ head_sha: sha, id: positive, run_attempt: positive });
const pull = z.object({ number: positive, merged_at: z.string().nullable(), merge_commit_sha: sha.nullable(),
  head: z.object({ sha }), base: z.object({ repo: z.object({ id: positive }) }) });
const step = z.object({ name: z.string(), conclusion: z.string().nullable() });
const job = step.extend({ steps: z.array(step).default([]), labels: z.array(z.string()).default([]) });
const versions = z.record(z.string().min(1).max(100), z.string().max(200));
const snapshot = z.object({ toolVersions: versions, serviceVersions: versions });

// Actions exposes runner labels and step names, but no installed-package inventory.
function reportedVersions(steps: z.infer<typeof step>[]) {
  const prefix = "Bugspray versions ";
  for (const item of steps) {
    if (!item.name.startsWith(prefix)) continue;
    try { return snapshot.parse(JSON.parse(item.name.slice(prefix.length))); }
    catch { console.warn("Invalid Bugspray versions step"); }
  }
  return null;
}

export async function readDriftRun(config: GitHubAppConfig, installation: number, repo: GitHubRepositoryRef, raw: unknown) {
  const run = driftRun.parse(raw);
  const client = await githubRepositoryClient(config, installation, repo, { actions: "read", pull_requests: "read", contents: "read" }, AbortSignal.timeout(20000));
  const pulls = z.array(pull).parse(await client.json(`/commits/${run.head_sha}/pulls?per_page=100`, 4 << 20));
  const merged = pulls.filter(p => p.merged_at && p.merge_commit_sha === run.head_sha && p.base.repo.id === repo.id);
  if (merged.length !== 1) return { pr: null };
  const failures = [];
  for (let page = 1; ; page++) {
    const path = `/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100&page=${page}`;
    const result = z.object({ jobs: z.array(job), total_count: z.int().nonnegative() }).parse(await client.json(path, 8 << 20));
    for (const j of result.jobs) {
      if (j.conclusion !== "failure") continue;
      failures.push({ name: j.name, step: j.steps.find(s => s.conclusion === "failure")?.name ?? "unknown",
        labels: j.labels, versions: reportedVersions(j.steps) });
    }
    if (page * 100 >= result.total_count) break;
  }
  return { pr: merged[0].number, head: merged[0].head.sha, failures };
}
