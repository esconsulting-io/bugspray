import { spawnSync } from "node:child_process";
import { repositoryRoot } from "./operations-paths.js";
import { cleanSensitiveEnvironment } from "./sensitive-environment.js";

// A release may run any reviewed commit already merged to main (detached HEAD is fine); later merges
// between canary and production do not invalidate it. Canary/production identity is enforced separately.
export function assertReleaseCheckout(label = "Releases", cwd = repositoryRoot) {
  if (git(cwd, ["status", "--porcelain"]).stdout.trim()) throw new Error(`${label} require a clean worktree.`);
  const sha = currentReleaseSha(cwd);
  // Explicit refspec: do not depend on the clone's remote.origin.fetch configuration.
  git(cwd, ["fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
  const ancestor = git(cwd, ["merge-base", "--is-ancestor", sha, "refs/remotes/origin/main"], true);
  if (ancestor.status === 1) throw new Error(`Release commit ${sha} is not on origin/main; merge it first.`);
  if (ancestor.status !== 0) {
    throw new Error(`Could not confirm ${sha} is on origin/main (shallow or incomplete history?): ${ancestor.stderr.trim()}`);
  }
  return sha;
}

export function currentReleaseSha(cwd = repositoryRoot) {
  const sha = git(cwd, ["rev-parse", "HEAD"]).stdout.trim();
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("Could not determine the current Git release SHA.");
  return sha;
}

function git(cwd: string, args: string[], allowFailure = false) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: cleanSensitiveEnvironment() });
  if (result.error) throw result.error;
  if (!allowFailure && result.status !== 0) throw new Error(result.stderr.trim() || `git ${args.join(" ")} failed.`);
  return result;
}
