import path from "node:path";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { createSqliteD1 } from "../apps/server/src/sqlite-d1-self-check.js";
import {
  handleWorkspacePortalRequest,
  rememberWorkspaceForTenantResponse
} from "./workspace-portal.js";

const root = path.resolve(import.meta.dirname, "..");
const initialMigrationPath = path.join(root, "broker-migrations", "0001_initial.sql");
const database = new DatabaseSync(":memory:");
database.exec(await readFile(initialMigrationPath, "utf8"));
const timestamp = new Date().toISOString();
database.prepare(
  "INSERT INTO broker_tenants (id, public_origin, token_hash, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
).run("syncly", "https://syncly.bugspray.io", "syncly-token", 1, timestamp, timestamp);
database.prepare(
  "INSERT INTO broker_tenants (id, public_origin, token_hash, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
).run("paused", "https://paused.bugspray.io", "paused-token", 0, timestamp, timestamp);

const env = {
  CONTROL_DB: createSqliteD1(database),
  BUGSPRAY_PORTAL_PUBLIC_URL: "https://bugspray.io"
};

function workspaceSelectionRequest(workspace: string, origin = "https://bugspray.io") {
  return new Request("https://bugspray.io/workspace", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: origin
    },
    body: new URLSearchParams({ workspace })
  });
}

const chooser = await handleWorkspacePortalRequest(new Request("https://bugspray.io/"), env);
assert.equal(chooser.status, 200);
const chooserHtml = await chooser.text();
assert.match(chooserHtml, /Open your Bugspray workspace/);
assert.match(chooserHtml, /placeholder="your-workspace"/,
  "the workspace selector uses a tenant-neutral placeholder");
assert.equal(chooser.headers.get("X-Bugspray-Surface"), "workspace-portal");
assert.match(chooser.headers.get("Content-Security-Policy") || "", /form-action 'self'/);

const remembered = await handleWorkspacePortalRequest(new Request("https://bugspray.io/", {
  headers: { Cookie: "__Secure-bugspray-last-workspace=syncly" }
}), env);
assert.equal(remembered.status, 302);
assert.equal(remembered.headers.get("Location"), "https://syncly.bugspray.io/");

const chooseAnother = await handleWorkspacePortalRequest(new Request("https://bugspray.io/choose", {
  headers: { Cookie: "__Secure-bugspray-last-workspace=syncly" }
}), env);
assert.equal(chooseAnother.status, 200);
assert.match(await chooseAnother.text(), /Open your Bugspray workspace/);

const malformedCookie = await handleWorkspacePortalRequest(new Request("https://bugspray.io/", {
  headers: { Cookie: "__Secure-bugspray-last-workspace=%E0%A4%A" }
}), env);
assert.equal(malformedCookie.status, 200);
assert.match(await malformedCookie.text(), /Open your Bugspray workspace/);

const selected = await handleWorkspacePortalRequest(workspaceSelectionRequest("syncly"), env);
assert.equal(selected.status, 303);
assert.equal(selected.headers.get("Location"), "https://syncly.bugspray.io/");
assert.match(selected.headers.get("Set-Cookie") || "", /__Secure-bugspray-last-workspace=syncly/);
assert.match(selected.headers.get("Set-Cookie") || "", /Domain=bugspray\.io/);
assert.match(selected.headers.get("Set-Cookie") || "", /HttpOnly/);

const unknown = await handleWorkspacePortalRequest(workspaceSelectionRequest("lumon"), env);
assert.equal(unknown.status, 404);
assert.match(await unknown.text(), /could not find that workspace/i);

const crossSite = await handleWorkspacePortalRequest(
  workspaceSelectionRequest("syncly", "https://example.com"),
  env
);
assert.equal(crossSite.status, 403);

const unavailableRemembered = await handleWorkspacePortalRequest(new Request("https://bugspray.io/", {
  headers: { Cookie: "__Secure-bugspray-last-workspace=paused" }
}), env);
assert.equal(unavailableRemembered.status, 200);
assert.match(await unavailableRemembered.text(), /remembered workspace is no longer available/i);
assert.match(unavailableRemembered.headers.get("Set-Cookie") || "", /Max-Age=0/);

const alias = await handleWorkspacePortalRequest(
  new Request("https://www.bugspray.io/choose?from=bookmark"),
  env
);
assert.equal(alias.status, 308);
assert.equal(alias.headers.get("Location"), "https://bugspray.io/choose?from=bookmark");

const wrongHost = await handleWorkspacePortalRequest(new Request("https://syncly.bugspray.io/"), env);
assert.equal(wrongHost.status, 421);

const tenantPage = rememberWorkspaceForTenantResponse(
  new Response("<h1>Bugspray</h1>", {
    headers: { "Content-Type": "text/html; charset=utf-8" }
  }),
  "syncly",
  env.BUGSPRAY_PORTAL_PUBLIC_URL
);
assert.match(tenantPage.headers.get("Set-Cookie") || "", /__Secure-bugspray-last-workspace=syncly/);

const apiResponse = rememberWorkspaceForTenantResponse(
  Response.json({ ok: true }),
  "syncly",
  env.BUGSPRAY_PORTAL_PUBLIC_URL
);
assert.equal(apiResponse.headers.get("Set-Cookie"), null);

console.log("workspace portal self-check passed");
