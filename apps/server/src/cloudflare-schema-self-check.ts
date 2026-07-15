import { strict as assert } from "node:assert";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import path from "node:path";

const rootDir = path.resolve(import.meta.dirname, "../../..");
const initialMigration = await readFile(path.join(rootDir, "migrations/0001_initial.sql"), "utf8");
const githubMigration = await readFile(path.join(rootDir, "migrations/0002_github_app.sql"), "utf8");
const slackMigration = await readFile(path.join(rootDir, "migrations/0003_slack_notifications.sql"), "utf8");
const agentFeedbackMigration = await readFile(path.join(rootDir, "migrations/0004_agent_feedback.sql"), "utf8");
const severityMigration = await readFile(path.join(rootDir, "migrations/0005_half_point_severity.sql"), "utf8");
const database = new DatabaseSync(":memory:");
database.exec("PRAGMA foreign_keys = ON");
database.exec(initialMigration);
database.prepare("UPDATE settings SET github_token = ? WHERE id = 1").run("legacy-token");
database.exec(githubMigration);
database.exec(slackMigration);
database.exec(agentFeedbackMigration);
for (const [id, severity] of [["low", 2.9], ["medium", 4.2], ["limited", 6.9], ["high", 8.9], ["critical", 9.9]] as const) {
  database.prepare(`INSERT INTO findings
    (id, title, description, severity, status, repro_steps, created_at, updated_at)
    VALUES (?, ?, '', ?, 'open', '[]', '', '')`).run(id, id, severity);
}
database.exec(severityMigration);
assert.deepEqual(
  database.prepare("SELECT severity FROM findings ORDER BY severity").all().map((row) => row.severity),
  [2.5, 4, 6.5, 8.5, 9.5]
);
assert.throws(() => database.prepare(`INSERT INTO findings
  (id, title, description, severity, status, repro_steps, created_at, updated_at)
  VALUES ('invalid', 'invalid', '', 6.3, 'open', '[]', '', '')`).run(), /0.5 increments/);
assert.throws(() => database.prepare("UPDATE findings SET severity = 4.2 WHERE id = 'medium'").run(), /0.5 increments/);

const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()
  .map((row) => String(row.name));
for (const table of [
  "agent_feedback",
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
const settings = database.prepare(
  `SELECT github_token, github_installation_id, github_account, github_repository_id,
          slack_access_token, slack_team_id, slack_team_name, slack_channel_id, slack_channel_name
   FROM settings WHERE id = 1`
).get();
assert.equal(settings?.github_token, null);
assert.equal(settings?.github_installation_id, null);
assert.equal(settings?.github_account, "");
assert.equal(settings?.github_repository_id, null);
assert.equal(settings?.slack_access_token, null);
assert.equal(settings?.slack_team_id, "");
assert.equal(settings?.slack_team_name, "");
assert.equal(settings?.slack_channel_id, null);
assert.equal(settings?.slack_channel_name, "");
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
