import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createBugsprayMcpServer } from "../../server/src/mcp.js";
import { discoveryEnvironmentSchema, discoveryFilesSchema, MAX_DISCOVERY_UPLOAD_BYTES } from "../../shared/discovery-controls.js";

const textFile = "name,notes\nAcme Studio,\"Montréal ☕\"\n";
assert.equal(discoveryFilesSchema.parse([{ name: "accounts.csv", mimeType: "text/csv", content: textFile }])[0].encoding, "utf8");
for (const value of ["../accounts.csv", "accounts\u0000.csv", "folder/accounts.csv"]) {
  assert.equal(discoveryFilesSchema.safeParse([{ name: value, mimeType: "text/csv", content: "" }]).success, false);
}
assert.equal(discoveryFilesSchema.safeParse([{ name: "data.bin", mimeType: "application/octet-stream", content: "%%%=", encoding: "base64" }]).success, false);
const maximumBinary = Buffer.alloc(MAX_DISCOVERY_UPLOAD_BYTES).toString("base64");
assert.equal(discoveryFilesSchema.parse([{ name: "limit.bin", mimeType: "application/octet-stream", content: maximumBinary, encoding: "base64" }])[0].content, maximumBinary);
assert.equal(discoveryFilesSchema.safeParse([{ name: "invalid.bin", mimeType: "application/octet-stream", content: maximumBinary.slice(0, -1) + "!", encoding: "base64" }]).success, false);
assert.equal(discoveryFilesSchema.safeParse([{ name: "truncated.bin", mimeType: "application/octet-stream", content: "AA=", encoding: "base64" }]).success, false);
assert.equal(discoveryFilesSchema.safeParse([{ name: "large.txt", mimeType: "text/plain", content: "é".repeat(MAX_DISCOVERY_UPLOAD_BYTES) }]).success, false);
assert.equal(discoveryEnvironmentSchema.safeParse({ timezoneId: "not/a/timezone" }).success, false);
assert.equal(discoveryEnvironmentSchema.safeParse({ viewport: { width: 10, height: 720 } }).success, false);

const fixture = createServer((request, response) => {
  if (request.url === "/login") return void response.end("<h1>Sign in</h1>");
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><h1>Import accounts</h1>
    <label>Accounts file<input type="file" multiple></label><pre id="uploaded"></pre>
    <button id="export">Export accounts</button><button id="binary">Export binary</button>
    <button id="touch">Touch action</button><p id="pointer"></p><button id="chooser">Upload via chooser</button>
    <pre id="environment"></pre><p id="saved"></p>
    <script>
      document.cookie = 'fixture-session=preserved; path=/';
      document.querySelector('#saved').textContent = 'Session: ' + document.cookie;
      document.querySelector('#environment').textContent = JSON.stringify({
        width: innerWidth, locale: navigator.language, touch: navigator.maxTouchPoints,
        zone: Intl.DateTimeFormat().resolvedOptions().timeZone, time: new Date().toISOString(),
        dark: matchMedia('(prefers-color-scheme: dark)').matches
      });
      async function inspectFiles(e) {
        const files = await Promise.all([...e.target.files].map(async f => ({ name: f.name, size: f.size, bytes: [...new Uint8Array(await f.arrayBuffer())] })));
        document.querySelector('#uploaded').textContent = JSON.stringify(files);
      }
      document.querySelector('input').onchange = inspectFiles;
      document.querySelector('#touch').onpointerdown = e => document.querySelector('#pointer').textContent = 'Pointer: ' + e.pointerType;
      document.querySelector('#chooser').onclick = () => {
        const input = document.createElement('input'); input.type = 'file'; input.onchange = inspectFiles; input.click();
      };
      function save(content, name) {
        const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([content]));
        a.download = name; a.click(); URL.revokeObjectURL(a.href);
      }
      document.querySelector('#export').onclick = () => save(${JSON.stringify(textFile)}, 'accounts.csv');
      document.querySelector('#binary').onclick = () => save(new Uint8Array([0,255,128,42]), 'export.bin');
    </script>`);
});
fixture.listen(0, "127.0.0.1");
await once(fixture, "listening");
const origin = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
const reserve = createServer();
reserve.listen(0, "127.0.0.1");
await once(reserve, "listening");
const port = (reserve.address() as { port: number }).port;
await new Promise<void>(resolve => reserve.close(() => resolve()));
const directory = await mkdtemp(path.join(tmpdir(), "bugspray-discovery-controls-"));
const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("./discovery-controls-browser-fixture.ts", import.meta.url))], {
  cwd: directory,
  env: { ...process.env, PORT: String(port), QA_DISCOVERY_TEST_ORIGIN: origin },
  stdio: ["ignore", "pipe", "pipe"]
});
let diagnostics = "";
child.stdout.on("data", chunk => { diagnostics += chunk.toString(); });
child.stderr.on("data", chunk => { diagnostics += chunk.toString(); });
const base = `http://127.0.0.1:${port}`;
async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean, timeout = 30_000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (ready(value)) return value;
    if (child.exitCode !== null) throw new Error(`Discovery runner exited: ${diagnostics}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for discovery: ${diagnostics}`);
}
const server = createBugsprayMcpServer({ authenticatedDiscovery: true, localAuthentication: false, apiToken: "",
  apiRequest: async (pathname, init) => {
    if (pathname === "/mcp-activity") return {};
    const route = pathname.endsWith("/action") ? "/action" : pathname.replace("/discovery-sessions/local", "");
    const response = await fetch(`${base}${route}`, init);
    const body = await response.json() as Record<string, unknown>;
    if (!response.ok) throw new Error(String(body.error));
    return body;
  }
});
const client = new Client({ name: "discovery-controls-check", version: "1" });
const [a, b] = InMemoryTransport.createLinkedPair();
await server.connect(b);
await client.connect(a);
async function tool(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: { sessionId: "local", ...args } });
  assert.ok(!result.isError, JSON.stringify(result));
  const body = result.structuredContent as Record<string, any>;
  if (typeof body.snapshot === "string") body.snapshot = body.snapshot.replace(/\\"/g, '"');
  return body;
}
async function snapshot() { return tool("browser_snapshot"); }
const locator = { by: "label", value: "Accounts file" };
try {
  await until(() => fetch(`${base}/health`).then(r => r.json() as Promise<{ ok: boolean }>).catch(() => ({ ok: false })), value => value.ok === true);
  assert.match(String((await snapshot()).snapshot), /Import accounts/);
  const environment = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    locale: "de-DE", timezoneId: "America/New_York", colorScheme: "dark", fixedTime: "2026-03-08T06:59:00Z" };
  const changed = await tool("browser_set_environment", { environment });
  assert.equal(changed.environment.viewport.width, 390);
  assert.match(changed.snapshot, /"width":390/);
  assert.match(changed.snapshot, /"locale":"de-DE"/);
  assert.match(changed.snapshot, /"touch":1/);
  assert.match(changed.snapshot, /"zone":"America\/New_York"/);
  assert.match(changed.snapshot, /2026-03-08T06:59:00.000Z/);
  assert.match(changed.snapshot, /"dark":true/);
  assert.match(changed.snapshot, /fixture-session=preserved/);
  await tool("browser_tap", { locator: { by: "role", role: "button", name: "Touch action" } });
  assert.match(String((await snapshot()).snapshot), /Pointer: touch/);

  const bytes = Buffer.from(textFile);
  await tool("browser_upload_files", { locator, files: [{ name: "accounts.csv", mimeType: "text/csv", content: textFile }] });
  await until(snapshot, value => String(value.snapshot).includes(JSON.stringify([...bytes])));
  await tool("browser_upload_files", { locator: { by: "role", role: "button", name: "Upload via chooser" }, viaChooser: true,
    files: [{ name: "chooser.csv", mimeType: "text/csv", content: textFile }] });
  await until(snapshot, value => String(value.snapshot).includes("chooser.csv"));
  await tool("browser_upload_files", { locator, files: [{ name: "binary.bin", mimeType: "application/octet-stream", content: "AP+AKg==", encoding: "base64" }] });
  await until(snapshot, value => String(value.snapshot).includes("[0,255,128,42]"));
  // This crosses the runner's old 64-KiB JSON ceiling without relying on external fixture paths.
  await tool("browser_upload_files", { locator, files: [{ name: "large.csv", mimeType: "text/csv", content: "a".repeat(70_000) }] });
  await until(snapshot, value => String(value.snapshot).includes('"size":70000'));
  await tool("browser_upload_files", { locator, files: [] });
  await until(snapshot, value => String(value.snapshot).includes('"[]"'));

  await tool("browser_click", { locator: { by: "role", role: "button", name: "Export accounts" } });
  const completed = await until(() => tool("browser_list_downloads"), value => value.downloads[0]?.status === "complete");
  const download = completed.downloads[0];
  assert.equal(download.filename, "accounts.csv");
  assert.equal(download.sha256, createHash("sha256").update(bytes).digest("hex"));
  const first = await tool("browser_read_download", { downloadId: download.id, maxBytes: 5 });
  assert.equal(first.content, textFile.slice(0, 5));
  assert.equal(first.eof, false);
  const rest = await tool("browser_read_download", { downloadId: download.id, offset: first.nextOffset, encoding: "base64" });
  assert.deepEqual(Buffer.concat([Buffer.from(first.content), Buffer.from(rest.content, "base64")]), bytes);
  assert.equal(rest.eof, true);
  const missing = await client.callTool({ name: "browser_read_download", arguments: { sessionId: "local", downloadId: "another-session-file" } });
  assert.equal(missing.isError, true);

  await tool("browser_start_recording");
  const recorded = await snapshot();
  assert.equal(recorded.environment.timezoneId, environment.timezoneId);
  assert.match(recorded.snapshot, /2026-03-08T06:59:00.000Z/);
  const recordingResponse = await fetch(`${base}/recording/stop`, { method: "POST" });
  assert.equal(recordingResponse.status, 200);
  assert.ok((await recordingResponse.arrayBuffer()).byteLength > 0);
  // Download bytes survive the context replacement used by recording and environment changes.
  assert.equal((await tool("browser_read_download", { downloadId: download.id })).content, textFile);
  const [reset, concurrentRead] = await Promise.all([
    tool("browser_set_environment", { environment: {} }),
    tool("browser_snapshot")
  ]);
  assert.equal(reset.environment.viewport.width, 1280);
  assert.equal(reset.environment.fixedTime, null);
  assert.match(concurrentRead.snapshot, /Import accounts/);
  assert.doesNotMatch(reset.snapshot, /2026-03-08T06:59:00.000Z/);
  assert.equal((await tool("browser_read_download", { downloadId: download.id })).content, textFile);
  await tool("browser_click", { locator: { by: "role", role: "button", name: "Export binary" } });
  const binary = await until(() => tool("browser_list_downloads"), value => value.downloads[1]?.status === "complete");
  assert.equal((await tool("browser_read_download", { downloadId: binary.downloads[1].id, encoding: "base64" })).content, "AP+AKg==");
  console.log("discovery controls: schema boundaries, environment/auth/clock, UTF-8 and binary uploads, large transport, clearing, download integrity/paging, context restart, and interleaving passed");
} finally {
  await client.close();
  await server.close();
  child.kill("SIGTERM");
  await once(child, "exit");
  await new Promise<void>(resolve => fixture.close(() => resolve()));
  await rm(directory, { recursive: true, force: true });
}
