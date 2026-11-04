import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { request } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium } from "@playwright/test";
import { createLocalBoundary, requiresRemoteAuthentication } from "./local-boundary.js";
import { createAccessControl } from "./access.js";
import { parseFindingMetadata } from "./validation.js";
import { availablePort, startTestServer, waitForServer } from "./self-check-utils.js";

assert.equal(requiresRemoteAuthentication("127.0.0.1", ""), false);
assert.equal(requiresRemoteAuthentication("::1", "http://localhost:3737"), false);
for (const [host, origin] of [["0.0.0.0", ""], ["::", ""], ["192.168.1.2", ""], ["localhost", "https://review.example"]]) {
  assert.equal(requiresRemoteAuthentication(host, origin), true);
}

// The boundary runs before parsing uploads or invoking API/MCP handlers. Tokens
// are verified, rather than inferred from the presence of Authorization.
const port = await availablePort();
const base = `http://127.0.0.1:${port}`;
const token = "boundary-test-configured-service-credential";
const control = createAccessControl({
  enabled: false, adminPassword: "", apiToken: token, publicOrigin: "", secureCookie: false,
  serviceTokenVerifier: async (value, method, pathname) =>
    value === "managed-test-credential" && method === "POST" && pathname === "/api/findings"
      ? { id: "test", name: "Test agent" } : null
});
const app = express();
app.set("trust proxy", 1);
app.use(createLocalBoundary({ host: "127.0.0.1", port, publicOrigin: "https://review.example", hasServiceCredential: control.hasServiceCredential }));
app.all(["/api/findings", "/mcp", "/api/session"], (_req, res) => res.sendStatus(204));
const listener = app.listen(port, "127.0.0.1");
await once(listener, "listening");
try {
  for (const route of ["/api/findings", "/mcp", "/api/session"]) {
    for (const headers of <Record<string, string>[]>[
      { Origin: "https://foreign.example" },
      { Origin: "null" },
      { "Sec-Fetch-Site": "cross-site" },
      { "Sec-Fetch-Site": "same-site" },
      { Origin: "https://foreign.example", Authorization: "Bearer arbitrary" },
      { Origin: "https://review.example", "Sec-Fetch-Site": "cross-site" }
    ]) assert.equal((await fetch(base + route, { method: "POST", headers })).status, 403);
    assert.equal((await fetch(base + route, { method: "POST" })).status, 204);
    assert.equal((await fetch(base + route, { method: "POST", headers: { Origin: "https://review.example", "Sec-Fetch-Site": "same-origin" } })).status, 204);
    assert.equal((await fetch(base + route, { method: "POST", headers: { Origin: "https://foreign.example", Authorization: `Bearer ${token}` } })).status, 204);
  }
  assert.equal((await fetch(base + "/api/findings", { method: "POST", headers: { Origin: "https://foreign.example", Authorization: "Bearer managed-test-credential" } })).status, 204);
  assert.equal((await fetch(base + "/api/session", { method: "POST", headers: { Origin: "https://foreign.example", Authorization: "Bearer managed-test-credential" } })).status, 403);
  for (const host of ["evil.example", `evil.example:${port}`, "localhost:1", `127.0.0.2:${port}`]) {
    assert.equal(await rawStatus(base + "/mcp", { Host: host, "X-Forwarded-Host": "review.example", Authorization: `Bearer ${token}` }), 403);
  }
  for (const host of [`localhost:${port}`, `[::1]:${port}`, "review.example"]) {
    assert.equal(await rawStatus(base + "/mcp", { Host: host, "X-Forwarded-Host": "evil.example" }), 204);
  }
} finally {
  await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
}

// Default HTTP loopback ports normalize without broadening an explicitly
// configured HTTPS public origin that happens to use port 80.
const authorityApp = express();
authorityApp.use(createLocalBoundary({ host: "127.0.0.1", port: 80, publicOrigin: "https://review.example:80", hasServiceCredential: async () => false }));
authorityApp.get("/", (_req, res) => res.sendStatus(204));
const authorityListener = authorityApp.listen(0, "127.0.0.1");
await once(authorityListener, "listening");
const authorityAddress = authorityListener.address();
assert(authorityAddress && typeof authorityAddress === "object");
try {
  const target = `http://127.0.0.1:${authorityAddress.port}/`;
  assert.equal(await rawStatus(target, { Host: "localhost" }), 204);
  assert.equal(await rawStatus(target, { Host: "localhost:80" }), 204);
  assert.equal(await rawStatus(target, { Host: "review.example:80" }), 204);
  assert.equal(await rawStatus(target, { Host: "review.example" }), 403);
} finally {
  await new Promise<void>((resolve, reject) => authorityListener.close((error) => error ? reject(error) : resolve()));
}

// Exercise the real password-free development adapter and an actual Chromium
// multipart navigation, including a harmless .ts attachment. Nothing executes.
const root = path.resolve(import.meta.dirname, "../../..");
for (const env of [
  { HOST: "0.0.0.0", QA_SUITE_PUBLIC_URL: "", NODE_ENV: "development" },
  { HOST: "::", QA_SUITE_PUBLIC_URL: "", NODE_ENV: "development" },
  { HOST: "127.0.0.1", QA_SUITE_PUBLIC_URL: "https://review.example", NODE_ENV: "development" },
  { HOST: "127.0.0.1", QA_SUITE_PUBLIC_URL: "https://review.example", NODE_ENV: "production" }
]) {
  const rejected = startTestServer(root, { ...env, BUGSPRAY_ADMIN_PASSWORD: "", QA_SUITE_TOKEN: "" });
  const [code] = await once(rejected.child, "exit");
  assert.notEqual(code, 0);
  assert.match(rejected.output(), /BUGSPRAY_ADMIN_PASSWORD must contain at least 12/);
}
const metadata = {
  title: "Synthetic local boundary finding",
  description: ["What happened:", "Expected behavior:", "Actual behavior:", "User impact:", "Evidence:"].map((section) => `${section} Synthetic boundary verification.`).join("\n\n"),
  analysis: "Synthetic fixture to verify request boundaries without executing code.",
  analysisConfidence: "medium", url: "https://synthetic.example/settings", severity: 3,
  reproSteps: ["Open the synthetic form", "Submit the synthetic form"],
  tags: ["synthetic"], notifySlack: false, reproValidationRequired: false
};
parseFindingMetadata(JSON.stringify(metadata));
const directory = await mkdtemp(path.join(tmpdir(), "bugspray-boundary-"));
const runtimePort = await availablePort();
const runtimeBase = `http://127.0.0.1:${runtimePort}`;
const runtime = startTestServer(root, {
  HOST: "127.0.0.1", PORT: String(runtimePort), NODE_ENV: "development",
  QA_SUITE_API_ONLY: "1", QA_SUITE_DATA_DIR: directory,
  BUGSPRAY_ADMIN_PASSWORD: "", QA_SUITE_TOKEN: "", QA_SUITE_PUBLIC_URL: "",
  BUGSPRAY_ENABLE_REPRO_EXECUTION: ""
});
try {
  await waitForServer(runtime.child, runtimeBase, runtime.output);
  assert.equal((await fetch(runtimeBase + "/api/settings")).status, 200);
  const settings = await (await fetch(runtimeBase + "/api/settings")).json() as { reproExecutionAvailable: boolean };
  assert.equal(settings.reproExecutionAvailable, false);
  assert.equal(await rawStatus(runtimeBase + "/api/settings", { Host: "audit.invalid", Origin: "http://audit.invalid" }), 403);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route("http://audit.invalid/", (route) => route.fulfill({ contentType: "text/html", body: `<form action="${runtimeBase}/api/findings" method="post" enctype="multipart/form-data"><input name="metadata"><input type="file" name="reproScript"><button>Submit</button></form>` }));
    await page.goto("http://audit.invalid/");
    await page.locator("input[name=metadata]").fill(JSON.stringify(metadata));
    await page.locator("input[type=file]").setInputFiles({ name: "harmless.ts", mimeType: "text/plain", buffer: Buffer.from("// synthetic boundary test; no executable code") });
    const response = page.waitForResponse((response) => response.url() === runtimeBase + "/api/findings");
    await page.locator("button").click();
    assert.equal((await response).status(), 403);
    // Same-origin browser writes reach validation and settings updates normally.
    await page.goto(runtimeBase + "/api/settings");
    const status = await page.evaluate(async () => (await fetch("/api/settings", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ appBaseUrl: "https://synthetic.example" }) })).status);
    assert.equal(status, 200);
  } finally { await browser.close(); }
  const findings = await (await fetch(runtimeBase + "/api/findings")).json() as { findings: unknown[] };
  assert.equal(findings.findings.length, 0);
  const db = new DatabaseSync(path.join(directory, "qa.sqlite"));
  try {
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM repro_runs").get() as { count: number }).count, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM artifacts").get() as { count: number }).count, 0);
  } finally { db.close(); }
  const form = new FormData();
  form.set("metadata", JSON.stringify(metadata));
  form.set("reproScript", new Blob(["// harmless synthetic fixture"]), "harmless.ts");
  const accepted = await fetch(runtimeBase + "/api/findings", { method: "POST", body: form, headers: { Origin: runtimeBase } });
  assert.equal(accepted.status, 201);
  const finding = await accepted.json() as { id: string };
  assert.equal((await fetch(`${runtimeBase}/api/findings/${finding.id}/repro`, { method: "POST", headers: { Origin: runtimeBase } })).status, 409);
  const after = new DatabaseSync(path.join(directory, "qa.sqlite"));
  try { assert.equal((after.prepare("SELECT COUNT(*) AS count FROM repro_runs").get() as { count: number }).count, 0); }
  finally { after.close(); }
} finally {
  runtime.child.kill("SIGTERM");
  await once(runtime.child, "exit");
  await rm(directory, { recursive: true, force: true });
}
// A development reverse proxy still activates authentication. A real configured
// service token can submit from a CLI without relying on cookies or browser Origin.
const remoteDirectory = await mkdtemp(path.join(tmpdir(), "bugspray-boundary-remote-"));
const remotePort = await availablePort();
const remoteBase = `http://127.0.0.1:${remotePort}`;
const remote = startTestServer(root, {
  HOST: "0.0.0.0", PORT: String(remotePort), NODE_ENV: "development",
  QA_SUITE_API_ONLY: "1", QA_SUITE_DATA_DIR: remoteDirectory,
  BUGSPRAY_ADMIN_PASSWORD: "synthetic-test-password", QA_SUITE_TOKEN: token,
  QA_SUITE_PUBLIC_URL: "https://review.example", BUGSPRAY_ENABLE_REPRO_EXECUTION: ""
});
try {
  await waitForServer(remote.child, remoteBase, remote.output);
  assert.equal((await fetch(remoteBase + "/api/settings")).status, 401);
  assert.equal(await rawStatus(remoteBase + "/api/settings", { Host: "review.example", "X-Forwarded-Proto": "https" }), 401);
  assert.equal(await rawStatus(remoteBase + "/api/settings", { Host: "evil.example", "X-Forwarded-Host": "review.example", Authorization: `Bearer ${token}` }), 403);
  const submit = (authorization: string, origin?: string) => fetch(remoteBase + "/api/agent-feedback", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: authorization, ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify({ feedback: "Synthetic authenticated boundary check.", agentName: "boundary-check" })
  });
  assert.equal((await submit("Bearer arbitrary", "https://foreign.example")).status, 403);
  assert.equal((await submit(`Bearer ${token}`)).status, 201);
  assert.equal((await submit(`Bearer ${token}`, "https://foreign.example")).status, 201);
} finally {
  remote.child.kill("SIGTERM");
  await once(remote.child, "exit");
  await rm(remoteDirectory, { recursive: true, force: true });
}
console.log("Local boundary self-check passed.");

function rawStatus(url: string, headers: Record<string, string>) {
  return new Promise<number>((resolve, reject) => {
    const req = request(url, { headers }, (res) => { res.resume(); resolve(res.statusCode!); });
    req.on("error", reject);
    req.end();
  });
}
