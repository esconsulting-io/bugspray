import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  claimRunnerSlot,
  hashToken,
  runnerCapacityAvailable,
  runnerJobSharesProfile,
  wakeQueuedRunnerJobs,
  type BugsprayBindings,
  type RunnerQueueMessage,
  type SqlValue
} from "./cloudflare-storage.js";

// Admission and handoff for runner jobs that share an auth profile, against the real schema.
const sqlite = new DatabaseSync(":memory:");
sqlite.exec("PRAGMA foreign_keys = ON");
const migrations = path.resolve(import.meta.dirname, "../../../migrations");
for (const name of (await readdir(migrations)).filter((file) => file.endsWith(".sql")).sort()) {
  sqlite.exec(await readFile(path.join(migrations, name), "utf8"));
}
const d1 = {
  prepare: (sql: string) => ({
    bind: (...values: SqlValue[]) => ({
      first: async () => sqlite.prepare(sql).get(...values) ?? null,
      all: async () => ({ results: sqlite.prepare(sql).all(...values), success: true }),
      run: async () => ({ success: true, results: [], meta: { changes: Number(sqlite.prepare(sql).run(...values).changes) } })
    })
  })
} as unknown as D1Database;
const sent: RunnerQueueMessage[] = [];
const env = {
  DB: d1,
  REPRO_QUEUE: { send: async (message: RunnerQueueMessage) => { sent.push(message); } },
  BUGSPRAY_TENANT_ID: "self-check"
} as unknown as Pick<BugsprayBindings, "DB" | "REPRO_QUEUE" | "BUGSPRAY_TENANT_ID">;

const at = (offsetMinutes: number) => new Date(Date.now() + offsetMinutes * 60_000).toISOString();
const exec = (sql: string, ...values: SqlValue[]) => sqlite.prepare(sql).run(...values);
exec(`INSERT INTO auth_profiles (id, name, login_url, verify_url, created_at, updated_at)
  VALUES ('profile_app', 'App user', 'https://app.example.com/login', 'https://app.example.com/home', ?, ?)`, at(0), at(0));
exec(`INSERT INTO findings (id, title, description, severity, status, repro_steps, requires_auth, auth_profile_id, created_at, updated_at)
  VALUES ('finding_app', 'Behind login', 'd', 5.0, 'fixed', '[]', 1, 'profile_app', ?, ?)`, at(0), at(0));
for (const [id, number] of [["pr_run_gate", 7], ["pr_run_gate_next", 8], ["pr_run_parallel", 9]] as const) {
  exec(`INSERT INTO pr_runs (id, repository_id, repository, pull_request_number, pull_request_url, head_sha, trigger_source,
    status, created_at, updated_at) VALUES (?, 456, 'acme/widgets', ?, ?, ?, 'label', 'running', ?, ?)`,
  id, number, `https://github.com/acme/widgets/pull/${number}`, "a".repeat(40), at(0), at(0));
}

let order = 0;
/** A queued browser job on the shared profile; `gate` makes it a replay for that gate run. */
function queueRepro(id: string, options: { gate?: string; retryAt?: string } = {}) {
  order += 1;
  exec("INSERT INTO repro_runs (id, finding_id, started_at, runner_status, retry_at) VALUES (?, 'finding_app', ?, 'queued', ?)",
    `repro_${id}`, at(0), options.retryAt ?? null);
  exec(`INSERT INTO runner_jobs (id, kind, repro_run_id, status, token_hash, token_expires_at, created_at)
    VALUES (?, 'repro', ?, 'queued', ?, ?, ?)`, id, `repro_${id}`, `hash_${id}`, at(15), at(-60 + order));
  if (options.gate) {
    exec(`INSERT INTO pr_run_replays (pr_run_id, finding_id, route_path, selected_status, selection, repro_run_id, created_at)
      VALUES (?, 'finding_app', '/home', 'fixed', 'replayed', ?, ?)`, options.gate, `repro_${id}`, at(0));
  }
}
const status = (id: string) => String((sqlite.prepare("SELECT status FROM runner_jobs WHERE id = ?").get(id) as { status: string }).status);

// A long discovery session holds the profile. Nothing else on it may start, gate replay or not.
exec(`INSERT INTO discovery_sessions (id, auth_profile_id, status, token_hash, token_expires_at, created_at, last_active_at,
  idle_expires_at, hard_expires_at) VALUES ('discovery_app', 'profile_app', 'running', 'h', ?, ?, ?, ?, ?)`,
at(15), at(-90), at(0), at(15), at(60));
queueRepro("job_repro_old");
queueRepro("job_gate", { gate: "pr_run_gate" });
assert.equal(await runnerCapacityAvailable(d1, "job_gate"), false, "one browser per stored session");
assert.equal(await wakeQueuedRunnerJobs(env), 0, "nothing can take the busy profile");

// The session ends. The waiting gate replay is handed the profile at once, ahead of the older
// ordinary repro, and the repro stays queued rather than racing it for the same session.
exec("UPDATE discovery_sessions SET status = 'finished' WHERE id = 'discovery_app'");
assert.equal(await runnerCapacityAvailable(d1, "job_gate"), true);
assert.equal(await runnerCapacityAvailable(d1, "job_repro_old"), false,
  "a waiting gate replay goes first on its profile even though this repro queued earlier");
assert.equal(await wakeQueuedRunnerJobs(env), 1, "one job per profile per pass");
assert.deepEqual(sent.map((message) => message.jobId), ["job_gate"]);
const woken = sent[0]!;
assert.equal(woken.tenantId, "self-check");
assert.equal(
  (sqlite.prepare("SELECT token_hash FROM runner_jobs WHERE id = 'job_gate'").get() as { token_hash: string }).token_hash,
  await hashToken(woken.token),
  "the job is woken with a fresh token"
);

// The job's earlier capacity retry still carries the replaced token. It must not start a container
// whose callbacks would be refused; the delivery holding the fresh token is the one that claims.
assert.equal(await claimRunnerSlot(d1, "job_gate", false, Date.now(), "hash_job_gate"), "unavailable");
assert.equal(status("job_gate"), "queued");
assert.equal(await claimRunnerSlot(d1, "job_gate", false, Date.now(), await hashToken(woken.token)), "claimed");

// While the replay runs, the profile stays exclusive; when it finishes, the repro is next.
sent.length = 0;
assert.equal(await wakeQueuedRunnerJobs(env), 0);
exec("UPDATE runner_jobs SET status = 'finished' WHERE id = 'job_gate'");
assert.equal(await wakeQueuedRunnerJobs(env), 1);
assert.deepEqual(sent.map((message) => message.jobId), ["job_repro_old"]);

// A run that asked to be retried later keeps its delay, and a full pool wakes nobody.
exec("UPDATE runner_jobs SET status = 'finished' WHERE id = 'job_repro_old'");
sent.length = 0;
queueRepro("job_later", { retryAt: at(2) });
assert.equal(await wakeQueuedRunnerJobs(env), 0, "a delayed retry is not woken early");
exec("UPDATE repro_runs SET retry_at = NULL WHERE id = 'repro_job_later'");
for (const id of ["busy_1", "busy_2", "busy_3", "busy_4"]) {
  exec(`INSERT INTO runner_jobs (id, kind, pr_run_id, status, token_hash, token_expires_at, created_at)
    VALUES (?, 'analyze_routes', 'pr_run_gate', 'running', 'h', ?, ?)`, id, at(6), at(0));
}
assert.equal(await wakeQueuedRunnerJobs(env), 0, "no free slot, nothing woken");
exec("UPDATE runner_jobs SET status = 'finished' WHERE id = 'busy_1'");
assert.equal(await wakeQueuedRunnerJobs(env), 1);
assert.deepEqual(sent.map((message) => message.jobId), ["job_later"]);

// A gate replay whose queue message was lost (its token lapsed) cannot hold the profile forever.
exec("UPDATE runner_jobs SET status = 'finished' WHERE id IN ('job_later', 'busy_2', 'busy_3', 'busy_4')");
queueRepro("job_lost_gate", { gate: "pr_run_gate_next" });
exec("UPDATE runner_jobs SET token_expires_at = ? WHERE id = 'job_lost_gate'", at(-1));
queueRepro("job_after_lost");
assert.equal(await runnerCapacityAvailable(d1, "job_after_lost"), true);

// Gate replays only reuse the stored session, so several run on one profile at once; anything that
// may log in still keeps the profile to itself, in both directions.
exec("UPDATE runner_jobs SET status = 'finished' WHERE status != 'finished'");
for (const id of ["f_parallel_1", "f_parallel_2", "f_parallel_3", "f_parallel_4"]) {
  exec(`INSERT INTO findings (id, title, description, severity, status, repro_steps, requires_auth, auth_profile_id, created_at, updated_at)
    VALUES (?, 'Behind login', 'd', 5.0, 'fixed', '[]', 1, 'profile_app', ?, ?)`, id, at(0), at(0));
}
/** A replay of one finding for the parallel gate run. */
function queueParallelReplay(id: string, findingId: string) {
  order += 1;
  exec("INSERT INTO repro_runs (id, finding_id, started_at, runner_status) VALUES (?, ?, ?, 'queued')", `repro_${id}`, findingId, at(0));
  exec(`INSERT INTO runner_jobs (id, kind, repro_run_id, status, token_hash, token_expires_at, created_at)
    VALUES (?, 'repro', ?, 'queued', ?, ?, ?)`, id, `repro_${id}`, `hash_${id}`, at(15), at(-60 + order));
  exec(`INSERT INTO pr_run_replays (pr_run_id, finding_id, route_path, selected_status, selection, repro_run_id, created_at)
    VALUES ('pr_run_parallel', ?, '/home', 'fixed', 'replayed', ?, ?)`, findingId, `repro_${id}`, at(0));
}
queueParallelReplay("job_share_1", "f_parallel_1");
queueParallelReplay("job_share_2", "f_parallel_2");
queueParallelReplay("job_share_3", "f_parallel_3");
assert.equal(await runnerJobSharesProfile(d1, "job_share_1"), true);
assert.equal(await runnerJobSharesProfile(d1, "job_after_lost"), false, "an ordinary repro run may log in");
sent.length = 0;
assert.equal(await wakeQueuedRunnerJobs(env), 3, "every waiting replay on the profile is woken together");
assert.deepEqual(sent.map((message) => message.jobId), ["job_share_1", "job_share_2", "job_share_3"]);
for (const message of sent) {
  assert.equal(await claimRunnerSlot(d1, message.jobId, false, Date.now(), await hashToken(message.token)), "claimed",
    `${message.jobId} runs beside the other replays`);
}
assert.equal(await runnerCapacityAvailable(d1, "job_after_lost"), false, "nothing that may log in joins them");

// A replay whose shared session was rejected runs again on its own and may log in. Its retry is a
// second job for the same repro run, and only a replay's first attempt shares.
exec("UPDATE runner_jobs SET status = 'finished' WHERE id = 'job_share_1'");
order += 1;
exec(`INSERT INTO runner_jobs (id, kind, repro_run_id, status, token_hash, token_expires_at, created_at)
  VALUES ('job_share_1_retry', 'repro', 'repro_job_share_1', 'queued', 'hash_retry', ?, ?)`, at(15), at(-60 + order));
assert.equal(await runnerJobSharesProfile(d1, "job_share_1_retry"), false);
assert.equal(await runnerCapacityAvailable(d1, "job_share_1_retry"), false, "it waits for the shared replays to finish");
exec("UPDATE runner_jobs SET status = 'finished' WHERE id IN ('job_share_2', 'job_share_3')");
assert.equal(await claimRunnerSlot(d1, "job_share_1_retry", false, Date.now(), "hash_retry"), "claimed");
queueParallelReplay("job_share_late", "f_parallel_4");
assert.equal(await runnerCapacityAvailable(d1, "job_share_late"), false, "and no shared replay joins the one that may log in");
sqlite.close();
console.log("Runner admission self-check passed");
