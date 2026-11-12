import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import type { Settings } from "../../shared/types.js";
import { createUiPreviewRouter } from "./ui-preview.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bugspray-ui-preview-"));
const getSettings = () => ({ reproTimeoutSeconds: 120 } as Settings);
fs.writeFileSync(path.join(dir, "ui-preview.json"), JSON.stringify({
  "/api/settings": { githubConnected: true, reproExecutionAvailable: false },
  "/api/integrations/github/repositories": { repositories: [{ id: 101 }] }
}));
const app = express();
app.use(createUiPreviewRouter(dir, getSettings));
app.use((_req, res) => res.status(204).end());
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
try {
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const settings = await fetch(`${base}/api/settings`);
  assert.equal(settings.headers.get("X-Bugspray-Preview"), "1");
  assert.deepEqual(await settings.json(), { reproTimeoutSeconds: 120, githubConnected: true, reproExecutionAvailable: false });
  assert.equal((await fetch(`${base}/api/integrations/github/repositories`)).status, 200);
  for (const [method, route] of [["PATCH", "/api/settings"], ["POST", "/api/findings/demo/github"],
    ["POST", "/api/findings/demo/fix"],
    ["POST", "/api/findings/demo/repro"], ["GET", "/api/integrations/slack/install"],
    ["POST", "/api/auth-profiles/demo/authenticate"]]) {
    assert.equal((await fetch(`${base}${route}`, { method })).status, 409, route);
  }
  assert.equal((await fetch(`${base}/api/findings/demo/comments`, { method: "POST" })).status, 204);
  assert.equal((await fetch(`${base}/api/findings/demo/fix`)).status, 204);
  assert.equal((await fetch(`${base}/api/findings/demo`, { method: "PATCH" })).status, 204);
  const previous = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    assert.throws(() => createUiPreviewRouter(dir, getSettings), /cannot run in production/);
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
} finally {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  fs.rmSync(dir, { recursive: true });
}
console.log("UI preview self-check passed");
