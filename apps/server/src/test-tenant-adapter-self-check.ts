import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { controlTestTenant, configuredTestTenantAdapter, type TestTenantScope } from "./test-tenant-adapter.js";
import type { BugsprayBindings } from "./cloudflare-storage.js";

/** Exercise the hosted route against a real, persistent app-owned fixture service. */
export async function exerciseTestTenantAdapter(
  api: (pathname: string, init?: RequestInit) => Promise<unknown>,
  bindings: BugsprayBindings,
  sessionId: string,
  stop: () => Promise<void>
) {
  const directory = await mkdtemp(path.join(tmpdir(), "bugspray-test-tenant-"));
  const database = new DatabaseSync(path.join(directory, "app.sqlite"));
  database.exec(`CREATE TABLE workspaces(session_id TEXT PRIMARY KEY, id TEXT NOT NULL, scenario TEXT NOT NULL, revision INTEGER NOT NULL);
    CREATE TABLE records(session_id TEXT NOT NULL, name TEXT NOT NULL);
    CREATE TABLE released_sessions(session_id TEXT PRIMARY KEY);
    CREATE TABLE requests(session_id TEXT NOT NULL, operation TEXT NOT NULL, request_id TEXT NOT NULL, body TEXT NOT NULL, result TEXT NOT NULL,
      PRIMARY KEY(session_id,operation,request_id));`);
  const token = randomUUID();
  let failAfterCommit = true;
  let incorrectScope = false;
  const scenarios = [{ id: "empty", name: "Empty workspace" }, { id: "many-records", name: "Many records" }];
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) return void response.writeHead(401).end();
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const input = JSON.parse(Buffer.concat(chunks).toString());
    if (input.operation !== "release" && Date.parse(input.expiresAt) <= Date.now()) return void response.writeHead(410).end();
    const result = () => {
      const workspace = database.prepare("SELECT * FROM workspaces WHERE session_id = ?").get(input.sessionId);
      return { sessionId: incorrectScope ? "wrong-session" : input.sessionId, applicationOrigin: input.applicationOrigin,
        isolation: "disposable", outboundEffects: "contained", scenarios,
        workspace: workspace ? { id: workspace.id, scenarioId: workspace.scenario, revision: String(workspace.revision),
          startUrl: `${input.applicationOrigin}/workspaces/${workspace.id}` } : null };
    };
    if (input.operation === "capabilities") return void response.end(JSON.stringify(result()));
    if (input.operation !== "release" && database.prepare("SELECT session_id FROM released_sessions WHERE session_id = ?").get(input.sessionId)) {
      return void response.writeHead(409).end();
    }
    const prior = database.prepare("SELECT body,result FROM requests WHERE session_id = ? AND operation = ? AND request_id = ?")
      .get(input.sessionId, input.operation, input.requestId);
    if (prior) {
      if (prior.body !== JSON.stringify(input)) return void response.writeHead(409).end();
      return void response.end(String(prior.result));
    }
    const priorWorkspace = database.prepare("SELECT scenario FROM workspaces WHERE session_id = ?").get(input.sessionId);
    const scenario = input.operation === "setup" ? input.scenarioId : priorWorkspace?.scenario;
    if (input.operation !== "release" && !scenarios.some(entry => entry.id === scenario)) return void response.writeHead(422).end();
    database.exec("BEGIN IMMEDIATE");
    try {
      database.prepare("DELETE FROM records WHERE session_id = ?").run(input.sessionId);
      if (input.operation === "release") {
        database.prepare("DELETE FROM workspaces WHERE session_id = ?").run(input.sessionId);
        database.prepare("INSERT OR IGNORE INTO released_sessions VALUES (?)").run(input.sessionId);
      }
      else {
        database.prepare(`INSERT INTO workspaces VALUES (?,?,?,1) ON CONFLICT(session_id) DO UPDATE SET scenario = excluded.scenario, revision = revision + 1`)
          .run(input.sessionId, randomUUID(), scenario);
        for (let index = 0; index < (scenario === "many-records" ? 200 : 0); index++) {
          database.prepare("INSERT INTO records VALUES (?,?)").run(input.sessionId, `Account ${index + 1}`);
        }
      }
      const body = JSON.stringify(result());
      database.prepare("INSERT INTO requests VALUES (?,?,?,?,?)").run(input.sessionId, input.operation, input.requestId, JSON.stringify(input), body);
      database.exec("COMMIT");
      // A response can fail after persistence. An identical retry must return the saved receipt.
      if (input.requestId === "response-lost" && failAfterCommit) {
        failAfterCommit = false;
        return void response.writeHead(503).end();
      }
      response.end(body);
    } catch (error) {
      database.exec("ROLLBACK");
      response.writeHead(500).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const configuration = JSON.stringify([{ profileId: "profile_discovery", applicationOrigin: "https://app.example.com", endpoint,
    token, isolation: "disposable", outboundEffects: "contained" }]);
  const scope: TestTenantScope = { sessionId, profileId: "profile_discovery", applicationOrigin: "https://app.example.com", expiresAt: "2099-01-01T00:00:00Z" };
  const original = bindings.BUGSPRAY_TEST_TENANT_ADAPTERS;
  const route = (operation: string, body = {}) => api(`/discovery-sessions/${sessionId}/test-tenant/${operation}`, {
    method: "POST", body: JSON.stringify(body)
  }) as Promise<Awaited<ReturnType<typeof controlTestTenant>>>;
  const count = (id: string) => Number(database.prepare("SELECT COUNT(*) AS count FROM records WHERE session_id = ?").get(id)?.count);
  try {
    await assert.rejects(route("capabilities"), /No disposable test-tenant adapter/);
    bindings.BUGSPRAY_TEST_TENANT_ADAPTERS = configuration;
    assert.equal((await route("capabilities")).workspace, null);
    const setup = await route("setup", { scenarioId: "many-records", requestId: "setup-1" });
    assert.equal(count(sessionId), 200);
    assert.equal(setup.workspace?.revision, "1");
    assert.deepEqual(await route("setup", { scenarioId: "many-records", requestId: "setup-1" }), setup);
    assert.equal(count(sessionId), 200);
    await assert.rejects(route("setup", { scenarioId: "empty", requestId: "setup-1" }), /HTTP 409/);
    await assert.rejects(route("setup", { scenarioId: "not-listed", requestId: "bad-scenario" }), /HTTP 422/);
    await assert.rejects(route("reset", { workspaceId: "someone-else", requestId: "bad-target" }));
    const sibling = { ...scope, sessionId: `${sessionId}-sibling` };
    await controlTestTenant({ configuration, scope: sibling, input: { operation: "setup", scenarioId: "many-records", requestId: "sibling-setup" } });
    database.prepare("DELETE FROM records WHERE session_id = ?").run(sessionId);
    await Promise.all([
      route("reset", { requestId: "reset-1" }),
      controlTestTenant({ configuration, scope: sibling, input: { operation: "reset", requestId: "sibling-reset" } })
    ]);
    assert.equal(count(sessionId), 200);
    assert.equal(count(sibling.sessionId), 200);
    await assert.rejects(route("reset", { requestId: "response-lost" }), /outcome is unverified/);
    const restored = await route("reset", { requestId: "response-lost" });
    assert.equal(restored.workspace?.revision, "3", "response loss must not apply the reset twice");
    assert.equal(count(sibling.sessionId), 200);

    await assert.rejects(controlTestTenant({ configuration, scope, input: { operation: "capabilities" }, fetcher: async () =>
      new Response(JSON.stringify({ ...setup, workspace: { ...setup.workspace, startUrl: "blob:https://app.example.com/workspace" } }))
    }), /startUrl must stay/);

    incorrectScope = true;
    await assert.rejects(route("capabilities"), /different session/);
    incorrectScope = false;
    assert.equal(configuredTestTenantAdapter(configuration, { ...scope, applicationOrigin: "https://pr-1234.example.com" }), undefined);
    assert.equal(configuredTestTenantAdapter(configuration, { ...scope, profileId: "another-profile" }), undefined);
    assert.throws(() => configuredTestTenantAdapter(configuration.replace('"disposable"', '"shared"'), scope), /Invalid BUGSPRAY_TEST_TENANT_ADAPTERS/);
    const captured: string[] = [];
    await assert.rejects(controlTestTenant({ configuration, scope, input: { operation: "capabilities" }, fetcher: async () => new Response("x".repeat(65 * 1024)) }), /exceeds 64 KiB/);
    await assert.rejects(controlTestTenant({ configuration, scope, input: { operation: "capabilities" }, fetcher: async (_url, init) => {
      captured.push(String(init?.redirect));
      throw new Error(token);
    } }), error => error instanceof Error && !error.message.includes(token));
    assert.deepEqual(captured, ["error"]);

    // Stop releases the fixture before reporting success; a late explicit release remains safe.
    await stop();
    assert.equal(count(sessionId), 0);
    assert.equal(database.prepare("SELECT * FROM workspaces WHERE session_id = ?").get(sessionId), undefined);
    assert.equal(count(sibling.sessionId), 200);
    assert.equal((await route("release", { requestId: "late-cleanup" })).workspace, null);
    await assert.rejects(controlTestTenant({ configuration, scope, input: { operation: "setup", scenarioId: "empty", requestId: "racing-setup" } }), /HTTP 409/);
    await assert.rejects(route("reset", { requestId: "after-stop" }), /finished/);
    console.log("test tenant controls: hosted routes, persisted setup/reset/release, concurrent isolation, idempotent response-loss recovery, scope checks and cleanup passed");
  } finally {
    bindings.BUGSPRAY_TEST_TENANT_ADAPTERS = original;
    await new Promise<void>(resolve => server.close(() => resolve()));
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
}
