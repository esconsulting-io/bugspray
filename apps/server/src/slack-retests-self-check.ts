import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSlackRetests, rememberSlackRetestOrigin } from "./slack-retests.js";
import { createSqliteCatalogStore } from "./catalog-sqlite.js";
import { createD1CatalogStore } from "./catalog-d1.js";
import { createSqliteD1 } from "./sqlite-d1-self-check.js";
import { asFinding } from "./finding-row.js";
import type { ReproRun } from "../../shared/types.js";
import { HttpError } from "./validation.js";

const originalFetch = globalThis.fetch;
for (const adapter of ["sqlite", "d1"] as const) {
  const directory = mkdtempSync(path.join(tmpdir(), "slack-retests-"));
  const db = new DatabaseSync(path.join(directory, "qa.sqlite"));
  for (const file of readdirSync(new URL("../../../migrations/", import.meta.url)).filter(n => n.endsWith(".sql")).sort())
    db.exec(readFileSync(new URL(`../../../migrations/${file}`, import.meta.url), "utf8"));
  db.exec("UPDATE settings SET slack_access_token='fixture-token',slack_team_id='TTEAM',slack_channel_id='CISSUES' WHERE id=1");
  const now = new Date().toISOString();
  db.prepare("INSERT INTO tenant_memberships (email,role,created_at,updated_at) VALUES ('qa@example.com','reviewer',?,?)").run(now, now);
  for (const id of ["finding-one", "finding-two"])
    db.prepare(`INSERT INTO findings (id,title,description,severity,status,repro_steps,created_at,updated_at)
      VALUES (?, 'Contact totals disagree', 'A drill-down does not match its summary.', 6, 'open', '[]', ?, ?)`).run(id, now, now);
  const store = adapter === "sqlite" ? createSqliteCatalogStore(db) : createD1CatalogStore(createSqliteD1(db) as unknown as D1Database);
  const queue: string[] = [];
  const posted: Record<string, unknown>[] = [];
  let launches = 0;
  let rejectPost = false;
  let loseAcknowledgement = false;
  let onUser: (() => Promise<void>) | undefined;
  let onPost: (() => Promise<void>) | undefined;
  let rejectEnqueue = false;
  let startError = false;
  globalThis.fetch = async (input, init) => {
    const method = String(input).split("/").at(-1);
    if (method === "users.info") {
      if (onUser) await onUser();
      return Response.json({ ok: true, user: { profile: { email: "qa@example.com" } } });
    }
    assert.equal(method, "chat.postMessage");
    const body = JSON.parse(String(init?.body));
    if (onPost) await onPost();
    if (rejectPost) return Response.json({ ok: false, error: "ratelimited" });
    posted.push(body);
    if (loseAcknowledgement) throw new TypeError("The response was lost after acceptance");
    return Response.json({ ok: true, ts: `500.${String(posted.length).padStart(6, "0")}` });
  };
  const deps = {
    store, apiUrl: "https://slack.example", publicUrl: "https://qa.bugspray.io", token: async () => "fixture-token",
    getFinding: (id: string) => { const row = db.prepare("SELECT * FROM findings WHERE id=?").get(id); return row ? asFinding(row) : null; },
    getRun: (id: string) => db.prepare(`SELECT id, finding_id AS findingId, finished_at AS finishedAt,
      outcome, summary FROM repro_runs WHERE id=?`).get(id) as Pick<ReproRun, "id" | "findingId" | "finishedAt" | "outcome" | "summary"> ?? null,
    startRepro: async (findingId: string, runId: string) => {
      if (startError) throw new HttpError(409, "No repro script is attached to this finding.");
      launches++;
      db.prepare(`INSERT INTO repro_runs (id,finding_id,started_at,created_artifacts,runner_status)
        VALUES (?,?,?,'[]','queued')`).run(runId, findingId, now);
    },
    enqueue: async (id: string) => { if (rejectEnqueue) throw new Error("Queue unavailable"); queue.push(id); }
  };
  const handler = createSlackRetests(deps);
  const origin = (n: number, channel = "CISSUES") => ({ team_id: "TTEAM", channel_id: channel, message_ts: `123.${String(n).padStart(6, "0")}` });
  const remember = async (n: number, thread = "100.000001", channel = "CISSUES") => {
    await rememberSlackRetestOrigin(store, { ...origin(n, channel), thread_ts: thread, user_id: "UQA" });
    return { findingId: "finding-one", slackMessage: origin(n, channel) };
  };
  const state = (runId: string) => db.prepare("SELECT state FROM slack_retest_requests WHERE repro_run_id=?").get(runId)?.state;
  const finish = (runId: string, outcome: string) => db.prepare(`UPDATE repro_runs SET finished_at=?,
    runner_status='finished', outcome=?,summary='The observed values match.' WHERE id=?`).run(now, outcome, runId);
  try {
    await assert.rejects(handler.request({ findingId: "finding-one", slackMessage: origin(99) }), /verified Slack request/);
    for (const [index, outcome] of ["reproduced", "not_reproduced", "inconclusive", "failed_to_run", "cancelled", "not_run"].entries()) {
      const request = await remember(index + 1);
      const run = await handler.request(request);
      const id = queue.at(-1)!;
      await handler.process(id);
      assert.equal(state(String(run.reproRunId)), "waiting");
      assert.equal(posted.length, index, "Pending runs must not produce a terminal reply");
      // Recreate the handler after the model turn has ended, preserving only the database.
      finish(String(run.reproRunId), outcome);
      await createSlackRetests(deps).process(id);
      assert.equal(state(String(run.reproRunId)), "done");
      assert.match(String(posted.at(-1)!.text), new RegExp(outcome));
      assert.equal(posted.at(-1)!.thread_ts, "100.000001");
      const before = launches;
      assert.equal((await handler.request(request)).reproRunId, run.reproRunId);
      await handler.process(id);
      assert.equal(launches, before, "A replay must not run the canonical script twice");
      assert.equal(posted.length, index + 1, "A replay must not deliver twice");
    }
    const competing = await remember(20, "100.000020");
    const results = await Promise.allSettled([handler.request(competing), handler.request({ ...competing, findingId: "finding-two" })]);
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1, "Concurrent claims for different findings cannot overwrite each other");
    const row = db.prepare("SELECT * FROM slack_retest_requests WHERE message_ts=?").get(origin(20).message_ts)!;
    assert.ok(["finding-one", "finding-two"].includes(String(row.finding_id)));

    const concurrent = await handler.request(await remember(21, "100.000021"));
    const concurrentId = queue.at(-1)!;
    await handler.process(concurrentId);
    finish(String(concurrent.reproRunId), "not_reproduced");
    let releasePost!: () => void;
    let enteredPost!: () => void;
    const entered = new Promise<void>(resolve => { enteredPost = resolve; });
    onPost = () => { enteredPost(); return new Promise(resolve => { releasePost = resolve; }); };
    const delivery = handler.process(concurrentId);
    await entered;
    const before = posted.length;
    await handler.process(concurrentId);
    onPost = undefined;
    releasePost();
    await delivery;
    assert.equal(posted.length, before + 1, "A second worker must not duplicate an in-flight delivery");
    assert.equal(posted.at(-1)!.thread_ts, "100.000021", "Concurrent requests retain their exact thread");

    const retry = await handler.request(await remember(22));
    const retryId = queue.at(-1)!;
    await handler.process(retryId);
    finish(String(retry.reproRunId), "reproduced");
    rejectPost = true;
    await assert.rejects(handler.process(retryId), /ratelimited/);
    assert.equal(state(String(retry.reproRunId)), "waiting");
    rejectPost = false;
    await handler.process(retryId);
    assert.equal(state(String(retry.reproRunId)), "done");

    const unknown = await handler.request(await remember(23));
    const unknownId = queue.at(-1)!;
    await handler.process(unknownId);
    finish(String(unknown.reproRunId), "not_reproduced");
    loseAcknowledgement = true;
    await assert.rejects(handler.process(unknownId), /response was lost/);
    assert.equal(state(String(unknown.reproRunId)), "unknown");
    const accepted = posted.length;
    loseAcknowledgement = false;
    await handler.process(unknownId);
    assert.equal(posted.length, accepted, "An uncertain acknowledgement must not trigger an automatic duplicate");

    const recoveryRequest = await remember(26);
    rejectEnqueue = true;
    await assert.rejects(handler.request(recoveryRequest), /Queue unavailable/);
    rejectEnqueue = false;
    const recovery = await handler.request(recoveryRequest);
    // Ignore every queue delivery: a recreated process must recover from persisted intent alone.
    await createSlackRetests(deps).reconcile();
    assert.equal(state(String(recovery.reproRunId)), "waiting");
    finish(String(recovery.reproRunId), "not_reproduced");
    await createSlackRetests(deps).reconcile();
    assert.equal(state(String(recovery.reproRunId)), "done");

    const guarded = await handler.request(await remember(27));
    startError = true;
    await handler.process(queue.at(-1)!);
    startError = false;
    assert.equal(state(String(guarded.reproRunId)), "done");
    assert.match(String(posted.at(-1)!.text), /No repro script/);
    assert.doesNotMatch(String(posted.at(-1)!.text), /Run:/, "A rejected start must not invent a run identity");

    const dmRequest = await remember(30, "100.000030", "DQA");
    const dmRun = await handler.request(dmRequest);
    const dmJob = queue.at(-1)!;
    await handler.process(dmJob);
    finish(String(dmRun.reproRunId), "not_reproduced");
    await createSlackRetests(deps).process(dmJob);
    assert.equal(state(String(dmRun.reproRunId)), "done");
    assert.equal(posted.at(-1)!.channel, "DQA", "DM results must not leak into the findings channel");
    assert.equal(posted.at(-1)!.thread_ts, "100.000030");
    await assert.rejects(handler.request({ ...dmRequest, slackMessage: { ...dmRequest.slackMessage, channel_id: "DOTHER" } }), /verified Slack request/);
    await assert.rejects(handler.request(await remember(31, "100.000031", "COTHER")), /configured channel/);
    const revokedDm = await handler.request(await remember(32, "100.000032", "DQA"));
    db.exec("UPDATE tenant_memberships SET role='read_only'");
    const dmPosts = posted.length;
    await handler.process(queue.at(-1)!);
    assert.equal(state(String(revokedDm.reproRunId)), "failed");
    assert.equal(posted.length, dmPosts);
    db.exec("UPDATE tenant_memberships SET role='reviewer'");

    const interrupted = await handler.request(await remember(28));
    db.prepare("UPDATE slack_retest_requests SET state='sending', claimed_at=1 WHERE repro_run_id=?").run(String(interrupted.reproRunId));
    const beforeRecovery = posted.length;
    await handler.reconcile();
    assert.equal(state(String(interrupted.reproRunId)), "unknown");
    assert.equal(posted.length, beforeRecovery, "An abandoned send must be checked, never blindly duplicated");

    const revoked = await handler.request(await remember(24));
    const revokedId = queue.at(-1)!;
    db.exec("UPDATE tenant_memberships SET role='read_only'");
    await handler.process(revokedId);
    assert.equal(state(String(revoked.reproRunId)), "failed");
    assert.equal(posted.length, beforeRecovery, "Revoked access must not deliver or start a retest");
    db.exec("UPDATE tenant_memberships SET role='reviewer'");

    const changed = await remember(25);
    onUser = async () => { db.exec("UPDATE settings SET slack_channel_id='COTHER' WHERE id=1"); };
    await assert.rejects(handler.request(changed), /connection changed/);
    onUser = undefined;
    assert.equal(db.prepare("SELECT slack_channel_id FROM settings WHERE id=1").get()!.slack_channel_id, "COTHER");
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}
console.log("Slack retest durable execution, origin, concurrency, delivery and recovery checks passed for SQLite and D1 adapters.");
