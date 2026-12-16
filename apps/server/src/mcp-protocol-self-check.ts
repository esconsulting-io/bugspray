import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { unsupportedMcpProtocolError } from "./mcp-protocol.js";
import { availablePort, startTestServer, waitForServer } from "./self-check-utils.js";
import { checkPreflightMcp, preflightBroker } from "./preflight-mcp-self-check.js";
import { preflightMcpToolNames } from "./mcp-tools.fixture.js";

const root = path.resolve(import.meta.dirname, "../../..");
const requested = "2026-07-28";
const probe = { jsonrpc: "2.0", id: "discover-1", method: "server/discover" };
const token = "protocol-test-service-token-with-no-real-access";

await test("unsupported versions advertise the installed protocol contract and preserve string IDs", () => {
  for (const version of [requested, "1900-01-01", ""]) {
    assert.deepEqual(unsupportedMcpProtocolError(version, probe), {
      jsonrpc: "2.0", id: probe.id,
      error: { code: -32022, message: "Unsupported protocol version", data: { supported: SUPPORTED_PROTOCOL_VERSIONS, requested: version } }
    });
  }
});
await test("hosted raw bodies preserve numeric IDs for methods other than discovery", () => {
  const body = new TextEncoder().encode(JSON.stringify({ ...probe, id: 7, method: "tools/list" })).buffer;
  assert.equal(unsupportedMcpProtocolError(requested, body)?.id, 7);
});
await test("supported or omitted protocol headers continue through the SDK", () => {
  for (const version of [...SUPPORTED_PROTOCOL_VERSIONS, null, undefined]) {
    assert.equal(unsupportedMcpProtocolError(version, probe), null);
  }
});
await test("malformed messages remain the SDK's responsibility", () => {
  for (const body of [null, [], {}, { id: 1 }, new TextEncoder().encode("{").buffer]) {
    assert.equal(unsupportedMcpProtocolError(requested, body), null);
  }
});

type Send = (body: unknown, headers?: Record<string, string>) => Promise<Response>;
async function rpc(response: Response) {
  const body = await response.text();
  return JSON.parse(body.startsWith("event:") ? body.split("\n").find((line) => line.startsWith("data: "))!.slice(6) : body);
}

/** Exercise authorization, negotiation, and actual tool listing through one public MCP adapter. */
async function assertConnection(send: Send) {
  assert.equal((await send(probe, { "MCP-Protocol-Version": requested })).status, 401);
  assert.equal((await send(probe, {
    Authorization: `Bearer ${token}`, Origin: "https://foreign.example", "MCP-Protocol-Version": requested
  })).status, 403);
  const headers = { Authorization: `Bearer ${token}`, "MCP-Protocol-Version": requested };
  const rejected = await send(probe, headers);
  assert.equal(rejected.status, 400);
  const error = await rpc(rejected);
  assert.deepEqual(error, unsupportedMcpProtocolError(requested, probe));
  assert.ok(error);
  const version = error.error.data.supported[0];
  const legacyHeaders = { ...headers, "MCP-Protocol-Version": version };
  const initialized = await send({
    jsonrpc: "2.0", id: 2, method: "initialize",
    params: { protocolVersion: version, capabilities: {}, clientInfo: { name: "protocol-check", version: "1" } }
  }, legacyHeaders);
  assert.equal(initialized.status, 200);
  assert.equal((await rpc(initialized)).result.protocolVersion, version);
  const tools = await send({ jsonrpc: "2.0", id: 3, method: "tools/list" }, legacyHeaders);
  assert.equal(tools.status, 200);
  const names = (await rpc(tools)).result.tools.map((tool: { name: string }) => tool.name);
  assert.ok(names.includes("get_reporting_guide"));
  for (const name of preflightMcpToolNames) assert.ok(!names.includes(name), "Service tokens cannot access receipts");
  const other = { jsonrpc: "2.0", id: 4, method: "tools/list" };
  assert.deepEqual(await rpc(await send(other, headers)), unsupportedMcpProtocolError(requested, other));
}

await test("Node MCP authenticates before version rejection and negotiates a usable legacy connection", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "bugspray-protocol-"));
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const server = startTestServer(root, {
    HOST: "127.0.0.1", PORT: String(port), QA_SUITE_DATA_DIR: dataDir, QA_SUITE_API_ONLY: "1",
    QA_SUITE_TOKEN: token, BUGSPRAY_ADMIN_PASSWORD: "synthetic-password", QA_SUITE_PUBLIC_URL: "https://protocol.bugspray.io"
  });
  try {
    await waitForServer(server.child, base, server.output);
    await assertConnection((body, headers) => fetch(`${base}/mcp`, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(body)
    }));
  } finally {
    server.child.kill("SIGTERM");
    await new Promise<void>((resolve) => server.child.exitCode !== null ? resolve() : server.child.once("exit", () => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

await test("hosted MCP authenticates before version rejection and negotiates a usable legacy connection", async () => {
  const require = createRequire(import.meta.resolve("wrangler"));
  const { build } = require("esbuild");
  const { Miniflare } = require("miniflare");
  const bundle = await build({
    entryPoints: [path.join(root, "cloudflare/worker.ts")], bundle: true, write: false,
    format: "esm", platform: "node", target: "es2022", conditions: ["workerd", "worker", "browser"],
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire('file:///worker.js');" },
    external: ["node:*", "cloudflare:*"]
  });
  const broker = preflightBroker();
  const worker = new Miniflare({
    modules: true, script: bundle.outputFiles[0].text, compatibilityDate: "2026-07-13", compatibilityFlags: ["nodejs_compat"],
    serviceBindings: { INTEGRATION_BROKER: broker.fetch },
    d1Databases: ["DB"], bindings: {
      ...broker.bindings,
      BUGSPRAY_TENANT_ID: "protocol", BUGSPRAY_TENANT_NAME: "Protocol check", QA_SUITE_TOKEN: token,
      BUGSPRAY_ADMIN_PASSWORD: "synthetic-password",
      QA_SUITE_PUBLIC_URL: "https://protocol.bugspray.io", BUGSPRAY_DATA_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
    }
  });
  try {
    const send: Send = (body, headers) => worker.dispatchFetch("https://protocol.bugspray.io/mcp", {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(body)
    });
    await assertConnection(send);
    await test("OAuth members can submit and inspect preflight receipts through the hosted worker", async () => {
      await checkPreflightMcp(await worker.getD1Database("DB"), broker.policy, async (body, headers) => {
        const response = await send(body, headers);
        assert.equal(response.status, 200);
        return rpc(response);
      });
    });
  } finally { await worker.dispose(); }
});
