import assert from "node:assert/strict";
import { createSuiteDiscovery } from "./suite-discovery.js";
import { createCandidateInventoryImports } from "./suite-inventory-import.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

/** The persisted binding contract runs against both SQLite and actual local D1. */
export async function checkSuiteDiscoveryStore(store: SuiteRegistryStore) {
  const productId = "55555555-5555-4555-8555-555555555555";
  await store.batch([
    { sql: "INSERT INTO products (id,name,name_key,version,author,created_at,updated_at) VALUES (?,?,?,1,'check','now','now')", values: [productId,"Discovery contract","discovery-contract"] },
    { sql: "UPDATE settings SET github_installation_id=123,github_repository_id=456,github_repository='example/synthetic-app' WHERE id=1", values: [] }
  ]);
  const options = { store, defaults: { workspaceId: "discovery-contract", productId }, providerReady: async () => true, webhookReady: true };
  const discovery = createSuiteDiscovery(options);
  assert.equal((await discovery.read(true)).source,"deployment");
  assert.equal((await discovery.read(true)).version,0);
  assert.equal((await discovery.configuration()).productId,productId);
  assert.equal((await createSuiteDiscovery({ ...options, defaults: { workspaceId: "unconfigured" } }).read(false)).enabled,false);
  await assert.rejects(() => discovery.save({enabled:false,expectedVersion:0},false), /administrator/);
  await assert.rejects(() => discovery.save({enabled:true,expectedVersion:0,productId,manifestPath:"../secret",repositoryId:456},true), /Invalid discovery settings/);
  await assert.rejects(() => discovery.save({enabled:true,expectedVersion:0,productId,manifestPath:"suites.json",repositoryId:987},true), /repository changed/);
  await assert.rejects(() => discovery.save({enabled:false,expectedVersion:0,workspaceId:"attacker"},true), /Invalid discovery settings/);
  const enable = {enabled:true,productId,manifestPath:".bugspray/suites.json",repositoryId:456};
  const saved = await discovery.save({...enable,expectedVersion:0},true);
  assert.equal(saved.version,1);assert.equal(saved.source,"workspace");assert.equal(saved.status,"ready");
  // A recreated importer reads persisted settings rather than retaining startup config.
  const restarted = createSuiteDiscovery({...options,defaults:{workspaceId:"discovery-contract"}});
  assert.equal((await restarted.read(false)).productId,productId);
  const imports = createCandidateInventoryImports({store,config:restarted.configuration,provider:async()=>({
    getPullRequestHead:async()=>({headSha:"a".repeat(40)}),
    readManifest:async()=>({status:"found",text:JSON.stringify({schemaVersion:1,repository:"example/synthetic-app",productId,suites:[]})})
  })});
  const event={action:"opened",installationId:123,repositoryId:456,repository:"example/synthetic-app",pullRequestNumber:22,pullRequestUrl:"https://github.com/example/synthetic-app/pull/22",headSha:"a".repeat(40),trigger:"ignored",reason:null,triggerSource:null,triggeredBy:null} as const;
  assert.equal((await imports.onEvent(event,"pull_request")).status,"ready");
  const snapshot = (await imports.read(event.headSha,22)).inventory!;
  await assert.rejects(() => discovery.save({enabled:false,expectedVersion:0},true), /changed/);
  await store.batch([{sql:"UPDATE settings SET github_repository_id=789,github_repository='example/other-app' WHERE id=1",values:[]}]);
  assert.equal((await restarted.read(true)).status,"configuration_error");
  assert.equal((await imports.list()).status,"configuration_error","changing GitHub cannot silently rebind discovery");
  assert.equal((await imports.onEvent({...event,repositoryId:789,repository:"example/other-app"},"pull_request")).status,"configuration_error");
  await store.batch([{sql:"UPDATE settings SET github_repository_id=456,github_repository='example/synthetic-app' WHERE id=1",values:[]}]);
  const disabled = await discovery.save({enabled:false,expectedVersion:1},true);
  assert.equal(disabled.enabled,false);assert.equal(disabled.productId,productId);
  assert.equal((await imports.list()).status,"disabled","disable takes effect without a process restart");
  const race = await Promise.allSettled([discovery.save({...enable,expectedVersion:2},true),discovery.save({...enable,expectedVersion:2},true)]);
  assert.equal(race.filter(value=>value.status==="fulfilled").length,1,"one stale concurrent save is rejected");
  assert.equal((await discovery.read(true)).version,3);
  assert.equal((await imports.read(event.headSha,22)).inventory!.id,snapshot.id,"configuration saves retain immutable candidate snapshots");
  await store.batch([{sql:"UPDATE products SET archived_at='now' WHERE id=?",values:[productId]}]);
  assert.equal((await discovery.read(true)).status,"configuration_error");
  await assert.rejects(()=>discovery.save({...enable,expectedVersion:3},true),/active product/);
  await store.batch([{sql:"UPDATE products SET archived_at=NULL WHERE id=?",values:[productId]}]);
  const offline = createSuiteDiscovery({...options,providerReady:async()=>false,webhookReady:false});
  assert.equal((await offline.read(true)).providerReady,false);assert.equal((await offline.read(true)).webhookReady,false);
  await store.batch([{sql:"UPDATE settings SET github_installation_id=NULL WHERE id=1",values:[]}]);
  await assert.rejects(()=>discovery.save({...enable,expectedVersion:3},true),/Connect GitHub/);
  assert.equal((await discovery.read(true)).connectionReady,false);
  await store.batch([{sql:"UPDATE settings SET github_installation_id=123 WHERE id=1",values:[]}]);
}
