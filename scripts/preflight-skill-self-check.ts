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
  function map(overrides = {}, refusal?: RegExp) {
    write(".preflight/result.json", JSON.stringify({ ...result, ...overrides }));
    const run = spawnSync(process.execPath, [script, "--repository", repository, "--head", repository,
      "--base", "main", "--full", "--pr", "17"], { cwd, encoding: "utf8" });
    if (refusal) {
      assert.equal(run.status, 1);
      assert.equal(run.stdout, "");
      assert.match(run.stderr, refusal);
      return;
    }
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  }
  map({}, /preflight.json/);
  for (const enabled of [false, undefined]) {
    write(".bugspray/preflight.json", JSON.stringify({ ...config, enabled }));
    map({}, /disabled/);
  }
  write(".bugspray/preflight.json", JSON.stringify(config));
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
  map({}, /Uncommitted/);

  for (const migration of ["0007_tenant_memberships", "0074_preflight_receipts", "0076_preflight_drift"]) {
    db.exec(readFileSync("migrations/" + migration + ".sql", "utf8"));
  }
  db.exec("INSERT INTO tenant_memberships VALUES ('dev@example.org','reviewer','today','today')");
  db.exec("INSERT INTO preflight_members VALUES ('test','dev@example.org',42)");
  const receipts = createPreflightReceipts({
    store: createSqliteSuiteRegistryStore(db), workspaceId: "test",
    access: async repo => repo === repository ? { config, async writer(id, pr) {
      assert.equal(id, 42);
      assert.equal(pr, 17);
      return { status: "writer", login: "dev" };
    } } : null
  });
  registerPreflightTools(server, { receipts, actor: { id: "dev", email: "dev@example.org", name: "Dev", role: "reviewer" } });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  const saved = await client.callTool({ name: "submit_preflight_receipt", arguments: input });
  assert.ok(!saved.isError, JSON.stringify(saved.content));
  assert.deepEqual(saved.structuredContent?.coveredChecks, ["lock"]);
  const receipt = await receipts.lookup(repository, { mergedTreeSha: result.merged_tree, manifestDigest: result.manifest_sha256 });
  assert.ok(receipt);
  assert.equal(receipt.id, saved.structuredContent?.id);
  assert.deepEqual(receipt.checks, [{ name: "lock", commandDigest: hash(check.command), exitCode: 0, durationMs: 1234, logDigest: check.log_sha256 }]);
  assert.deepEqual(receipt.toolVersions, { python: "3.11", uv: "uv 1" });
  assert.deepEqual(receipt.serviceVersions, { redis: "7" });
  assert.equal(receipt.lcov, lcov);
  console.log("Preflight skill mapping and MCP receipt round trip passed");
} finally {
  await client.close();
  await server.close();
  db.close();
  rmSync(cwd, { recursive: true, force: true });
}
