import { strict as assert } from "node:assert";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import path from "node:path";

const rootDir = path.resolve(import.meta.dirname, "../../..");
const migration = await readFile(path.join(rootDir, "migrations/0001_initial.sql"), "utf8");
const database = new DatabaseSync(":memory:");
database.exec("PRAGMA foreign_keys = ON");
database.exec(migration);

const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()
  .map((row) => String(row.name));
for (const table of [
  "artifacts",
  "auth_profiles",
  "findings",
  "ingestion_events",
  "login_failures",
  "repro_runs",
  "runner_jobs",
  "settings",
  "staged_upload_parts",
  "staged_uploads"
]) assert.ok(tables.includes(table), `${table} table is missing`);

assert.equal(database.prepare("SELECT COUNT(*) AS count FROM settings WHERE id = 1").get()?.count, 1);
assert.throws(() => database.prepare(
  "INSERT INTO artifacts (id, kind, filename, size_bytes, created_at) VALUES (?, ?, ?, ?, ?)"
).run("artifact_invalid", "video", "video.webm", 1, new Date().toISOString()), /CHECK constraint failed/);
assert.throws(() => database.prepare(
  `INSERT INTO runner_jobs
    (id, kind, status, token_hash, token_expires_at, created_at)
   VALUES (?, 'repro', 'queued', ?, ?, ?)`
).run("job_invalid", "hash", new Date().toISOString(), new Date().toISOString()), /CHECK constraint failed/);

database.close();
console.log("Cloudflare schema self-check passed");
