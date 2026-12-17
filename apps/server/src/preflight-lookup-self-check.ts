import assert from "node:assert/strict";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import { workerPreflightLookup } from "./suite-inventory-provider.js";
import type { PreflightReceipt } from "../../shared/preflight.js";

export async function checkPreflightLookup(env: BugsprayBindings, receipt: PreflightReceipt,
  config: { enabled: boolean; maxAgeHours: number }, provider: { headId: number; fail: boolean }) {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(publicKey), kid: "test-key" };
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: "https://token.actions.githubusercontent.com", aud: "test-preflight", nbf: now - 10, exp: now + 300,
    repository: "Acme/Widgets", repository_id: "456", ref: "refs/pull/8/merge", event_name: "pull_request",
    head_ref: "feature"
  };
  const body = { mergedTreeSha: receipt.mergedTreeSha, manifestDigest: receipt.manifestDigest, checks: ["lint"] };
  const original = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), claims.iss + "/.well-known/jwks");
    assert.ok(init?.signal);
    requests++;
    if (requests === 1) return new Response(null, { status: 503 });
    return Response.json({ keys: [jwk] });
  };
  const call = async (override = {}, input = {}, key = privateKey) => {
    const token = await new SignJWT({ ...claims, ...override }).setProtectedHeader({ alg: "RS256", kid: jwk.kid }).sign(key);
    return workerPreflightLookup(env, "Bearer " + token, { ...body, ...input });
  };
  const hit = { status: 200, body: { covered: true, receiptId: receipt.id, githubLogin: receipt.githubLogin } };
  const miss = { status: 200, body: { covered: false } };
  const refused = { ...miss, status: 401 };
  const queue = { event_name: "merge_group", ref: "refs/heads/gh-readonly-queue/main/pr-8-abcdef" };
  try {
    assert.deepEqual(await call(), miss, "JWKS outage must leave CI enabled");
    assert.deepEqual(await call(), hit);
    assert.deepEqual(await call(queue), hit);
    assert.deepEqual(await call({ repository_id: "123" }), miss);
    assert.deepEqual(await call({ repository: "other/widgets" }), miss);
    provider.headId = 999;
    assert.deepEqual(await call(), miss);
    assert.deepEqual(await call(queue), miss);
    provider.headId = 456;
    for (const override of [{ exp: now - 1 }, { nbf: now + 90 }, { aud: "other" }, { iss: "other" },
      { event_name: "push", ref: "refs/heads/main" }, { event_name: "pull_request_target" }, { ref: "refs/heads/main" }]) {
      assert.deepEqual(await call(override), refused);
    }
    assert.deepEqual(await call({}, {}, (await generateKeyPair("RS256")).privateKey), refused);
    assert.deepEqual(await workerPreflightLookup(env, "", body), refused);
    assert.equal((await call({}, { checks: [] })).status, 400);
    assert.equal((await call({}, { repository: claims.repository })).status, 400);
    assert.deepEqual(await call({}, { checks: ["lint", "extra"] }), miss);
    assert.deepEqual(await call({}, { manifestDigest: "0".repeat(64) }), miss);
    assert.deepEqual(await call({}, { mergedTreeSha: "0".repeat(40) }), miss);
    config.enabled = false;
    assert.deepEqual(await call(), miss);
    config.enabled = true;
    config.maxAgeHours = 0.000001;
    assert.deepEqual(await call(), miss);
    config.maxAgeHours = 25;
    provider.fail = true;
    assert.deepEqual(await call(), miss);
    provider.fail = false;
    assert.deepEqual(await call(), hit);
    const db = env.DB;
    try {
      env.DB = { prepare() { throw new Error("Storage unavailable"); } } as unknown as D1Database;
      assert.deepEqual(await call(), miss);
    } finally {
      env.DB = db;
    }
    await db.batch(["a", "b"].map(ch => db.prepare(`INSERT INTO preflight_drift
      (workspace_id,repository,check_name,sha,pr,receipt_id,evidence) VALUES (?,?,'lint',?,8,?,'{}')`)
      .bind(env.BUGSPRAY_TENANT_ID, receipt.repository, ch.repeat(40), receipt.id)));
    assert.deepEqual(await call(), miss, "paused checks must fall through to CI");
    assert.equal(requests, 2, "cache the successful JWKS response");
  } finally {
    globalThis.fetch = original;
  }
}
