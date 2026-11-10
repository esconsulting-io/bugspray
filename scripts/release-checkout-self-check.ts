import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { assertReleaseCheckout } from "./release-checkout.js";

// Hooks/CI may export GIT_DIR etc.; never let the fixture touch the real repository.
for (const name of Object.keys(process.env)) if (name.startsWith("GIT_")) delete process.env[name];
const directory = mkdtempSync(path.join(tmpdir(), "bugspray-release-checkout-"));
const origin = path.join(directory, "origin.git");
const author = path.join(directory, "author");
const release = path.join(directory, "release");
const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", [
    "-c", "user.name=Release Check", "-c", "user.email=release-check@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "protocol.file.allow=always", ...args
  ], { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
const commit = (cwd: string, name: string) => {
  writeFileSync(path.join(cwd, name), `${name}\n`);
  git(cwd, "add", name);
  git(cwd, "commit", "-q", "-m", name);
  return git(cwd, "rev-parse", "HEAD");
};
try {
  git(directory, "init", "-q", "--bare", "-b", "main", origin);
  git(directory, "init", "-q", "-b", "main", author);
  git(author, "remote", "add", "origin", origin);
  const first = commit(author, "first");
  const second = commit(author, "second");
  git(author, "push", "-q", "origin", "main");
  git(directory, "clone", "-q", origin, release);

  // HEAD equal to origin/main.
  assert.equal(assertReleaseCheckout("Fixture releases", release), second);
  // main advanced after the canary: an already merged commit is still releasable.
  const third = commit(author, "third");
  git(author, "push", "-q", "origin", "main");
  assert.equal(assertReleaseCheckout("Fixture releases", release), second);
  // Detached HEAD at an older reviewed main commit; no branch-name requirement.
  git(release, "checkout", "-q", "--detach", first);
  assert.equal(assertReleaseCheckout("Fixture releases", release), first);
  // A commit that never reached main is rejected with the commit named.
  git(release, "checkout", "-q", "-b", "feature", third);
  const unmerged = commit(release, "unmerged");
  assert.throws(() => assertReleaseCheckout("Fixture releases", release),
    new RegExp(`Release commit ${unmerged} is not on origin/main; merge it first\\.`));
  // Dirty worktrees are rejected before any fetch.
  git(release, "checkout", "-q", "--detach", third);
  writeFileSync(path.join(release, "third"), "edited\n");
  assert.throws(() => assertReleaseCheckout("Fixture releases", release), /Fixture releases require a clean worktree\./);
  git(release, "checkout", "-q", "--", "third");
  writeFileSync(path.join(release, "untracked"), "new\n");
  assert.throws(() => assertReleaseCheckout("Fixture releases", release), /clean worktree/);
  rmSync(path.join(release, "untracked"));

  // actions/checkout-style shallow clone of an older main commit still resolves ancestry after the fetch.
  const shallow = path.join(directory, "shallow");
  git(directory, "init", "-q", "-b", "main", shallow);
  git(shallow, "remote", "add", "origin", `file://${origin}`);
  git(shallow, "fetch", "-q", "--depth", "1", "origin", second);
  git(shallow, "checkout", "-q", "--detach", "FETCH_HEAD");
  assert.equal(git(shallow, "rev-parse", "--is-shallow-repository"), "true");
  assert.equal(assertReleaseCheckout("Fixture releases", shallow), second);
  console.log("Release checkout self-check passed.");
} finally {
  rmSync(directory, { recursive: true, force: true });
}
