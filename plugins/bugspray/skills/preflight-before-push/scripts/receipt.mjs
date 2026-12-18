import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { parseArgs } from "node:util";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const validText = value => typeof value === "string" && value.trim().length > 0;

function runPreflight(runFull) {
  const output = ".preflight/result.json";
  if (existsSync(".preflight")) assert(lstatSync(".preflight").isDirectory(), "Invalid output directory");
  // AgentFlow unlinks old results under its lock and publishes by rename.
  // Hold the previous inode open so a successful no-op cannot replay it.
  if (existsSync(output)) assert(lstatSync(output).isFile(), "Invalid previous result");
  const previous = existsSync(output) ? openSync(output, "r") : undefined;
  try {
    execFileSync("make", runFull ? ["preflight", "FULL=1"] : ["preflight"], {
      stdio: ["ignore", 2, 2], env: { ...process.env, FULL: "", MAKEFLAGS: "", GNUMAKEFLAGS: "" }
    });
    assert(lstatSync(".preflight").isDirectory(), "Invalid output directory");
    const current = lstatSync(output);
    assert(current.isFile() && (previous === undefined || current.ino !== fstatSync(previous).ino),
      "Missing fresh result");
    return JSON.parse(readFileSync(output, "utf8"));
  } finally {
    if (previous !== undefined) closeSync(previous);
  }
}

function receipt() {
  const { values: { repository, head, base, pr, full, pilot, "reviewed-tree": reviewed } } = parseArgs({ options: {
    repository: { type: "string" }, head: { type: "string" }, base: { type: "string" },
    pilot: { type: "boolean" }, "reviewed-tree": { type: "string" },
    pr: { type: "string" }, full: { type: "boolean" }
  } });
  const path = ".bugspray/preflight.json";
  if (!pilot || !existsSync(path)) return;
  const policy = JSON.parse(readFileSync(path, "utf8"));
  if (policy.enabled === false || policy.enabled === undefined) return;
  assert(policy.enabled === true, "Invalid enabled flag");
  assert(repository && head && base, "Provide --repository owner/repo --head owner/repo --base branch");
  assert.equal(repository.toLowerCase(), head.toLowerCase(), "Forks require normal CI");
  if (pr !== undefined) assert(/^[1-9]\d*$/.test(pr) && Number.isSafeInteger(Number(pr)), "Invalid PR number");
  assert(!git("status", "--porcelain", "--untracked-files=all"), "Uncommitted changes");

  assert.equal(base, "main", "AgentFlow requires main");
  const ref = "origin/main";
  assert.deepEqual(policy, JSON.parse(git("show", ref + ":" + path)), "Policy differs from main");
  assert.equal(policy.command, "make preflight", "Unsupported command");
  assert.equal(policy.manifestPath, "ci/checks.toml", "Unsupported manifest");
  assert(Array.isArray(policy.eligibleChecks) && policy.eligibleChecks.length
    && policy.eligibleChecks.every(validText) && new Set(policy.eligibleChecks).size === policy.eligibleChecks.length,
    "Invalid preflight policy");
  const tree = git("merge-tree", "--write-tree", ref, "HEAD");
  assert.equal(reviewed, tree, "Review the merged tree before execution");
  // Make reads the working copy before the runner prepares its merge.
  assert(!git("diff", "--name-only", ref, "HEAD", "--", "GNUmakefile", "makefile", "Makefile",
    "scripts/preflight*.py", policy.manifestPath), "Runner or commands differ from main, use hosted CI");
  const paths = git("diff", "--no-renames", "--name-only", "-z", ref, tree).split("\0");
  const sensitive = paths.some(path => /^(?:ci|migrations|\.github)\/|\.(?:sql|ya?ml)$|^(?:uv\.lock|pyproject\.toml)$/i.test(path));
  const runFull = !pr || full || sensitive;
  const result = runPreflight(runFull);
  assert(!git("status", "--porcelain", "--untracked-files=all"), "Uncommitted changes");
  assert(result.version === 1, "Expected AgentFlow preflight v1");
  assert.equal(result.full, runFull, runFull ? "Full preflight required" : "Expected scoped result");
  assert.equal(result.manifest, policy.manifestPath, "Wrong manifest");
  assert.equal(result.base_branch, ref, "Wrong base branch");
  assert.equal(result.head_commit, git("rev-parse", "HEAD"), "HEAD changed");
  assert.equal(result.head_tree, git("rev-parse", "HEAD^{tree}"), "Wrong HEAD tree");
  assert.equal(result.base_commit, git("rev-parse", "--verify", ref), "Base changed");
  assert.equal(tree, git("merge-tree", "--write-tree", ref, "HEAD"), "Reviewed tree changed");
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
  if (!runFull) return; // Scoped results never submit, even with every eligible name.
  assert(!names.has("changed"), "Changed tests cannot certify a full run");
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
  const input = receipt();
  if (input) console.log(JSON.stringify(input));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
