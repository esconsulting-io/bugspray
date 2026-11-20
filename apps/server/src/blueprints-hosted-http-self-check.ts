import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getPlatformProxy, unstable_splitSqlQuery } from "wrangler";
import { pngBase64 } from "./blueprints-self-check.js";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import { createWorkerApp } from "./worker-app.js";

/** Blueprint example images uploaded and served over the hosted worker's real HTTP app, with D1 and R2. */

const root = path.resolve(import.meta.dirname, "../../..");
const directory = await mkdtemp(path.join(tmpdir(), "bugspray-blueprints-http-"));
const configPath = path.join(directory, "wrangler.json");
await writeFile(configPath, JSON.stringify({ name: "blueprints-http-check", compatibility_date: "2026-07-13", r2_buckets: [{ binding: "ARTIFACTS", bucket_name: "blueprints-http-check" }],
  d1_databases: [{ binding: "DB", database_name: "blueprints-http-check", database_id: "00000000-0000-0000-0000-000000000068" }] }));
const proxy = await getPlatformProxy<{ DB: D1Database; ARTIFACTS: R2Bucket }>({ configPath, envFiles: [], remoteBindings: false, persist: { path: path.join(directory, "state") } });
try {
  const db = proxy.env.DB;
  for (const file of (await readdir(path.join(root, "migrations"))).filter(name => name.endsWith(".sql")).sort()) {
    await db.batch(unstable_splitSqlQuery(await readFile(path.join(root, "migrations", file), "utf8")).map(sql => db.prepare(sql)));
  }
  const env = { DB: db, ARTIFACTS: proxy.env.ARTIFACTS, BUGSPRAY_ADMIN_PASSWORD: "blueprints-http-fixture", BUGSPRAY_DATA_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    BUGSPRAY_TENANT_ID: "blueprints-http", BUGSPRAY_TENANT_NAME: "Blueprints HTTP check", QA_SUITE_PUBLIC_URL: "https://blueprints.example",
    QA_SUITE_TOKEN: "blueprints-http-fixture-token-at-least-32-characters" } as BugsprayBindings;
  const http = createWorkerApp(env, async () => {}).listen(0, "127.0.0.1"); await once(http, "listening");
  const address = http.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}/api`;
  // A person signed in to the dashboard (password session), sending the dashboard's origin as a browser would.
  const origin = { Origin: env.QA_SUITE_PUBLIC_URL };
  const login = await fetch(`${base}/session`, { method: "POST", headers: { "Content-Type": "application/json", ...origin }, body: JSON.stringify({ password: env.BUGSPRAY_ADMIN_PASSWORD }) });
  assert.equal(login.status, 200, "signs in");
  const auth = { ...origin, Cookie: login.headers.get("set-cookie")!.split(";")[0] };
  const png = Buffer.from(pngBase64(), "base64");
  const upload = (body: Uint8Array, contentType = "image/png", headers: Record<string, string> = auth) =>
    fetch(`${base}/blueprint-assets`, { method: "POST", headers: { ...headers, "Content-Type": contentType }, body });
  try {
    assert.equal((await upload(png, "image/png", origin)).status, 401, "uploads need a signed-in person");
    assert.equal((await upload(png, "image/png", { Authorization: `Bearer ${env.QA_SUITE_TOKEN}` })).status, 403, "the service token can't author blueprints");

    const created = await upload(png);
    assert.ok(created.ok, `upload succeeds (${created.status} ${await created.clone().text()})`);
    const { assetId } = await created.json() as { assetId: string };
    assert.match(assetId, /^bpa_/);
    assert.ok(await proxy.env.ARTIFACTS.head(`blueprint-assets/${assetId}`), "the image is stored in R2");

    const served = await fetch(`${base}/blueprint-assets/${assetId}`, { headers: auth });
    assert.equal(served.status, 200);
    assert.equal(served.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), png, "the same bytes come back");

    // The declared type must match the bytes, and only real images up to 2 MiB are accepted.
    assert.equal((await upload(png, "image/jpeg")).status, 400, "a PNG declared as JPEG is rejected");
    assert.equal((await upload(new TextEncoder().encode("<svg></svg>"), "image/png")).status, 400, "non-image bytes are rejected");
    const oversized = new Uint8Array(2 * 1024 * 1024 + 1); oversized.set(png);
    assert.equal((await upload(oversized)).status, 413, "images over 2 MiB are rejected");
    assert.equal((await fetch(`${base}/blueprint-assets/bpa_doesnotexist0`, { headers: auth })).status, 404);
  } finally {
    await new Promise<void>(resolve => http.close(() => resolve()));
  }
  console.log("blueprints hosted HTTP self-check passed");
} finally {
  await proxy.dispose();
  await rm(directory, { recursive: true, force: true });
}
