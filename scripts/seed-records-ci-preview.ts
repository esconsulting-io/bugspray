import assert from "node:assert/strict";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { recordsPilotFixture } from "../apps/server/src/records-pilot-fixture.js";
import { syntheticPrSuiteReport } from "../apps/server/src/pr-suite-report-self-check-fixture.js";
import { createSqliteSuiteRegistryStore } from "../apps/server/src/suite-registry-sqlite.js";
import { createSuiteRegistry } from "../apps/server/src/suite-registry.js";
import { createSuitePlanStore } from "../apps/server/src/suite-plan-store.js";
import { createSuiteCiDelivery } from "../apps/server/src/suite-ci-delivery.js";
import { createCandidateInventoryImports } from "../apps/server/src/suite-inventory-import.js";
assert.ok(process.env.NODE_ENV !== "production" && process.env.QA_SUITE_DATA_DIR === undefined, "Seed only this task worktree's isolated local review data.");
const name = process.argv[2] ?? "records-ci-preview";
assert.match(name, /^records-ci-[a-z0-9-]+$/);
const directory = path.resolve("data",name);
assert.ok(!existsSync(directory), "Refuse to overwrite any existing preview directory");
mkdirSync(directory, { recursive: true });
const f = await recordsPilotFixture(), db = new DatabaseSync(path.join(directory,"qa.sqlite"));
try {
  for (const name of readdirSync("migrations").filter(n => n.endsWith(".sql")).sort()) db.exec(readFileSync(`migrations/${name}`, "utf8"));
  const store = createSqliteSuiteRegistryStore(db);
  db.prepare("INSERT INTO products(id,name,name_key,version,author,created_at,updated_at) VALUES(?,?,?,1,'synthetic fixture',?,?)").run(f.scope.productId, "Synthetic Records provider review", "synthetic records provider review", new Date().toISOString(), new Date().toISOString());
  db.prepare("UPDATE settings SET github_installation_id=123,github_repository_id=341532874,github_repository=? WHERE id=1").run(f.scope.repository);
  const registry = createSuiteRegistry(store, { scope: f.scope, canImport: true });
  await registry.importManifest(f.input.inventory, JSON.stringify(f.inventory.manifest));
  const imports = createCandidateInventoryImports({ store, config: {workspaceId:f.scope.workspaceId, productId:f.scope.productId}, provider:async()=>({getPullRequestHead:async()=>({headSha:f.control.declaration.candidate}),readManifest:async()=>({status:"found",text:JSON.stringify(f.inventory.manifest)})}) });
  await imports.onEvent({ action: "opened", installationId: 123, repositoryId: 341532874, repository: f.scope.repository, pullRequestNumber: f.control.declaration.pr,
    pullRequestUrl: `https://github.com/${f.scope.repository}/pull/${f.control.declaration.pr}`, headSha: f.control.declaration.candidate, trigger:"ignored",reason:null,triggerSource:null,triggeredBy:null }, "pull_request");
  await createSuitePlanStore(store,f.scope).saveTrusted(f.control.declaration.pr,f.plan);
  const current={identity:f.request.identity,pullRequestNumber:f.request.pullRequestNumber,planId:f.request.planId,requestId:f.request.requestId,environment:f.request.environment,trustedAdapterRevision:f.request.trustedAdapterRevision,observationSuiteIds:f.plan.observationSuiteIds,requiredSuiteIds:["syncly-smoke"]};
  const delivery=createSuiteCiDelivery({scope:f.scope,store,readCurrent:async()=>({status:"available",current}),readInventory:registry.read,readPolicy:async()=>f.control.policy,
    attest:async()=>({ready:true,environment:f.request.environment,observedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60000).toISOString()}),
    transport:{dispatch:async()=>{},readResult:async()=>JSON.stringify({schemaVersion:1,requestId:f.request.requestId,attempt:1,runId:"30",runAttempt:1,artifactUrl:"https://github.com/SynclyUS/snc-spa/actions/runs/30/attempts/1",before:f.request.environment,after:f.request.environment,outcomes:f.request.suiteIds.map(suiteId=>({suiteId,status:"passed",tests:1,skipped:0,durationMs:123,detail:"Synthetic local review fixture; no live CI execution"}))})}});
  assert.equal((await delivery.dispatch(JSON.stringify(f.request))).status,"delivered");
  assert.equal((await delivery.collect(f.request.requestId)).status,"recorded");
  const {run}=await syntheticPrSuiteReport();
  const previewRun={...run,id:"pr_run_records_provider_synthetic",repositoryId:341532874,repository:f.scope.repository,pullRequestNumber:f.control.declaration.pr,pullRequestUrl:`https://github.com/${f.scope.repository}/pull/${f.control.declaration.pr}`,headSha:f.control.declaration.candidate,summary:"SYNTHETIC LOCAL REVIEW: stored plan and simulated receipt only. No live CI, model or independent human approval. Current provider is intentionally unavailable."};
  db.prepare("INSERT INTO pr_runs(id,repository_id,repository,pull_request_number,pull_request_url,head_sha,trigger_source,status,conclusion,summary,created_at,updated_at,completed_at) VALUES(?,?,?,?,?,?,'comment','completed','neutral',?,?,?,?)").run(previewRun.id,previewRun.repositoryId,previewRun.repository,previewRun.pullRequestNumber,previewRun.pullRequestUrl,previewRun.headSha,previewRun.summary,new Date().toISOString(),new Date().toISOString(),new Date().toISOString());
  writeFileSync(path.join(directory,"ui-preview.json"),JSON.stringify({"/api/settings":{},[`/api/pr-runs/${previewRun.id}`]:previewRun},null,2),{flag:"wx"});
  writeFileSync(path.join(directory,"records-preview-config.json"),JSON.stringify({BUGSPRAY_TENANT_ID:f.scope.workspaceId,BUGSPRAY_SUITE_PRODUCT_ID:f.scope.productId,BUGSPRAY_SUITE_PLANNING_POLICY:JSON.stringify(f.planningPolicy)},null,2),{flag:"wx"});
  console.log("Seeded actual local plan/registry/receipt storage with explicitly synthetic history. Review /pr-runs/pr_run_records_provider_synthetic. Current validation must stay unverified/blocked.");
} finally {db.close();}
