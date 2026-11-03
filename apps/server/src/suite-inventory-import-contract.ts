import { checkWorkflowSuiteLinks } from "./workflow-suite-links-self-check.js";
import assert from "node:assert/strict";
import { createCandidateInventoryImports } from "./suite-inventory-import.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

/** Run unchanged against SQLite and actual local D1. Uses only disposable fixture tables/data. */
export async function checkAutomaticInventoryStore(store: SuiteRegistryStore) {
  const productId="33333333-3333-4333-8333-333333333333";
  await store.batch([
    {sql:"INSERT INTO products (id,name,name_key,version,author,created_at,updated_at) VALUES (?,?,?,1,'contract','now','now')",values:[productId,"Import contract","import-contract"]},
    {sql:"UPDATE settings SET github_installation_id=123,github_repository_id=456,github_repository='example/synthetic-app' WHERE id=1",values:[]}
  ]);
  let head="a".repeat(40), reads=0, offline=false;
  const imports=createCandidateInventoryImports({store,config:{workspaceId:"import-contract",productId},provider:async()=>({
    getPullRequestHead:async()=>{if(offline)throw new Error("offline");return {headSha:head};},
    readManifest:async()=>{reads++;return {status:"found",text:JSON.stringify({schemaVersion:1,repository:"example/synthetic-app",productId,suites:[]})};}
  })});
  const event=()=>({action:"opened",installationId:123,repositoryId:456,repository:"example/synthetic-app",pullRequestNumber:17,pullRequestUrl:"https://github.com/example/synthetic-app/pull/17",headSha:head,trigger:"ignored",reason:null,triggerSource:null,triggeredBy:null} as const);
  assert.equal((await imports.onEvent(event(),"pull_request")).status,"ready");
  const first=(await imports.read(head,17)).inventory!;
  await imports.onEvent(event(),"pull_request");assert.equal(reads,1);
  assert.equal((await imports.read(head,17)).inventory!.id,first.id);
  head="b".repeat(40);offline=true;
  assert.equal((await imports.onEvent(event(),"pull_request")).status,"provider_unavailable");
  offline=false;assert.equal((await imports.onEvent(event(),"pull_request")).status,"ready");
  assert.notEqual((await imports.read(head,17)).inventory!.id,first.id);
  assert.equal((await imports.read(first.candidateCommit,17)).freshness,"superseded");
  assert.equal((await imports.list()).candidates.length,2);
  await checkWorkflowSuiteLinks(store);
}
