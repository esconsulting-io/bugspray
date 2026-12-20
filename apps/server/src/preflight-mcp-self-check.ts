import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { unstable_splitSqlQuery } from "wrangler";
import { PREFLIGHT_LCOV_BYTES } from "../../shared/preflight.js";
import { preflightDiagnostic } from "./preflight-mcp.js";
import { hashToken } from "./cloudflare-storage.js";
import { preflightMcpToolNames } from "./mcp-tools.fixture.js";

const repository = "acme/widgets";
const manifestPath = "ci/checks.toml";
const digest = "1".repeat(64);
const key = { repository, mergedTreeSha: "d".repeat(40) };
const check = { name: "lint", exitCode: 0, durationMs: 11, commandDigest: digest, logDigest: digest };
const input = {
  ...key, headRepository: repository, headSha: "a".repeat(40), headTreeSha: "b".repeat(40),
  baseBranch: "main", baseSha: "c".repeat(40), manifestPath, manifestDigest: digest, lockfileDigest: digest,
  toolVersions: { python: "3.13" }, serviceVersions: { redis: "7" }, checks: [check],
  lcov: "SF:src/example.ts\nDA:1,1\nend_of_record\n"
};

export function preflightBroker() {
  const policy = { enabled: true, manifestPath, command: "make preflight", eligibleChecks: ["lint"], maxAgeHours: 24 };
  return {
    policy,
    bindings: {
      BUGSPRAY_BROKER_PUBLIC_JWK: JSON.stringify(generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ format: "jwk" })),
      BUGSPRAY_BROKER_TOKEN: "x".repeat(40), BUGSPRAY_BROKER_PUBLIC_URL: "https://broker.example.org"
    },
    async fetch(request: Request) {
      const body = await request.json() as Record<string, unknown>;
      assert.equal(request.headers.get("X-Bugspray-Tenant"), "protocol");
      switch (new URL(request.url).pathname) {
        case "/internal/github/repository/lookup": return Response.json({ id: 456, fullName: repository });
        case "/internal/github/repository/head": return Response.json({ commit: input.baseSha, branch: "main" });
        case "/internal/github/repository/manifest": return Response.json({ status: "found", text: JSON.stringify(policy) });
        case "/internal/github/repository/preflight-writer":
          assert.equal(body.githubUserId, 42);
          if (body.pullRequestNumber === 8) return Response.json({ status: "fork" });
          if (body.pullRequestNumber === 9) return Response.json({ status: "not_writer" });
          if (body.pullRequestNumber === 10) return Response.json({ error: "private@example.org" }, { status: 502 });
          return Response.json({ status: "writer", login: "linked-user" });
        default: throw new Error("Unexpected GitHub request");
      }
    }
  };
}

export async function checkPreflightMcp(db: D1Database, policy: ReturnType<typeof preflightBroker>["policy"],
  send: (body: unknown, headers: Record<string, string>) => Promise<any>) {
  for (const migration of ["0007_tenant_memberships", "0012_mcp_activity", "0034_mcp_oauth", "0074_preflight_receipts", "0076_preflight_drift"]) {
    const sql = await readFile(new URL(`../../../migrations/${migration}.sql`, import.meta.url), "utf8");
    await db.batch(unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)));
  }
  const token = "bs_oauth_access_synthetic";
  await db.exec("CREATE TABLE settings (id INTEGER PRIMARY KEY, github_installation_id INTEGER); INSERT INTO settings VALUES (1, 123)");
  await db.batch([
    db.prepare("INSERT INTO tenant_memberships VALUES ('dev@example.org', 'reviewer', 'today', 'today')"),
    db.prepare("INSERT INTO mcp_oauth_clients VALUES ('client', 'Test', '[]', '[]', '[]', 'today', 'today')"),
    db.prepare(`INSERT INTO mcp_oauth_access_tokens
      (token_hash, grant_hash, client_id, actor_id, actor_email, actor_name, resource, scope, expires_at, created_at)
      VALUES (?, 'grant', 'client', 'dev', 'dev@example.org', 'Dev', 'https://protocol.bugspray.io/mcp', 'mcp', '2099-01-01', 'today')`)
      .bind(await hashToken(token))
  ]);
  const rpc = async (method: string, params = {}) => {
    const response = await send({ jsonrpc: "2.0", id: 1, method, params }, { Authorization: `Bearer ${token}` });
    assert.ok(response.result, JSON.stringify(response.error));
    return response.result;
  };
  const names = (await rpc("tools/list")).tools.map((tool: { name: string }) => tool.name);
  for (const name of preflightMcpToolNames) assert.ok(names.includes(name), name);
  const submit = (overrides = {}) => rpc("tools/call", { name: "submit_preflight_receipt", arguments: { ...input, ...overrides } });
  const refused = async (overrides: object, reason: RegExp) => {
    const result = await submit(overrides);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, reason);
  };
  const get = async (overrides = {}) => {
    const result = await rpc("tools/call", { name: "get_preflight_receipt", arguments: { ...key, ...overrides } });
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent;
  };
  await refused({}, /linked GitHub account/);
  await db.prepare("INSERT INTO preflight_members VALUES ('protocol', 'dev@example.org', 42)").run();
  await refused({ actorEmail: "owner@example.org" }, /actorEmail/);
  await refused({ headRepository: "fork/widgets" }, /Fork/);
  await refused({ pullRequestNumber: 8 }, /Fork/);
  await refused({ pullRequestNumber: 9 }, /write access/);
  const failed = await submit({ pullRequestNumber: 10 });
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /could not verify the receipt/);
  assert.doesNotMatch(JSON.stringify(failed), /private@example/);
  const failure = Object.assign(new Error("private@example.org"), { status: 502, code: "private-token" });
  assert.deepEqual(preflightDiagnostic(failure, "submit"), { stage: "submit", name: "Error", status: 502 });
  assert.deepEqual(preflightDiagnostic({ ...failure, httpStatus: 403 }, "inspect"),
    { stage: "inspect", name: "unknown", status: 403 });
  await refused({ repository: "other/widgets", headRepository: "other/widgets" }, /not installed/);
  await refused({ checks: [{ ...check, exitCode: 1 }] }, /check failed/);
  await refused({ checks: [{ ...check, name: "extra" }] }, /missing: lint/);
  await refused({ manifestPath: "wrong.toml" }, /manifest path/);
  policy.enabled = false;
  await refused({}, /disabled/);
  policy.enabled = true;
  await refused({ lcov: "é".repeat(PREFLIGHT_LCOV_BYTES / 2 + 1) }, /16 MiB/);
  const extraChecks = Array.from({ length: 999 }, (_, i) => ({ ...check, name: "x".repeat(100) + i }));
  await refused({ checks: [check, ...extraChecks] }, /256 KiB/);
  assert.match((await get()).reasons[0], /No receipts/);
  const saved = await submit({ checks: [check, { ...check, name: "extra" }] });
  assert.ok(!saved.isError, JSON.stringify(saved.content));
  assert.deepEqual(saved.structuredContent.coveredChecks, ["lint"]);
  const { receipt } = await get({ repository: "Acme/Widgets" });
  assert.equal(receipt.id, saved.structuredContent.id);
  assert.equal(receipt.githubLogin, "linked-user");
  assert.equal(receipt.hasCoverage, true);
  assert.equal(receipt.checks.length, 2);
  assert.doesNotMatch(JSON.stringify(receipt), /dev@example|actorId|lcov/);
  const row = await db.prepare("SELECT metadata FROM preflight_receipts WHERE id = ?").bind(receipt.id).first<string>("metadata");
  assert.equal(JSON.parse(row!).actorId, "oauth:client:dev");
  assert.equal(await db.prepare("SELECT content FROM preflight_coverage WHERE receipt_id = ?").bind(receipt.id).first("content"), input.lcov);
  const miss = async (overrides: object, reason: RegExp) => {
    const result = await get(overrides);
    assert.equal(result.receipt, null);
    assert.match(result.reasons[0], reason);
  };
  await miss({ mergedTreeSha: input.headTreeSha }, /different merged tree/);
  await miss({ manifestDigest: "2".repeat(64) }, /manifest digest/);
  const newer = await submit({ manifestDigest: "2".repeat(64) });
  const latest = await get();
  assert.equal(latest.receipt.id, newer.structuredContent.id);
  assert.match(latest.reasons[0], /supersedes/);
  const exact = await get({ manifestDigest: digest });
  assert.equal(exact.receipt.id, receipt.id);
  assert.match(exact.reasons[0], /manifest digest/);
  policy.eligibleChecks.push("integration");
  await miss({}, /integration/);
  policy.eligibleChecks.pop();
  policy.maxAgeHours = 0.0000001;
  await miss({}, /expired/);
}
