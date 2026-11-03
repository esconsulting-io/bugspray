import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { createCandidateInventoryImports } from "../apps/server/src/suite-inventory-import.js";
import { createSqliteSuiteRegistryStore } from "../apps/server/src/suite-registry-sqlite.js";
import { classifyGitHubWebhookEvent } from "../apps/server/src/github-webhook.js";
import type { GitHubManifestBlob } from "../apps/server/src/github-app.js";

assert.notEqual(process.env.NODE_ENV,"production");
assert.equal(process.env.QA_SUITE_DATA_DIR,undefined,"Use only this worktree's own disposable data directory.");
const db=new DatabaseSync(new URL("../data/qa.sqlite",import.meta.url).pathname);
const productId="11111111-1111-4111-8111-111111111111";
const seededAt = new Date().toISOString();
db.prepare("INSERT INTO products (id,name,name_key,version,author,created_at,updated_at) VALUES (?,?,?,1,'preview',?,?) ON CONFLICT DO NOTHING").run(productId,"Synthetic inventory preview","synthetic-inventory-preview",seededAt,seededAt);
db.exec("UPDATE settings SET github_installation_id=123,github_repository_id=456,github_repository='example/synthetic-app' WHERE id=1");
const manifest=readFileSync(new URL("../docs/examples/suite-manifest.v1.json",import.meta.url),"utf8");
let head="a".repeat(40), unavailable=false;
let blob:GitHubManifestBlob={status:"found",text:manifest};
const imports=createCandidateInventoryImports({store:createSqliteSuiteRegistryStore(db),config:{workspaceId:"synthetic",productId},provider:async()=>unavailable?null:{
  getPullRequestHead:async()=>({headSha:head}),readManifest:async()=>blob
}});
async function seed(candidate:string, pr:number) {
  return imports.onEvent(classifyGitHubWebhookEvent("pull_request",{action:"opened",repository:{id:456,full_name:"example/synthetic-app"},installation:{id:123},pull_request:{number:pr,html_url:`https://github.com/example/synthetic-app/pull/${pr}`,head:{sha:candidate}}})!,"pull_request");
}
await seed(head,7);
head="b".repeat(40);await seed(head,7);
head="c".repeat(40);blob={status:"missing",reason:"Configured .bugspray/suites.json is absent at this synthetic candidate."};await seed(head,8);
head="d".repeat(40);blob={status:"found",text:'{"schemaVersion": 1, "suites": [broken JSON'};await seed(head,9);
head="e".repeat(40);unavailable=true;await seed(head,10);unavailable=false;
head="f".repeat(40);blob={status:"found",text:JSON.stringify({...JSON.parse(manifest),suites:[]})};await seed(head,11);
await seed("1".repeat(40),12);
writeFileSync(new URL("../data/ui-preview.json",import.meta.url),JSON.stringify({"/api/settings":{}},null,2));
db.close();
console.log("Seeded real synthetic candidate inventories: populated, unchanged next commit, missing, invalid JSON, provider unavailable, empty and superseded. Review: /suite-inventory. No real provider access or test execution.");
