import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Optional sibling checkout. Never execute its current branch or write into it.
export async function checkAgentFlow(source: string, script: string, repository: string,
  submit: (input: Record<string, unknown>) => Promise<number>) {
  const cwd = mkdtempSync(join(tmpdir(), "agentflow-pilot-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const read = (path: string) => readFileSync(join(cwd, path), "utf8");
  const write = (path: string, text: string) => writeFileSync(join(cwd, path), text);
  function commit() {
    git("add", ".");
    git("-c", "user.name=Pilot", "-c", "user.email=test@example.org", "commit", "-qm", "Local fixture");
  }
  function invoke(...args: string[]) {
    const tree = git("merge-tree", "--write-tree", "origin/main", "HEAD");
    return spawnSync(process.execPath, [script, "--repository", repository, "--head", repository,
      "--base", "main", "--reviewed-tree", tree, ...args],
    { cwd, encoding: "utf8", env: { ...process.env, PREFLIGHT_PROFILE: "1" } });
  }
  try {
    git("clone", "-q", "--no-checkout", "--local", source, ".");
    git("checkout", "-q", "--detach", "64f6ae001e744631352a1faaf0ee3a0e41019c92");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    assert.equal(git("status", "--porcelain"), "");
    assert.doesNotMatch(git("ls-files", "*SKILL.md").split("\n").map(read).join("\n"), /make preflight|scripts\/preflight\.py/);
    // Exercise the same fail-closed entry point as the composite action. No
    // credentials, network or real member required. A miss runs hosted jobs.
    for (const event of ["pull_request", "push"]) {
      const lookup = spawnSync("python3", ["-I", "scripts/preflight_receipt.py"], { cwd,
        env: { PATH: process.env.PATH, GITHUB_EVENT_NAME: event, GITHUB_REPOSITORY: repository,
          HEAD_REPOSITORY: repository, CHECK_NAMES: "test / unit\ntest / integration",
          WORKSPACE_ORIGIN: "", OIDC_AUDIENCE: "bugspray-preflight" } });
      assert.equal(lookup.status, 1);
      assert.equal(lookup.stderr.toString(), "");
    }
    const policy = ".bugspray/preflight.json";
    function skip(...args: string[]) {
      const run = invoke(...args);
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.stdout + run.stderr, "");
    }
    skip("--pilot");
    write(policy, '{"enabled":false}');
    skip("--pilot");
    write(policy, JSON.stringify({ enabled: true, command: "make preflight",
      manifestPath: "ci/checks.toml", eligibleChecks: ["lock", "migration-lock"] }));
    // Keep the pinned commands and scope rules verbatim. Both host checks
    // run without service setup. Docs select only the always-on migration check.
    const manifest = read("ci/checks.toml");
    function section(start: string, end: string) {
      const from = manifest.indexOf(start);
      const to = manifest.indexOf(end, from + start.length);
      assert(from >= 0 && to > from);
      return manifest.slice(from, to);
    }
    write("ci/checks.toml", "version = 1\nsetup = []\n" +
      section("[scope.code]", "[scope.quickstart]") +
      section('[[checks]]\nname = "lock"', "[[checks]]") +
      section('[[checks]]\nname = "migration-lock"', "[[checks]]") +
      section("[changed]", "[[checks]]"));
    commit();
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    skip();
    for (const [file, flags] of [
      ["pilot.md", []], ["migrations/pilot.sql", ["--pr", "17"]],
      ["docs/pilot.md", ["--pr", "17"]], ["migrations/versions.lock", ["--pr", "17", "--full"]]
    ] as const) {
      git("checkout", "-q", "--detach", "origin/main");
      write(file, "local pilot\n");
      commit();
      const start = performance.now();
      const run = invoke("--pilot", ...flags);
      const ran = performance.now();
      const scoped = file.startsWith("docs/");
      const failure = file === "migrations/versions.lock";
      assert.equal(run.status, failure ? 1 : 0, run.stderr);
      const result = JSON.parse(read(".preflight/result.json"));
      assert.equal(result.full, !scoped);
      assert.equal(result.passed, !failure);
      assert.equal(result.head_commit, git("rev-parse", "HEAD"));
      assert.deepEqual(run.stderr.match(/^Running .+$/gm), scoped ? ["Running migration-lock"] : ["Running lock", "Running migration-lock"]);
      let submitMs = 0;
      if (failure || scoped) {
        assert.equal(run.stdout, "");
      } else {
        submitMs = await submit(JSON.parse(run.stdout));
      }
      const end = performance.now();
      const spans = read(".preflight/spans.jsonl").trim().split("\n").map(line => JSON.parse(line));
      const checkout = spans.find(row => row.phase === "checkout");
      const prep = (checkout.end - checkout.start) * 1000;
      const checks = spans.filter(row => row.phase === "check");
      const execution = (checks.at(-1).end - checks[0].start) * 1000;
      console.log(file, { checkoutMs: Math.round(prep), checksMs: Math.round(execution),
        overheadMs: Math.round(ran - start - prep - execution),
        submitMs: Number(submitMs.toFixed(2)), totalMs: Math.round(end - start) });
      skip(); // Ordinary session with a previous result, including a failure.
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
