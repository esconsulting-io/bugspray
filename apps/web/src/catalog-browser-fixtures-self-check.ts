import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { chromium, type Browser } from "@playwright/test";
import { mockReadOnlyCatalogResponse } from "./catalog-browser-fixtures.js";

let resetReads = false, reads = 0, writes = 0;
const original = { name: "Synthetic record", capabilities: { canUpdate: true, canArchive: true } };
const server = createServer((request, response) => {
  if (request.url === "/") { response.end("<!doctype html><title>Fixture check</title>"); return; }
  response.setHeader("Content-Type", "application/json");
  if (request.method === "POST") { writes++; response.end(JSON.stringify({ saved: true })); return; }
  if (request.url === "/api/error") { response.writeHead(503); response.end("{}"); return; }
  if (request.url === "/api/malformed") { response.end("{}"); return; }
  if (request.url === "/api/record?scope=other") { response.end(JSON.stringify(original)); return; }
  reads++;
  if (resetReads) { request.socket.destroy(); return; }
  response.end(JSON.stringify(original));
});
server.listen(0, "127.0.0.1"); await once(server, "listening");
const address = server.address(); assert.ok(address && typeof address === "object");
const base = `http://127.0.0.1:${address.port}`, target = `${base}/api/record?scope=selected`;
let browser: Browser | undefined;
try {
  browser = await chromium.launch();
  const page = await browser.newPage(); await page.goto(base);
  await mockReadOnlyCatalogResponse(page, target);
  assert.equal(reads, 1);
  // A live route.fetch proxy would now fail with the same ECONNRESET as CI.
  resetReads = true;
  for (let attempt = 0; attempt < 3; attempt++) {
    const value = await page.evaluate(async url => (await fetch(url)).json(), target);
    assert.deepEqual(value, { ...original, capabilities: { canUpdate: false, canArchive: false } });
    await page.reload();
  }
  assert.equal(reads, 1, "Browser requests must not proxy another backend read");
  await assert.rejects(fetch(target, { signal: AbortSignal.timeout(2_000) }), /fetch failed/, "The injected backend connection reset must be real");
  assert.deepEqual(await page.evaluate(async url => (await fetch(url)).json(), `${base}/api/record?scope=other`), original, "Other query scopes must remain live");
  assert.deepEqual(await page.evaluate(async url => (await fetch(url, { method: "POST" })).json(), target), { saved: true });
  assert.equal(writes, 1, "Read-only snapshots must not intercept mutations");
  await page.evaluate(async url => {
    const controller = new AbortController();
    const pending = fetch(url, { signal: controller.signal }).catch(() => null);
    controller.abort(); await pending;
  }, target);
  await page.unrouteAll({ behavior: "wait" });
  resetReads = false;
  assert.deepEqual(await page.evaluate(async url => (await fetch(url)).json(), target), original, "Cleanup must restore live responses");
  await assert.rejects(mockReadOnlyCatalogResponse(page, `${base}/api/error`), /HTTP 503/);
  await assert.rejects(mockReadOnlyCatalogResponse(page, `${base}/api/malformed`), /declare capabilities/);
} finally {
  await browser?.close();
  const closed = once(server, "close"); server.close(); server.closeAllConnections(); await closed;
}
console.log("Catalog read-only fixtures survive backend resets, preserve query/write boundaries and drain before navigation");
