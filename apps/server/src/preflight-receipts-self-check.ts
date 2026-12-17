import { checkPreflightLookup } from "./preflight-lookup-self-check.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { generateKeyPairSync } from "node:crypto";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import { createSqliteD1 } from "./sqlite-d1-self-check.js";
import { workerPreflightReceipts } from "./suite-inventory-provider.js";
import { PREFLIGHT_LCOV_BYTES, preflightConfigSchema } from "../../shared/preflight.js";
import { createPreflightReceipts, type PreflightAccess } from "./preflight-receipts.js";
import { createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

export const preflightMigration = ["0074_preflight_receipts", "0076_preflight_drift"]
  .map(name => readFileSync(new URL(`../../../migrations/${name}.sql`, import.meta.url), "utf8")).join("\n");
export const membershipMigration = readFileSync(new URL("../../../migrations/0007_tenant_memberships.sql", import.meta.url), "utf8");

export async function checkPreflightReceipts(store: SuiteRegistryStore, local?: DatabaseSync) {
  const repository = "acme/widgets", workspaceId = "acme";
  const actor = { id: "gateway:client:dev@example.org", email: "dev@example.org", name: "Developer", role: "reviewer" } as const;
  const digest = "1".repeat(64);
  const key = { mergedTreeSha: "d".repeat(40), manifestDigest: digest };
  const check = { name: "lint", exitCode: 0, durationMs: 11, commandDigest: digest, logDigest: digest };
  const input = {
    ...key, repository, headRepository: repository, headSha: "a".repeat(40), headTreeSha: "b".repeat(40),
    baseBranch: "main", baseSha: "c".repeat(40), manifestPath: "ci/checks.toml", lockfileDigest: digest,
    toolVersions: { python: "3.13" }, serviceVersions: { redis: "7" }, checks: [check],
    lcov: "SF:src/example.ts\nDA:1,1\nend_of_record\n"
  };
  const policy = { manifestPath: input.manifestPath, command: "make preflight", eligibleChecks: ["lint"] };
  assert.deepEqual(preflightConfigSchema.parse(policy), { ...policy, enabled: false, maxAgeHours: 24 });
  const config = { ...policy, enabled: true, maxAgeHours: 24 };
  let installed = true, allowed = true, revoke = false, time = Date.now();
  const access = async (repo: string): Promise<PreflightAccess | null> => !installed ? null : {
    config, async writer(id, pr) {
      assert.equal(repo, repository);
      assert.equal(id, 42);
      if (pr === 8) return { status: "fork" };
      if (revoke) await store.batch([{ sql: "DELETE FROM preflight_members WHERE workspace_id = ?", values: [workspaceId] }]);
      return allowed ? { status: "writer", login: "linked-user" } : { status: "not_writer" };
    }
  };
  const context = { store, workspaceId, access, now: () => time };
  const { record, lookup } = createPreflightReceipts(context);
  await store.batch([{ sql: "INSERT INTO tenant_memberships VALUES (?, 'reviewer', 'today', 'today')", values: [actor.email] }]);
  await assert.rejects(record(actor, input), /unlinked_user/);
  await store.batch([{ sql: "INSERT INTO preflight_members VALUES (?, ?, 42)", values: [workspaceId, actor.email] }]);
  await assert.rejects(record({ ...actor, email: "" }, input), /unlinked_user/);
  await assert.rejects(record(actor, { ...input, githubLogin: "owner" }), /githubLogin/);
  await assert.rejects(record(actor, { ...input, headRepository: "other/widgets" }), /fork/);
  await assert.rejects(record(actor, { ...input, pullRequestNumber: 8 }), /fork/);
  installed = false;
  await assert.rejects(record(actor, input), /not_installed/);
  installed = true;
  allowed = false;
  await assert.rejects(record(actor, input), /not_writer/);
  allowed = true;
  await assert.rejects(record(actor, { ...input, checks: [check, { ...check, name: "extra", exitCode: 1 }] }), /check_failed/);
  await assert.rejects(record(actor, { ...input, checks: [{ ...check, name: "extra" }] }), /missing_check: lint/);
  await assert.rejects(record(actor, { ...input, checks: [check, check] }), /Duplicate checks/);
  await assert.rejects(record(actor, { ...input, manifestPath: "other.toml" }), /wrong_manifest/);
  await assert.rejects(record(actor, { ...input, lcov: "é".repeat(PREFLIGHT_LCOV_BYTES / 2 + 1) }), /16 MiB/);
  assert.equal(await lookup(repository, key), null);

  const first = await record(actor, input);
  assert.equal(first.actorId, actor.id);
  assert.equal(first.githubLogin, "linked-user");
  assert.deepEqual(await lookup("Acme/Widgets", key), first);
  await assert.rejects(store.batch([{ sql: "UPDATE preflight_receipts SET recorded_at = 0", values: [] }]), /immutable/);
  await assert.rejects(store.batch([{ sql: "UPDATE preflight_coverage SET content = ''", values: [] }]), /immutable/);
  assert.equal(await lookup(repository, { ...key, mergedTreeSha: input.headTreeSha }), null);
  assert.equal(await lookup(repository, { ...key, manifestDigest: "2".repeat(64) }), null);
  assert.equal(await lookup("other/widgets", key), null);
  const other = createPreflightReceipts({ ...context, workspaceId: "another" });
  assert.equal(await other.lookup(repository, key), null);
  await assert.rejects(other.record(actor, input), /unlinked_user/);
  const second = await record(actor, { ...input, pullRequestNumber: 7, lcov: undefined });
  assert.notEqual(first.id, second.id);
  assert.equal((await lookup(repository, key))?.id, second.id, "a later insert wins even in the same millisecond");
  time += 1000;
  const prefix = "a".repeat(384 * 1024 - 1) + "🌱";
  const lcov = prefix + "b".repeat(PREFLIGHT_LCOV_BYTES - Buffer.byteLength(prefix));
  const third = await record(actor, { ...input, lcov });
  assert.deepEqual(await lookup(repository, key), third);
  config.enabled = false;
  await assert.rejects(record(actor, input), /disabled/);
  assert.equal(await lookup(repository, key), null);
  config.enabled = true;
  config.eligibleChecks.push("integration");
  assert.equal(await lookup(repository, key), null);
  config.eligibleChecks.pop();
  revoke = true;
  await assert.rejects(record(actor, input), /NOT NULL/);
  assert.equal((await store.all("SELECT id FROM preflight_receipts", [])).length, 3);
  const [saved] = await store.all("SELECT metadata FROM preflight_receipts WHERE id = ?", [first.id]);
  assert.equal(JSON.parse(String(saved.metadata)).id, first.id);
  time += 24 * 3600000 + 1;
  assert.equal(await lookup(repository, key), null);
  config.maxAgeHours = 25;
  assert.equal((await lookup(repository, key))?.id, third.id);

  if (!local) {
    await store.batch(["a", "b"].map(char => ({ sql: `INSERT INTO preflight_drift
      (workspace_id,repository,check_name,sha,pr,receipt_id,evidence) VALUES (?,?,'lint',?,7,?,'{}')`,
      values: [workspaceId, repository, char.repeat(40), third.id] })));
    assert.equal(await lookup(repository, key, ["lint"]), null);
  }
  if (local) {
    local.exec("CREATE TABLE settings (id INTEGER PRIMARY KEY, github_installation_id INTEGER); INSERT INTO settings VALUES (1, 123)");
    local.exec("INSERT INTO preflight_members VALUES ('acme', 'dev@example.org', 42)");
    const provider = { headId: 456, fail: false };
    const env = {
      BUGSPRAY_PREFLIGHT_AUDIENCE: "test-preflight",
      DB: createSqliteD1(local), BUGSPRAY_TENANT_ID: workspaceId,
      BUGSPRAY_BROKER_PUBLIC_JWK: JSON.stringify(generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ format: "jwk" })),
      BUGSPRAY_BROKER_TOKEN: "x".repeat(40), BUGSPRAY_BROKER_PUBLIC_URL: "https://broker.example.org",
      INTEGRATION_BROKER: { async fetch(request: Request) {
        assert.equal(request.headers.get("X-Bugspray-Tenant"), workspaceId);
        const body = await request.json() as Record<string, unknown>;
        assert.equal(body.installationId, 123);
        if (body.repository !== repository) return Response.json({ error: "not installed" }, { status: 404 });
        switch (new URL(request.url).pathname) {
          case "/internal/github/pull-request/head":
            assert.equal(body.pullRequestNumber, 8);
            if (provider.fail) throw new Error("Provider unavailable");
            return Response.json({ headSha: "a".repeat(40), baseRepositoryId: 456, headRepositoryId: provider.headId });
          case "/internal/github/repository/lookup": return Response.json({ id: 456, fullName: repository });
          case "/internal/github/repository/head": return Response.json({ commit: input.baseSha, branch: "main" });
          case "/internal/github/repository/manifest":
            assert.equal(body.path, ".bugspray/preflight.json");
            assert.equal(body.candidate, input.baseSha);
            return Response.json({ status: "found", text: JSON.stringify(config) });
          case "/internal/github/repository/preflight-writer":
            assert.equal(body.repositoryId, 456);
            assert.equal(body.githubUserId, 42);
            return Response.json({ status: "writer", login: "current-login" });
          default: throw new Error("Unexpected broker call");
        }
      } }
    } as unknown as BugsprayBindings;
    const hosted = workerPreflightReceipts(env);
    const stored = await hosted.record(actor, { ...input, checks: [check, { ...check, name: "extra" }], mergedTreeSha: "e".repeat(40) });
    assert.equal(stored.githubLogin, "current-login");
    assert.deepEqual(await hosted.lookup(repository, { ...key, mergedTreeSha: stored.mergedTreeSha }), stored);
    await checkPreflightLookup(env, stored, config, provider);
    const hits = await store.all("SELECT * FROM preflight_usage", []);
    assert.deepEqual(hits.map(row => ({ ...row })), [{ workspace_id: workspaceId, repository, pr: 8,
      head: input.headSha, check_name: "lint", receipt_id: stored.id }]);
    local.exec("UPDATE settings SET github_installation_id = NULL");
    await assert.rejects(hosted.record(actor, input), /not_installed/);
    assert.equal(await hosted.lookup(repository, key), null);
  }
}

const database = new DatabaseSync(":memory:");
try {
  database.exec(membershipMigration);
  database.exec(preflightMigration);
  database.exec(preflightMigration);
  await checkPreflightReceipts(createSqliteSuiteRegistryStore(database), database);
  console.log("Preflight receipts passed on SQLite");
} finally {
  database.close();
}
