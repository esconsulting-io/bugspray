import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock } from "node:test";
import { createSqliteD1 } from "./sqlite-d1-self-check.js";
import { claimRunnerSlot, decryptJson, encryptJson, hashToken, type BugsprayBindings, type RunnerQueueMessage } from "./cloudflare-storage.js";
import {
  acquireDiscoveryContextLease,
  cleanupDiscoveryAuthState,
  cleanupStaleDiscoveryAuthStates,
  persistDiscoveryAuthState,
  releaseDiscoveryContextLease,
  renewDiscoveryContextLease
} from "./discovery-auth-state.js";
import { createWorkerApp, createWorkerMcpApiRequest, markDiscoverySessionRunning } from "./worker-app.js";

const directory = await mkdtemp(path.join(tmpdir(), "bugspray-concurrent-discovery-"));
const database = new DatabaseSync(path.join(directory, "qa.sqlite"));
database.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON");
const migrations = path.resolve(import.meta.dirname, "../../../migrations");
for (const file of (await readdir(migrations)).filter(name => name.endsWith(".sql")).sort()) {
  database.exec(await readFile(path.join(migrations, file), "utf8"));
}
const competingDatabase = new DatabaseSync(path.join(directory, "qa.sqlite"));
competingDatabase.exec("PRAGMA foreign_keys = ON");
const db = createSqliteD1(database) as unknown as D1Database;
const competingDb = createSqliteD1(competingDatabase) as unknown as D1Database;
const objects = new Map<string, Uint8Array>();
let uploadGate: (() => Promise<void>) | undefined;
let failDelete = false;
const artifacts = {
  async put(key: string, value: string) {
    objects.set(key, new TextEncoder().encode(value));
    const gate = uploadGate;
    uploadGate = undefined;
    await gate?.();
  },
  async get(key: string) {
    const value = objects.get(key);
    return value ? { async text() { return new TextDecoder().decode(value); } } : null;
  },
  async delete(key: string) {
    if (failDelete) throw new Error("Object deletion unavailable");
    objects.delete(key);
  },
  async list({ prefix, limit }: { prefix: string; limit: number }) {
    return { objects: [...objects.keys()].filter(key => key.startsWith(prefix)).slice(0, limit).map(key => ({ key })) };
  }
};
const queued: RunnerQueueMessage[] = [];
const env = {
  DB: db,
  ARTIFACTS: artifacts,
  REPRO_QUEUE: { async send(message: RunnerQueueMessage) { queued.push(message); } },
  BUGSPRAY_DATA_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  BUGSPRAY_ADMIN_PASSWORD: "local-concurrency-check",
  BUGSPRAY_BOOTSTRAP_OWNER_EMAIL: "owner@example.com",
  BUGSPRAY_TENANT_ID: "self-check",
  BUGSPRAY_TENANT_NAME: "Discovery concurrency self-check",
  QA_SUITE_PUBLIC_URL: "https://syncly.bugspray.io",
  QA_SUITE_TOKEN: "local-concurrency-check-token-at-least-32-characters"
} as unknown as BugsprayBindings;
const api = createWorkerMcpApiRequest(env, {
  async request() { return Response.json({ ok: true }); },
  async stop() {}
});
const server = createWorkerApp(env, async () => {}).listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address === "object");
const origin = `http://127.0.0.1:${address.port}`;
const canonical = { cookies: [], origins: [{ origin: "https://app.example.com", localStorage: [{ name: "seed", value: "canonical" }] }] };
const sessionState = (value: string) => ({ cookies: [], origins: [{ origin: "https://app.example.com", localStorage: [{ name: "session", value }] }] });
let checks = 0;
async function check(name: string, run: () => Promise<void>) {
  await run();
  checks++;
  console.log(`PASS ${name}`);
}
async function profile(id: string, automatic = true) {
  const key = `auth/${id}/canonical.enc`;
  await artifacts.put(key, await encryptJson(env.BUGSPRAY_DATA_KEY, canonical));
  database.prepare(`INSERT INTO auth_profiles
    (id, name, login_url, verify_url, status, storage_state_object_key, automatic_reauth_credentials, created_at, updated_at)
    VALUES (?, ?, 'https://app.example.com/login', 'https://app.example.com/home', 'ready', ?, ?, ?, ?)`)
    .run(id, id, key, automatic ? await encryptJson(env.BUGSPRAY_DATA_KEY, {
      username: "tester@example.com", password: "fixture-password"
    }) : null, new Date().toISOString(), new Date().toISOString());
}
async function start(profileId: string) {
  return await api("/discovery-sessions", { method: "POST", body: JSON.stringify({ profileId }) }) as { id: string; status: string };
}
async function callback(id: string, operation: string, body?: unknown, token?: string) {
  const message = queued.slice().reverse().find(candidate => candidate.jobId === id);
  assert.ok(message);
  return fetch(`${origin}/api/internal/repro-runs/${id}/${operation}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${token ?? message.token}`, "X-Bugspray-Tenant": env.BUGSPRAY_TENANT_ID, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}
function row(id: string) {
  return database.prepare("SELECT * FROM discovery_sessions WHERE id = ?").get(id)!;
}
async function state(id: string) {
  return decryptJson(env.BUGSPRAY_DATA_KEY, await (await artifacts.get(String(row(id).auth_state_object_key)))!.text());
}
function finishAll() {
  database.exec("UPDATE discovery_sessions SET status = 'finished'; UPDATE runner_jobs SET status = 'finished'");
}

try {
  await profile("automatic");
  const sessions = await Promise.all(Array.from({ length: 4 }, () => start("automatic")));
  await check("four requests queue without borrowing another run's session", async () => {
    assert.equal(new Set(sessions.map(session => session.id)).size, 4);
    assert.ok(sessions.every(session => session.status === "queued"));
  });
  await check("atomic admission permits three sessions and queues the fourth", async () => {
    const admissions = await Promise.all(sessions.map((session, i) => claimRunnerSlot(i % 2 ? competingDb : db, session.id, true)));
    assert.deepEqual(admissions, ["claimed", "claimed", "claimed", "no_capacity"]);
    assert.equal(row(sessions[3].id).status, "queued");
  });
  await check("one sign-in fence serializes initialization and protects runner callbacks", async () => {
    const invalid = await callback(sessions[0].id, "context-state/acquire", {}, "invalid-runner-token");
    assert.equal(invalid.status, 401);
    const bundle = await (await callback(sessions[0].id, "bundle")).json() as Record<string, unknown>;
    assert.equal(bundle.mode, "discovery");
    assert.equal("storageState" in bundle, false);
    assert.equal("automaticReauth" in bundle, false);
    const first = await callback(sessions[0].id, "context-state/acquire", {});
    assert.equal(first.status, 200);
    const lease = await first.json() as { fenceToken: string; storageState: unknown };
    assert.deepEqual(lease.storageState, { cookies: [], origins: [] }, "fresh logins must not clone the canonical refresh-token family");
    const blocked = await callback(sessions[1].id, "context-state/acquire", {});
    assert.equal(blocked.status, 409);
    assert.equal(blocked.headers.get("Retry-After"), "1");
    const crossOwner = await callback(sessions[1].id, "context-state/complete", { fenceToken: lease.fenceToken, storageState: sessionState("wrong-owner") });
    assert.equal(crossOwner.status, 409);
    const completed = await callback(sessions[0].id, "context-state/complete", { fenceToken: lease.fenceToken, storageState: sessionState("first") });
    assert.equal(completed.status, 200);
  });
  await check("three owners retain independent encrypted state without changing the shared seed", async () => {
    for (const [i, session] of sessions.slice(0, 3).entries()) {
      if (i) {
        const lease = await (await callback(session.id, "context-state/acquire", {})).json() as { fenceToken: string };
        assert.equal((await callback(session.id, "context-state/complete", { fenceToken: lease.fenceToken, storageState: sessionState(String(i)) })).status, 200);
      }
      await markDiscoverySessionRunning(env, session.id, String(row(session.id).claim_expires_at));
    }
    assert.equal(new Set(sessions.slice(0, 3).map(s => row(s.id).auth_state_object_key)).size, 3);
    assert.deepEqual(await state(sessions[0].id), sessionState("first"));
    assert.deepEqual(await state(sessions[1].id), sessionState("1"));
    const key = String(database.prepare("SELECT storage_state_object_key FROM auth_profiles WHERE id = 'automatic'").get()!.storage_state_object_key);
    assert.deepEqual(await decryptJson(env.BUGSPRAY_DATA_KEY, await (await artifacts.get(key))!.text()), canonical);
  });
  await check("active discoveries can reopen their context after the initial runner token deadline", async () => {
    const now = Date.now();
    mock.timers.enable({ apis: ["Date"], now });
    try {
      mock.timers.setTime(now + 14 * 60_000);
      await api(`/discovery-sessions/${sessions[0].id}/action`, {
        method: "POST", body: JSON.stringify({ action: "snapshot" })
      });
      mock.timers.setTime(now + 16 * 60_000);
      const response = await callback(sessions[0].id, "context-state/acquire", {});
      assert.equal(response.status, 200, "ongoing browser activity must support later fenced recording restarts");
      const lease = await response.json() as { fenceToken: string };
      assert.equal((await callback(sessions[0].id, "context-state/fail", { fenceToken: lease.fenceToken })).status, 200);
      mock.timers.setTime(now + 30 * 60_000);
      assert.equal((await callback(sessions[0].id, "context-state/acquire", {})).status, 409, "a live token must not revive an idle-expired browser");
      mock.timers.setTime(Date.parse(String(row(sessions[0].id).hard_expires_at)) + 1);
      assert.equal((await callback(sessions[0].id, "context-state/acquire", {})).status, 401);
    } finally {
      mock.timers.reset();
    }
  });
  await check("exclusive profile authentication still waits for active discoveries", async () => {
    database.prepare(`INSERT INTO runner_jobs (id, kind, auth_profile_id, status, token_hash, token_expires_at, created_at)
      VALUES ('exclusive-auth', 'validate_auth', 'automatic', 'queued', ?, ?, ?)`)
      .run(await hashToken("exclusive"), new Date(Date.now() + 60_000).toISOString(), new Date().toISOString());
    assert.equal(await claimRunnerSlot(db, "exclusive-auth", false), "no_capacity");
    database.prepare("UPDATE runner_jobs SET status = 'finished' WHERE id = 'exclusive-auth'").run();
  });
  await check("stopping one run frees a slot and cleans only its state", async () => {
    const firstKey = String(row(sessions[0].id).auth_state_object_key);
    const secondKey = String(row(sessions[1].id).auth_state_object_key);
    await api(`/discovery-sessions/${sessions[0].id}`, { method: "DELETE" });
    assert.equal(objects.has(firstKey), false);
    assert.equal(objects.has(secondKey), true);
    assert.equal(await claimRunnerSlot(db, sessions[3].id, true), "claimed");
  });
  await check("stale sign-in completion cannot publish after an expired fence is replaced", async () => {
    const old = await acquireDiscoveryContextLease(db, "automatic", sessions[1].id);
    assert.ok(old);
    let uploaded!: () => void;
    let resume!: () => void;
    const reached = new Promise<void>(resolve => { uploaded = resolve; });
    const released = new Promise<void>(resolve => { resume = resolve; });
    uploadGate = async () => { uploaded(); await released; };
    const pending = persistDiscoveryAuthState(env, sessions[1].id, Number(row(sessions[1].id).auth_state_version), sessionState("late"), old);
    await reached;
    database.prepare("UPDATE auth_profile_context_leases SET expires_at = ? WHERE auth_profile_id = 'automatic'")
      .run(new Date(Date.now() - 1).toISOString());
    const next = await acquireDiscoveryContextLease(competingDb, "automatic", sessions[2].id);
    assert.ok(next);
    resume();
    assert.equal(await pending, false);
    assert.equal(await renewDiscoveryContextLease(db, old), false);
    assert.equal(await releaseDiscoveryContextLease(db, old), false);
    assert.deepEqual(await state(sessions[1].id), sessionState("1"));
    assert.equal(database.prepare("SELECT fence_token FROM auth_profile_context_leases WHERE auth_profile_id = 'automatic'").get()!.fence_token, next.fence_token);
    await releaseDiscoveryContextLease(db, next);
  });
  await check("interleaved state writes preserve the winning version in real SQLite", async () => {
    const id = sessions[2].id;
    const version = Number(row(id).auth_state_version);
    const results = await Promise.all([
      persistDiscoveryAuthState(env, id, version, sessionState("left")),
      persistDiscoveryAuthState({ ...env, DB: competingDb }, id, version, sessionState("right"))
    ]);
    assert.equal(results.filter(Boolean).length, 1);
    assert.deepEqual(await state(id), sessionState(results[0] ? "left" : "right"));
  });
  await check("duplicate failure callbacks increment shared login backoff once", async () => {
    assert.equal(database.prepare("SELECT status FROM auth_profiles WHERE id = 'automatic'").get()!.status, "ready");
    const lease = await acquireDiscoveryContextLease(db, "automatic", sessions[1].id);
    assert.ok(lease);
    const failure = { error: "Automatic reauthentication failed: fixture", failureLimit: 3, blockMs: 60_000 };
    const result = await Promise.all([releaseDiscoveryContextLease(db, lease, failure), releaseDiscoveryContextLease(competingDb, lease, failure)]);
    assert.equal(result.filter(Boolean).length, 1);
    assert.equal(database.prepare("SELECT reauth_failure_count FROM auth_profiles WHERE id = 'automatic'").get()!.reauth_failure_count, 1);
    assert.equal(database.prepare("SELECT status FROM auth_profiles WHERE id = 'automatic'").get()!.status, "ready",
      "a private sign-in failure cannot invalidate the canonical session used by reporting and retests");
  });
  await check("successful initialization resets consecutive login failures", async () => {
    const id = sessions[1].id;
    const lease = await (await callback(id, "context-state/acquire", {})).json() as { fenceToken: string };
    assert.equal((await callback(id, "context-state/complete", {
      fenceToken: lease.fenceToken, storageState: sessionState("recovered")
    })).status, 200);
    assert.equal(database.prepare("SELECT reauth_failure_count FROM auth_profiles WHERE id = 'automatic'").get()!.reauth_failure_count, 0);
  });
  await check("private failure and recovery preserve an already-expired canonical profile", async () => {
    database.prepare("UPDATE auth_profiles SET status = 'expired' WHERE id = 'automatic'").run();
    const id = sessions[1].id;
    const acquire = async () => await (await callback(id, "context-state/acquire", {})).json() as { fenceToken: string };
    const failed = await acquire();
    assert.equal((await callback(id, "context-state/fail", {
      fenceToken: failed.fenceToken, error: "Automatic reauthentication failed: fixture"
    })).status, 200);
    assert.equal(database.prepare("SELECT status FROM auth_profiles WHERE id = 'automatic'").get()!.status, "expired");
    const recovered = await acquire();
    assert.equal((await callback(id, "context-state/complete", {
      fenceToken: recovered.fenceToken, storageState: sessionState("private-recovery")
    })).status, 200);
    assert.equal(database.prepare("SELECT status FROM auth_profiles WHERE id = 'automatic'").get()!.status, "expired",
      "private recovery cannot certify the independent canonical session");
    database.prepare("UPDATE auth_profiles SET status = 'ready' WHERE id = 'automatic'").run();
  });
  await check("credential revocation and login backoff fail closed after admission", async () => {
    const credentials = database.prepare("SELECT automatic_reauth_credentials FROM auth_profiles WHERE id = 'automatic'").get()!.automatic_reauth_credentials;
    database.prepare("UPDATE auth_profiles SET automatic_reauth_credentials = NULL WHERE id = 'automatic'").run();
    assert.equal((await callback(sessions[3].id, "context-state/acquire", {})).status, 409);
    database.prepare("UPDATE auth_profiles SET automatic_reauth_credentials = ?, reauth_blocked_until = ? WHERE id = 'automatic'")
      .run(credentials, new Date(Date.now() + 60_000).toISOString());
    assert.equal((await callback(sessions[3].id, "context-state/acquire", {})).status, 429);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM auth_profile_context_leases").get()!.count, 0);
    database.prepare("UPDATE auth_profiles SET reauth_blocked_until = NULL WHERE id = 'automatic'").run();
  });
  await check("an owner stopped during upload cannot publish late private state", async () => {
    const id = sessions[3].id;
    const lease = await acquireDiscoveryContextLease(db, "automatic", id);
    assert.ok(lease);
    uploadGate = async () => {
      competingDatabase.prepare("UPDATE discovery_sessions SET status = 'finished' WHERE id = ?").run(id);
    };
    assert.equal(await persistDiscoveryAuthState(env, id, 0, sessionState("stopped"), lease), false);
    assert.equal(row(id).auth_state_object_key, null);
    assert.equal(await renewDiscoveryContextLease(db, lease), false);
    await cleanupDiscoveryAuthState(env, id);
  });
  await check("cleanup failures retain their owner pointer and can be retried", async () => {
    const id = sessions[1].id;
    database.prepare("UPDATE discovery_sessions SET status = 'finished' WHERE id = ?").run(id);
    failDelete = true;
    await assert.rejects(() => cleanupDiscoveryAuthState(env, id), /deletion unavailable/);
    assert.ok(row(id).auth_state_object_key);
    failDelete = false;
    await cleanupDiscoveryAuthState(env, id);
    assert.equal(row(id).auth_state_object_key, null);
  });
  await check("orphan collection preserves active owners and removes deleted owners", async () => {
    const activeKey = String(row(sessions[2].id).auth_state_object_key);
    const orphan = "auth/discovery/deleted-owner/state.enc";
    await artifacts.put(orphan, await encryptJson(env.BUGSPRAY_DATA_KEY, canonical));
    await cleanupStaleDiscoveryAuthStates(env);
    assert.equal(objects.has(orphan), false);
    assert.equal(objects.has(activeKey), true);
  });
  finishAll();
  await check("stored-session-only profiles remain exclusive without independent sign-ins", async () => {
    await profile("stored-only", false);
    const first = await start("stored-only");
    const second = await start("stored-only");
    assert.equal(await claimRunnerSlot(db, first.id, true), "claimed");
    assert.equal(await claimRunnerSlot(competingDb, second.id, true), "no_capacity");
  });
  finishAll();
  await check("the discovery cap spans profiles while retaining the fourth general runner slot", async () => {
    const profiles = ["automatic", "other-login", "third-login", "fourth-login"];
    for (const id of profiles.slice(1)) await profile(id);
    const separate = await Promise.all(profiles.map(id => start(id)));
    const admissions = await Promise.all(separate.map((session, i) => claimRunnerSlot(i % 2 ? competingDb : db, session.id, true)));
    assert.deepEqual(admissions, ["claimed", "claimed", "claimed", "no_capacity"]);
    const firstLease = await acquireDiscoveryContextLease(db, profiles[0], separate[0].id);
    const otherLease = await acquireDiscoveryContextLease(competingDb, profiles[1], separate[1].id);
    assert.ok(firstLease && otherLease, "different profiles do not share a sign-in fence");
    await releaseDiscoveryContextLease(db, firstLease);
    await releaseDiscoveryContextLease(competingDb, otherLease);
    database.prepare(`INSERT INTO runner_jobs (id, kind, auth_profile_id, status, token_hash, token_expires_at, created_at)
      VALUES ('fourth-general-slot', 'validate_auth', 'stored-only', 'queued', ?, ?, ?)`)
      .run(await hashToken("fourth-slot"), new Date(Date.now() + 60_000).toISOString(), new Date().toISOString());
    assert.equal(await claimRunnerSlot(db, "fourth-general-slot", false), "claimed");
    await api(`/discovery-sessions/${separate[0].id}`, { method: "DELETE" });
    assert.equal(await claimRunnerSlot(competingDb, separate[3].id, true), "claimed");
  });
} finally {
  server.close();
  await once(server, "close");
  competingDatabase.close();
  database.close();
  await rm(directory, { recursive: true, force: true });
}
console.log(`Discovery concurrency: ${checks} integration scenarios passed`);
