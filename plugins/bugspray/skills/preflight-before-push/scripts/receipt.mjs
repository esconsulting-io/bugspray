import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { parseArgs } from "node:util";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const validText = value => typeof value === "string" && value.trim().length > 0;

function receipt() {
  const { values: { repository, head, base, pr, full } } = parseArgs({ options: {
    repository: { type: "string" }, head: { type: "string" }, base: { type: "string" },
    pr: { type: "string" }, full: { type: "boolean" }
  } });
  assert(repository && head && base, "Provide --repository owner/repo --head owner/repo --base branch");
  assert.equal(repository.toLowerCase(), head.toLowerCase(), "Forks require normal CI");
  if (pr !== undefined) assert(/^[1-9]\d*$/.test(pr) && Number.isSafeInteger(Number(pr)), "Invalid PR number");
  assert(!git("status", "--porcelain", "--untracked-files=all"), "Uncommitted changes");

  const policy = JSON.parse(readFileSync(".bugspray/preflight.json", "utf8"));
  assert(policy.enabled === true, "Receipts disabled");
  assert(validText(policy.command) && validText(policy.manifestPath) && Array.isArray(policy.eligibleChecks)
    && policy.eligibleChecks.every(validText) && new Set(policy.eligibleChecks).size === policy.eligibleChecks.length,
    "Invalid preflight policy");
  assert(lstatSync(".preflight").isDirectory(), "Expected a local .preflight directory");
  const result = JSON.parse(readFileSync(".preflight/result.json", "utf8"));
  assert(result.version === 1 && typeof result.full === "boolean", "Expected AgentFlow preflight v1");
  if (full) assert(result.full, "Full preflight required");
  assert.equal(result.manifest, policy.manifestPath, "Wrong manifest");
  const ref = "origin/" + base;
  assert.equal(result.base_branch, ref, "Wrong base branch");
  assert.equal(result.head_commit, git("rev-parse", "HEAD"), "HEAD changed");
  assert.equal(result.head_tree, git("rev-parse", "HEAD^{tree}"), "Wrong HEAD tree");
  assert.equal(result.base_commit, git("rev-parse", "--verify", ref), "Base changed");
  const tree = git("merge-tree", "--write-tree", ref, "HEAD");
  assert.equal(result.merged_tree, tree, "Merged tree changed");
  const digest = path => sha256(execFileSync("git", ["cat-file", "blob", tree + ":" + path], { maxBuffer: 32 << 20 }));
  assert.equal(result.manifest_sha256, digest(result.manifest), "Manifest digest mismatch");
  assert.equal(result.uv_lock_sha256, digest("uv.lock"), "Lockfile digest mismatch");

  assert(Array.isArray(result.checks) && result.checks.length, "Missing checks");
  const names = new Set();
  const checks = result.checks.map(({ name, command, exit_code, duration_seconds, log_sha256 }) => {
    assert(validText(name) && !names.has(name), "Missing or duplicate check name");
    names.add(name);
    assert(exit_code === 0, "Failed or missing exit code for " + name);
    assert(validText(command) && Number.isFinite(duration_seconds) && duration_seconds >= 0
      && typeof log_sha256 === "string" && /^[a-f0-9]{64}$/.test(log_sha256), "Invalid command, duration or log digest for " + name);
    return { name, commandDigest: sha256(command), exitCode: exit_code,
      durationMs: Math.round(duration_seconds * 1000), logDigest: log_sha256 };
  });
  assert(result.passed === true, "Preflight did not pass");
  const missing = policy.eligibleChecks.filter(name => !names.has(name));
  assert(!missing.length, "Rerun full preflight. Missing checks: " + missing.join(", "));

  assert(result.versions && typeof result.versions === "object", "Missing tool and service versions");
  const { python, uv, postgres, redis } = result.versions;
  assert(validText(python) && validText(uv), "Missing python or uv version");
  const serviceVersions = {};
  for (const [name, version] of Object.entries({ postgres, redis })) {
    if (version === null) continue; // AgentFlow did not start this service.
    assert(validText(version), "Missing version field for " + name);
    serviceVersions[name] = version;
  }
  let lcov;
  if (result.coverage !== null) {
    const path = ".preflight/lcov.info";
    assert.equal(result.coverage, path, "Invalid coverage path");
    const stats = lstatSync(path);
    assert(stats.isFile(), "Expected a regular coverage file");
    assert(stats.size <= 16 * 1024 * 1024, "Coverage exceeds 16 MiB");
    lcov = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
  }
  return { repository, headRepository: head, pullRequestNumber: pr && Number(pr),
    headSha: result.head_commit, headTreeSha: result.head_tree, baseBranch: base, baseSha: result.base_commit,
    mergedTreeSha: tree, manifestPath: result.manifest, manifestDigest: result.manifest_sha256,
    lockfileDigest: result.uv_lock_sha256, toolVersions: { python, uv }, serviceVersions, checks, lcov };
}

try {
  console.log(JSON.stringify(receipt()));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
