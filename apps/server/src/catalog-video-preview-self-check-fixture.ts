import { DatabaseSync } from "node:sqlite";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import { videoFixture } from "./catalog-video-self-check.js";

// Only synthetic evidence in a caller-owned isolated preview database. No runner is started.
export async function seedVideoFinding(base: string, dataDirectory: string) {
  const form = new FormData();
  form.set("metadata", JSON.stringify({ title: "Synthetic video player regression fixture", description: "What happened:\nSynthetic review fixture.\n\nExpected behavior:\nPlayback controls work.\n\nActual behavior:\nFixture only.\n\nUser impact:\nNone; synthetic data.\n\nEvidence:\nGenerated color video.", analysis: "Synthetic playback fixture, not a verified defect or executed workflow.", analysisConfidence: "low", url: "https://example.test/synthetic-player-fixture", severity: 2, reproSteps: ["Synthetic first marker", "Synthetic second marker"], requiresAuth: false, reproValidationRequired: false, notifySlack: false }));
  const fixture = await videoFixture();
  form.set("video", new Blob([Buffer.from(fixture.dataBase64, "base64")], { type: fixture.mimeType }), fixture.filename);
  const response = await fetch(`${base}/api/findings`, { method: "POST", body: form });
  assert.ok(response.ok, await response.clone().text());
  const { id } = await response.json() as { id: string };
  const db = new DatabaseSync(path.join(dataDirectory, "qa.sqlite"));
  try {
    const runId = `synthetic-timing-${id}`, now = new Date().toISOString(), timingPath = path.join(dataDirectory, `${runId}.json`);
    await writeFile(timingPath, JSON.stringify({ version: 1, steps: [{ index: 1, startMs: 0 }, { index: 2, startMs: 1500 }] }));
    db.prepare("INSERT INTO repro_runs(id,finding_id,started_at,finished_at,runner_status,summary) VALUES (?,?,?,?,'finished',?)").run(runId, id, now, now, "Synthetic timing fixture only; no test was executed and no outcome is recorded.");
    db.prepare("UPDATE artifacts SET repro_run_id = ? WHERE finding_id = ? AND kind = 'video'").run(runId, id);
    db.prepare("INSERT INTO artifacts(id,finding_id,repro_run_id,kind,filename,mime_type,size_bytes,storage_path,created_at) VALUES (?,?,?,'repro_step_timing','timings.json','application/json',1,?,?)").run(`${runId}-artifact`, id, runId, timingPath, now);
  } finally { db.close(); }
  return id;
}
