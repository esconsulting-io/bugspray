import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { syntheticPrSuiteReport } from "../apps/server/src/pr-suite-report-self-check-fixture.js";

assert.notEqual(process.env.NODE_ENV, "production", "Synthetic review fixtures are local only.");
assert.equal(process.env.QA_SUITE_DATA_DIR, undefined, "Seed only this task checkout's own data directory.");
const { report, run } = await syntheticPrSuiteReport();
const directory = path.join(process.cwd(), "data");
await mkdir(directory, { recursive: true });
// Refuse to replace an existing preview or user file.
await writeFile(path.join(directory, "ui-preview.json"), JSON.stringify({
  "/api/settings": {}, [`/api/pr-runs/${run.id}`]: run, [`/api/pr-runs/${run.id}/suite-validation`]: report
}, null, 2), { flag: "wx" });
console.log(`Seeded synthetic display fixtures for /pr-runs/${run.id}. No CI or model was executed.`);
