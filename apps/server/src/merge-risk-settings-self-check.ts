import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { getPlatformProxy, unstable_splitSqlQuery } from "wrangler";
import {
  DEFAULT_AI_REVIEW_SETTINGS,
  DEFAULT_MERGE_RISK_SETTINGS,
  aiReviewLinkApplies,
  MERGE_RISK_LIMITS,
  mergeRiskSettingsSchema,
  mergeRiskSettingsUpdateSchema,
  type MergeRiskAreaRule,
  type MergeRiskRepositorySettings,
  type MergeRiskSettingsList
} from "../../shared/merge-risk-settings.js";
import {
  MERGE_RISK_SETTINGS_AUDIT_ACTION,
  createMergeRiskSettings,
  readMergeRiskSettings,
  registerMergeRiskSettingsRoutes
} from "./merge-risk-settings.js";
import { createD1SuiteRegistryStore } from "./suite-registry-d1.js";
import { createSqliteSuiteRegistryStore } from "./suite-registry-sqlite.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import { HttpError } from "./validation.js";

const migration = await readFile(new URL("../../../migrations/0056_merge_risk_settings.sql", import.meta.url), "utf8");
const aiReviewMigration = await readFile(new URL("../../../migrations/0058_merge_risk_ai_review_settings.sql", import.meta.url), "utf8");
const auditTable = "CREATE TABLE audit_events (id TEXT PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, status INTEGER NOT NULL, created_at TEXT NOT NULL)";
const rule: MergeRiskAreaRule = { id: "billing", pattern: "^apps/server/src/billing/", impact: 40, floor: 20, reason: "Billing code" };
const valid = { mode: "enforce", threshold: 45, allowedLinearTeamKeys: ["es", "OPS"], areaRules: [rule] } as const;

// Validation and defaults are pure; check them once.
assert.deepEqual(DEFAULT_MERGE_RISK_SETTINGS, { mode: "shadow", threshold: 30, allowedLinearTeamKeys: [], areaRules: null, aiReview: { mode: "on", link: "score_signals" } });
assert.ok(Object.isFrozen(DEFAULT_MERGE_RISK_SETTINGS));
assert.ok(Object.isFrozen(DEFAULT_MERGE_RISK_SETTINGS.aiReview));
assert.deepEqual(mergeRiskSettingsSchema.parse(valid).aiReview, DEFAULT_AI_REVIEW_SETTINGS, "settings saved before the AI review read back its defaults");
const aiOn = { mode: "on", link: "block_on_critical", smallModel: "@cf/openai/gpt-oss-20b", largeModel: "@cf/moonshotai/kimi-k2.6" } as const;
assert.deepEqual(mergeRiskSettingsSchema.parse({ ...valid, aiReview: aiOn }).aiReview, aiOn);
for (const aiReview of [{ ...aiOn, mode: "enforce" }, { ...aiOn, link: "always" }, { ...aiOn, smallModel: "gpt-4o" }, { ...aiOn, largeModel: "@cf/" }, { ...aiOn, extra: 1 }, { link: "independent" }]) {
  assert.equal(mergeRiskSettingsSchema.safeParse({ ...valid, aiReview }).success, false, `invalid aiReview ${JSON.stringify(aiReview)} is rejected`);
}
// A review that is on counts in the one score whenever merge risk runs; the legacy link is no longer read.
assert.equal(aiReviewLinkApplies({ mode: "enforce", aiReview: aiOn }), true);
assert.equal(aiReviewLinkApplies({ mode: "shadow", aiReview: aiOn }), true, "shadow merge risk shows the score it would gate on");
assert.equal(aiReviewLinkApplies({ mode: "off", aiReview: aiOn }), false);
assert.equal(aiReviewLinkApplies({ mode: "enforce", aiReview: { ...aiOn, mode: "shadow" } }), false, "a shadow review is shown at zero points");
assert.equal(aiReviewLinkApplies({ mode: "enforce", aiReview: { ...aiOn, link: "independent" } }), true, "the legacy link is ignored");
assert.deepEqual(mergeRiskSettingsSchema.parse(valid).allowedLinearTeamKeys, ["ES", "OPS"], "team keys are normalized to upper case");
for (const [label, value] of [
  ["unknown mode", { ...valid, mode: "block" }],
  ["threshold above 100", { ...valid, threshold: 101 }],
  ["negative threshold", { ...valid, threshold: -1 }],
  ["fractional threshold", { ...valid, threshold: 30.5 }],
  ["bad team key", { ...valid, allowedLinearTeamKeys: ["not a key"] }],
  ["team key with digits", { ...valid, allowedLinearTeamKeys: ["ES2"] }],
  ["one-letter team key", { ...valid, allowedLinearTeamKeys: ["E"] }],
  ["eight-letter team key", { ...valid, allowedLinearTeamKeys: ["ABCDEFGH"] }],
  ["duplicate team keys", { ...valid, allowedLinearTeamKeys: ["ES", "es"] }],
  ["too many team keys", { ...valid, allowedLinearTeamKeys: Array.from({ length: MERGE_RISK_LIMITS.linearTeamKeys + 1 }, (_, i) => `T${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`) }],
  ["invalid regexp", { ...valid, areaRules: [{ ...rule, pattern: "apps/(" }] }],
  ["empty pattern", { ...valid, areaRules: [{ ...rule, pattern: "" }] }],
  ["long pattern", { ...valid, areaRules: [{ ...rule, pattern: "a".repeat(MERGE_RISK_LIMITS.patternLength + 1) }] }],
  ["impact above 100", { ...valid, areaRules: [{ ...rule, impact: 101 }] }],
  ["floor below 0", { ...valid, areaRules: [{ ...rule, floor: -1 }] }],
  ["blank reason", { ...valid, areaRules: [{ ...rule, reason: " " }] }],
  ["bad rule id", { ...valid, areaRules: [{ ...rule, id: "Billing Code" }] }],
  ["duplicate rule ids", { ...valid, areaRules: [rule, rule] }],
  ["too many rules", { ...valid, areaRules: Array.from({ length: MERGE_RISK_LIMITS.areaRules + 1 }, (_, i) => ({ ...rule, id: `r${i}` })) }],
  ["unknown rule field", { ...valid, areaRules: [{ ...rule, flags: "i" }] }],
  ["unknown field", { ...valid, enabled: true }],
  ["missing field", { mode: "shadow", threshold: 30, allowedLinearTeamKeys: [] }]
] as const) {
  assert.equal(mergeRiskSettingsSchema.safeParse(value).success, false, `${label} is rejected`);
}
assert.equal(mergeRiskSettingsSchema.safeParse({ ...valid, areaRules: null }).success, true, "null area rules mean engine defaults");
assert.equal(mergeRiskSettingsSchema.safeParse({ ...valid, areaRules: [{ ...rule, floor: undefined }] }).success, true, "floor is optional");
assert.equal(mergeRiskSettingsUpdateSchema.safeParse(valid).success, false, "updates must name the version they replace");

async function auditRows(store: SuiteRegistryStore) {
  return (await store.all("SELECT actor, action, target, status FROM audit_events ORDER BY created_at, rowid", [])).map(row => ({ ...row }));
}

/** Persistence, concurrency and audit contract, shared by the SQLite and D1 stores. */
async function checkStore(store: SuiteRegistryStore, label: string) {
  let gated = ["Acme/App"];
  const settings = createMergeRiskSettings({ store, gatedRepositories: async () => [...gated, "not a repository"] });
  const admin = { canManage: true, actor: "admin@example.com" };

  assert.deepEqual(await readMergeRiskSettings(store, "acme/app"), DEFAULT_MERGE_RISK_SETTINGS, `${label}: unsaved repositories read defaults`);
  const initial = await settings.list(true);
  assert.deepEqual(initial.repositories.map(r => [r.repository, r.source, r.version, r.gated]), [["acme/app", "default", 0, true]],
    `${label}: gated repositories list with defaults; invalid names are dropped`);

  await assert.rejects(() => settings.save("acme/app", { ...valid, expectedVersion: 0 }, { canManage: false, actor: "viewer@example.com" }),
    (error: unknown) => error instanceof HttpError && error.status === 403);
  await assert.rejects(() => settings.save("acme/app", { ...valid, threshold: 500, expectedVersion: 0 }, admin),
    (error: unknown) => error instanceof HttpError && error.status === 400 && /threshold/.test(error.message));
  await assert.rejects(() => settings.save("acme/app", { ...valid, areaRules: [{ ...rule, pattern: "[" }], expectedVersion: 0 }, admin),
    (error: unknown) => error instanceof HttpError && error.status === 400 && /areaRules\.0\.pattern: Pattern must be a valid regular expression/.test(error.message));
  await assert.rejects(() => settings.save("../etc", { ...valid, expectedVersion: 0 }, admin),
    (error: unknown) => error instanceof HttpError && error.status === 400 && /repository/i.test(error.message));
  await assert.rejects(() => settings.save("acme/app", { ...valid, expectedVersion: 3 }, admin),
    (error: unknown) => error instanceof HttpError && error.status === 409);
  assert.equal((await auditRows(store)).length, 0, `${label}: rejected saves write no audit event`);

  const saved = await settings.save("ACME/App", { ...valid, expectedVersion: 0 }, admin);
  assert.equal(saved.repository, "acme/app");
  assert.equal(saved.source, "saved");
  assert.equal(saved.version, 1);
  assert.equal(saved.updatedBy, "admin@example.com");
  assert.deepEqual(saved.settings, { ...valid, allowedLinearTeamKeys: ["ES", "OPS"], aiReview: DEFAULT_AI_REVIEW_SETTINGS });
  assert.deepEqual(await readMergeRiskSettings(store, "Acme/APP"), saved.settings, `${label}: lookup is case-insensitive`);
  assert.deepEqual(await auditRows(store), [{ actor: "admin@example.com", action: MERGE_RISK_SETTINGS_AUDIT_ACTION, target: "acme/app", status: 200 }],
    `${label}: a save writes one audit event targeting the repository`);

  const cleared = await settings.save("acme/app", { mode: "off", threshold: 0, allowedLinearTeamKeys: [], areaRules: null, expectedVersion: 1 }, admin);
  assert.equal(cleared.version, 2);
  assert.equal(cleared.settings.areaRules, null, `${label}: area rules can return to engine defaults`);
  assert.equal(cleared.settings.threshold, 0);
  const linked = await settings.save("acme/app", { ...valid, aiReview: aiOn, expectedVersion: 2 }, admin);
  assert.deepEqual((await readMergeRiskSettings(store, "acme/app")).aiReview, aiOn, `${label}: AI review settings persist`);
  assert.equal(linked.version, 3);

  const race = await Promise.allSettled([
    settings.save("acme/app", { ...valid, expectedVersion: 3 }, admin),
    settings.save("acme/app", { ...valid, threshold: 10, expectedVersion: 3 }, { canManage: true, actor: "other@example.com" })
  ]);
  assert.equal(race.filter(result => result.status === "fulfilled").length, 1, `${label}: one of two concurrent saves wins`);
  assert.equal((await settings.read("acme/app")).version, 4);
  assert.equal((await auditRows(store)).length, 4, `${label}: only winning saves are audited`);

  // A repository saved before it was un-gated stays listed so its settings remain visible.
  await settings.save("acme/other", { ...valid, mode: "shadow", expectedVersion: 0 }, admin);
  gated = ["acme/app"];
  assert.deepEqual((await settings.list(false)).repositories.map(r => [r.repository, r.gated]), [["acme/app", true], ["acme/other", false]]);
  assert.equal((await settings.list(false)).canManage, false);

  // An unreadable row fails safe to defaults (shadow, never enforce) rather than breaking the check.
  await store.batch([{ sql: "UPDATE merge_risk_settings SET area_rules = ? WHERE repository = 'acme/other'", values: [JSON.stringify([{ id: "x" }])] }]);
  const warn = console.warn; console.warn = () => {};
  try {
    assert.deepEqual(await readMergeRiskSettings(store, "acme/other"), DEFAULT_MERGE_RISK_SETTINGS);
    const repaired = await settings.read("acme/other");
    assert.equal(repaired.source, "default");
    assert.equal(repaired.version, 1, `${label}: the stored version is kept so a save can repair the row`);
  } finally { console.warn = warn; }

  await assert.rejects(() => store.batch([{ sql: "INSERT INTO merge_risk_settings (repository, mode, threshold, version, update_token, updated_by, updated_at) VALUES ('acme/x', 'shadow', 101, 1, 't', 'a', 'now')", values: [] }]),
    `${label}: the table rejects out-of-range thresholds`);
  await assert.rejects(() => store.batch([{ sql: "INSERT INTO merge_risk_settings (repository, mode, threshold, version, update_token, updated_by, updated_at) VALUES ('Acme/X', 'shadow', 1, 1, 't', 'a', 'now')", values: [] }]),
    `${label}: the table requires lowercased repositories`);
}

// Backward compatibility: a row saved before migration 0058 reads back the AI review defaults, before
// the column exists and after it is added as null.
const legacy = new DatabaseSync(":memory:");
legacy.exec(migration);
legacy.exec("INSERT INTO merge_risk_settings (repository, mode, threshold, version, update_token, updated_by, updated_at) VALUES ('acme/app', 'enforce', 40, 1, 't', 'a', 'now')");
const legacyStore = createSqliteSuiteRegistryStore(legacy);
assert.deepEqual(await readMergeRiskSettings(legacyStore, "acme/app"), { mode: "enforce", threshold: 40, allowedLinearTeamKeys: [], areaRules: null, aiReview: DEFAULT_AI_REVIEW_SETTINGS });
legacy.exec(aiReviewMigration);
assert.deepEqual((await readMergeRiskSettings(legacyStore, "acme/app")).aiReview, DEFAULT_AI_REVIEW_SETTINGS);
legacy.exec(`UPDATE merge_risk_settings SET ai_review = '{"mode":"loud"}'`);
const warnLegacy = console.warn; console.warn = () => {};
try { assert.equal((await readMergeRiskSettings(legacyStore, "acme/app")).mode, "shadow", "an unreadable AI review fails the whole row safe to defaults"); }
finally { console.warn = warnLegacy; }
assert.throws(() => legacy.exec(`UPDATE merge_risk_settings SET ai_review = 'not json'`), "the column only holds JSON");

// SQLite: the local server applies 0056 at every start, so it must be re-runnable; 0058 runs once (ensureColumn locally).
const sqlite = new DatabaseSync(":memory:");
sqlite.exec(migration);
sqlite.exec(migration);
sqlite.exec(aiReviewMigration);
sqlite.exec(auditTable);
await checkStore(createSqliteSuiteRegistryStore(sqlite), "SQLite");

// HTTP: routes return explicit errors and record the request actor.
const httpDb = new DatabaseSync(":memory:");
httpDb.exec(migration);
httpDb.exec(aiReviewMigration);
httpDb.exec(auditTable);
const httpStore = createSqliteSuiteRegistryStore(httpDb);
const app = express();
app.use(express.json());
app.use((req, res, next) => {
  if (req.headers["x-role"]) res.locals.bugsprayIdentity = { id: "member", role: req.headers["x-role"] };
  res.locals.bugsprayActor = "member@example.com";
  next();
});
registerMergeRiskSettingsRoutes(app, createMergeRiskSettings({ store: httpStore, gatedRepositories: async () => ["acme/app"] }));
app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(error instanceof HttpError ? error.status : 500).json({ error: error instanceof Error ? error.message : String(error) });
});
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/merge-risk-settings`;
const put = (role: string, body: unknown, repository = "acme/app") => fetch(`${base}/${repository}`, {
  method: "PUT", headers: { "content-type": "application/json", "x-role": role }, body: JSON.stringify(body)
});
try {
  const listed = await (await fetch(base, { headers: { "x-role": "reviewer" } })).json() as MergeRiskSettingsList;
  assert.equal(listed.canManage, false);
  assert.equal(listed.repositories[0].repository, "acme/app");
  assert.equal((await put("reviewer", { ...valid, expectedVersion: 0 })).status, 403);
  const invalid = await put("admin", { ...valid, mode: "loud", expectedVersion: 0 });
  assert.equal(invalid.status, 400);
  assert.match((await invalid.json() as { error: string }).error, /^Invalid merge risk settings: mode:/);
  const ok = await put("admin", { ...valid, expectedVersion: 0 });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json() as MergeRiskRepositorySettings).version, 1);
  assert.equal((await put("admin", { ...valid, expectedVersion: 0 })).status, 409);
  const read = await (await fetch(`${base}/Acme/App`)).json() as MergeRiskRepositorySettings;
  assert.equal(read.settings.threshold, 45);
  assert.deepEqual(await auditRows(httpStore), [{ actor: "member@example.com", action: MERGE_RISK_SETTINGS_AUDIT_ACTION, target: "acme/app", status: 200 }]);
} finally { server.close(); }

// Actual local D1, through the same migration Wrangler applies to hosted tenants.
const directory = await mkdtemp(path.join(tmpdir(), "merge-risk-d1-"));
const configPath = path.join(directory, "wrangler.json");
await writeFile(configPath, JSON.stringify({ name: "merge-risk-check", compatibility_date: "2026-07-13", d1_databases: [{ binding: "DB", database_name: "merge-risk-check", database_id: "00000000-0000-0000-0000-000000000056" }] }));
const proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath, envFiles: [], remoteBindings: false, persist: { path: path.join(directory, "state") } });
try {
  await proxy.env.DB.batch([migration, aiReviewMigration].flatMap(file => unstable_splitSqlQuery(file)).map(sql => proxy.env.DB.prepare(sql)));
  await proxy.env.DB.exec(auditTable);
  await checkStore(createD1SuiteRegistryStore(proxy.env.DB), "D1");
} finally { await proxy.dispose(); await rm(directory, { recursive: true, force: true }); }

console.log("Merge risk settings self-check passed: validation, defaults, AI review settings and backward compatibility, SQLite and D1 persistence, concurrency, routes and audit");
