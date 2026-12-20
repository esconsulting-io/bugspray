import { checkAgentFlow } from "./agentflow-preflight-pilot.js";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerPreflightTools } from "../apps/server/src/preflight-mcp.js";
import { createPreflightReceipts } from "../apps/server/src/preflight-receipts.js";
import { createSqliteSuiteRegistryStore } from "../apps/server/src/suite-registry-sqlite.js";

const script = resolve("plugins/bugspray/skills/preflight-before-push/scripts/receipt.mjs");
const cwd = mkdtempSync(join(tmpdir(), "preflight-skill-"));
const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const write = (path: string, data: string) => writeFileSync(join(cwd, path), data);
const hash = (data: string) => createHash("sha256").update(data).digest("hex");
const repository = "acme/widgets";
const config = { enabled: true, manifestPath: "ci/checks.toml", command: "make preflight", eligibleChecks: ["lock"] };
const db = new DatabaseSync(":memory:");
const server = new McpServer({ name: "test", version: "1" });
const client = new Client({ name: "test", version: "1" });

try {
  git("init", "-q", "-b", "main");
  for (const dir of [".bugspray", ".preflight", "ci"]) mkdirSync(join(cwd, dir));
  write(".gitignore", ".preflight/\n.bugspray/\n");
  write("Makefile", `preflight:
\t@echo "$(FULL)" >> .preflight/calls
\t@test ! -f .preflight/cancel
\t@if test -f .preflight/next; then mv .preflight/next .preflight/result.json; fi
`);
  write(".preflight/calls", "");
  write(".bugspray/preflight.json", JSON.stringify(config));
  git("add", "-f", ".bugspray/preflight.json");
  write(config.manifestPath, "version = 1");
  write("uv.lock", "lock");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "Base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const check = { name: "lock", command: "cat uv.lock\n", exit_code: 0, duration_seconds: 1.234, log_sha256: hash("lock") };
  const result = {
    version: 1, passed: true, full: true, head_commit: git("rev-parse", "HEAD"), head_tree: git("rev-parse", "HEAD^{tree}"),
    base_branch: "origin/main", base_commit: git("rev-parse", "origin/main"), merged_tree: git("merge-tree", "--write-tree", "origin/main", "HEAD"),
    manifest: config.manifestPath, manifest_sha256: hash("version = 1"), uv_lock_sha256: hash("lock"),
    versions: { python: "3.11", uv: "uv 1", postgres: null, redis: "7" }, checks: [check], coverage: ".preflight/lcov.info"
  };
  const lcov = "SF:example.py\nDA:1,1\nend_of_record\n";
  write(result.coverage, lcov);
  const policy = ".bugspray/preflight.json";
  const calls = () => readFileSync(join(cwd, ".preflight/calls"), "utf8");
  function invoke(flags: string[]) {
    return spawnSync(process.execPath, [script, "--repository", repository, "--head", repository,
      "--base", "main", "--reviewed-tree", result.merged_tree, ...flags], { cwd, encoding: "utf8" });
  }
  function skip(flags = ["--pilot"]) {
    const run = invoke(flags);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "");
    assert.equal(calls(), "");
  }
  rmSync(join(cwd, policy));
  skip();
  for (const enabled of [false, undefined]) {
    write(policy, JSON.stringify({ ...config, enabled }));
    skip();
  }
  write(policy, JSON.stringify(config));
  skip([]);
  write(".preflight/result.json", JSON.stringify(result));
  skip([]); // An ordinary session already ran verification.
  write(policy, JSON.stringify({ ...config, command: "make other" }));
  assert.equal(invoke(["--pilot"]).status, 1);
  assert.equal(calls(), "");
  write(policy, JSON.stringify(config));
  function map(overrides = {}, refusal?: RegExp, flags = ["--pr", "17", "--full"]) {
    write(".preflight/next", JSON.stringify({ ...result, ...overrides }));
    const before = calls();
    const run = invoke(["--pilot", ...flags]);
    assert.equal(calls(), before + "1\n");
    if (refusal) {
      assert.equal(run.status, 1);
      assert.equal(run.stdout, "");
      assert.match(run.stderr, refusal);
      return;
    }
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  }
  const stale = invoke(["--pilot"]);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /Missing fresh result/);
  assert.equal(stale.stdout, "");
  assert.equal(map({}, undefined, []).pullRequestNumber, undefined);
  write(".preflight/next", JSON.stringify({ ...result, full: false }));
  const scoped = invoke(["--pilot", "--pr", "17"]);
  assert.equal(scoped.status, 0, scoped.stderr);
  assert.equal(scoped.stdout, "");
  assert.equal(calls(), "1\n1\n\n");
  write(".preflight/cancel", "");
  map({}, /Command failed/);
  rmSync(join(cwd, ".preflight/cancel"));
  map({ base_commit: "0".repeat(40) }, /Base changed/);
  map({ manifest_sha256: hash("old") }, /Manifest digest/);
  map({ passed: false }, /did not pass/);
  map({ checks: [check, { ...check, name: "changed" }] }, /Changed tests/);
  map({ full: false }, /Full preflight/);
  map({ merged_tree: "0".repeat(40) }, /Merged tree/);
  map({ uv_lock_sha256: hash("old") }, /Lockfile digest/);
  map({ versions: undefined }, /Missing tool/);
  map({ checks: [check, check] }, /duplicate/);
  map({ checks: [{ ...check, exit_code: 1 }] }, /lock/);
  map({ checks: [{ ...check, command: undefined }] }, /command/);
  map({ checks: [{ ...check, name: "other" }] }, /Missing checks: lock/);
  map({ coverage: "../secret" }, /coverage path/);
  assert.equal(map({ coverage: null }).lcov, undefined);
  const input = map();
  write("dirty", "untracked");
  assert.match(invoke(["--pilot"]).stderr, /Uncommitted/);

  rmSync(join(cwd, "dirty"));
  const before = calls();
  write("Makefile", "preflight:\n\t@echo untrusted >> .preflight/calls\n");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qam", "Change runner");
  const branch = spawnSync(process.execPath, [script, "--pilot", "--repository", repository, "--head", repository,
    "--base", "main", "--reviewed-tree", git("rev-parse", "HEAD^{tree}")], { cwd, encoding: "utf8" });
  assert.equal(branch.status, 1);
  assert.match(branch.stderr, /commands differ/);
  assert.equal(calls(), before);

  for (const migration of ["0007_tenant_memberships", "0074_preflight_receipts", "0076_preflight_drift"]) {
    db.exec(readFileSync("migrations/" + migration + ".sql", "utf8"));
  }
  db.exec("INSERT INTO tenant_memberships VALUES ('dev@example.org','reviewer','today','today')");
  db.exec("INSERT INTO preflight_members VALUES ('test','dev@example.org',42)");
  const receipts = createPreflightReceipts({
    store: createSqliteSuiteRegistryStore(db), workspaceId: "test",
    access: async repo => repo === repository ? { config, async writer(id, pr) {
      assert.equal(id, 42);
      assert.ok(pr === 17 || pr === undefined);
      return { status: "writer", login: "dev" };
    } } : null
  });
  registerPreflightTools(server, { receipts, actor: { id: "dev", email: "dev@example.org", name: "Dev", role: "reviewer" } });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  const key = { mergedTreeSha: result.merged_tree, manifestDigest: result.manifest_sha256 };
  config.eligibleChecks = ["unit", "integration"];
  for (const names of [["changed"], ["unit"], ["integration"], ["stack-suites", "other-suites"]]) {
    const checks = names.map(name => ({ ...input.checks[0], name }));
    const refused = await client.callTool({ name: "submit_preflight_receipt", arguments: { ...input, checks } });
    assert.ok(refused.isError);
    assert.equal(await receipts.lookup(repository, key), null);
  }
  config.eligibleChecks = ["lock"];
  const saved = await client.callTool({ name: "submit_preflight_receipt", arguments: input });
  assert.ok(!saved.isError, JSON.stringify(saved.content));
  assert.deepEqual(saved.structuredContent?.coveredChecks, ["lock"]);
  const receipt = await receipts.lookup(repository, key);
  assert.ok(receipt);
  for (const key of [
    { mergedTreeSha: "0".repeat(40), manifestDigest: result.manifest_sha256 },
    { mergedTreeSha: result.merged_tree, manifestDigest: hash("new manifest") }
  ]) assert.equal(await receipts.lookup(repository, key), null);
  for (const name of ["test / unit", "test / integration", "stack-example"]) {
    config.eligibleChecks = [name];
    assert.equal(await receipts.lookup(repository, key), null);
  }
  config.eligibleChecks = ["lock"];
  assert.equal(receipt.id, saved.structuredContent?.id);
  assert.deepEqual(receipt.checks, [{ name: "lock", commandDigest: hash(check.command), exitCode: 0, durationMs: 1234, logDigest: check.log_sha256 }]);
  assert.deepEqual(receipt.toolVersions, { python: "3.11", uv: "uv 1" });
  assert.deepEqual(receipt.serviceVersions, { redis: "7" });
  assert.equal(receipt.lcov, lcov);
  if (process.env.AGENTFLOW_CHECKOUT) {
    config.eligibleChecks = ["lock", "migration-lock"];
    await checkAgentFlow(process.env.AGENTFLOW_CHECKOUT, script, repository, async args => {
      const key = { mergedTreeSha: String(args.mergedTreeSha), manifestDigest: String(args.manifestDigest) };
      assert.equal(await receipts.lookup(repository, key), null);
      const start = performance.now();
      const saved = await client.callTool({ name: "submit_preflight_receipt", arguments: args });
      const duration = performance.now() - start;
      assert.ok(!saved.isError, JSON.stringify(saved.content));
      assert.deepEqual(saved.structuredContent?.coveredChecks, config.eligibleChecks);
      assert.equal((await receipts.lookup(repository, key))?.id, saved.structuredContent?.id);
      return duration;
    });
  }
  console.log("Preflight skill mapping and MCP receipt round trip passed");
} finally {
  await client.close();
  await server.close();
  db.close();
  rmSync(cwd, { recursive: true, force: true });
}
