import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { InventoryStatus } from "./suite-inventory.js";
import type { CandidateInventoryView } from "../../shared/suite-inventory-import.js";
import { readFileSync } from "node:fs";
const manifest=JSON.parse(readFileSync(new URL("../../../docs/examples/suite-manifest.v1.json",import.meta.url),"utf8"));
const data:CandidateInventoryView={status:"ready",freshness:"current",scope:{workspaceId:"synthetic",repository:manifest.repository,productId:manifest.productId},candidateCommit:"a".repeat(40),manifestPath:".bugspray/suites.json",manifestDigest:"b".repeat(64),inventory:{...{workspaceId:"synthetic",repository:manifest.repository,productId:manifest.productId},id:"id",candidateCommit:"a".repeat(40),manifestPath:".bugspray/suites.json",manifestDigest:"b".repeat(64),importedAt:"now",manifest,catalogResolution:"not_requested"}};
const markup=renderToStaticMarkup(<InventoryStatus data={data}/>);
assert.match(markup,/Inventory imported/);assert.match(markup,/Synthetic saved-view/);assert.match(markup,/Declared CI locator/);assert.match(markup,/fixtures|Fixtures/);assert.match(markup,/current intent/);assert.match(markup,/does not establish that tests ran or passed/);assert.doesNotMatch(markup,/<button|<input/);
for(const status of ["missing","invalid","provider_unavailable","configuration_error"])assert.match(renderToStaticMarkup(<InventoryStatus data={{status,reason:"Readable rejection <script>"}}/>),/Readable rejection &lt;script&gt;/);
assert.match(renderToStaticMarkup(<InventoryStatus data={{...data,freshness:"superseded"}}/>),/no longer the PR head/);
assert.match(renderToStaticMarkup(<InventoryStatus data={{...data,freshness:"unverified"}}/>),/freshness is unknown/);
assert.match(renderToStaticMarkup(<InventoryStatus data={{...data,inventory:{...data.inventory!,manifest:{...manifest,suites:[]}}}}/>),/declares no suites/);
assert.match(renderToStaticMarkup(<InventoryStatus data={{status:"not_imported"}}/>),/Pending inventory/);
assert.match(renderToStaticMarkup(<InventoryStatus data={{status:"disabled"}}/>),/Automatic import disabled/);
console.log("Suite inventory UI self-check passed");

// The dedicated catalog view preserves candidate provenance and read-only declarations.
const { CandidateDetails, SuiteDeclaration, InventoryNotice, SnapshotList } = await import("./suite-catalog.js");
const { MemoryRouter } = await import("react-router-dom");
const candidateMarkup = renderToStaticMarkup(<CandidateDetails data={data} productName="Synthetic product" onSelect={() => {}}/>);
for (const literal of [data.candidateCommit!,data.manifestDigest!,data.scope!.workspaceId,data.scope!.productId,"Synthetic product","Current when checked"]) assert.ok(candidateMarkup.includes(literal));
const declarationMarkup = renderToStaticMarkup(<SuiteDeclaration suite={manifest.suites[0]} data={data} pr={7}/>);
assert.match(declarationMarkup,/Resolving workflow references/);
assert.match(declarationMarkup,/Read-only declaration/);
assert.match(declarationMarkup,new RegExp(`/blob/${data.candidateCommit}/.bugspray/suites.json`));
assert.match(declarationMarkup,/Current intent: stable workflow references/);
assert.doesNotMatch(declarationMarkup,/<input|<form|<select/);
for (const status of ["missing","invalid","not_imported","disabled","configuration_error","scope_mismatch","provider_unavailable"]) {
  const notice=renderToStaticMarkup(<InventoryNotice data={{status,reason:"Synthetic <rejection>"}}/>);
  assert.match(notice,/Synthetic &lt;rejection&gt;/); assert.doesNotMatch(notice,/<main/);
}
const snapshotMarkup=renderToStaticMarkup(<MemoryRouter><SnapshotList data={{status:"enabled",scope:data.scope,manifestPath:data.manifestPath,candidates:[{candidateCommit:data.candidateCommit!,pullRequestNumber:7,status:"ready",checkedAt:"2026-11-03T13:18:00Z"}]}}/></MemoryRouter>);
assert.match(snapshotMarkup,/repository=example%2Fsynthetic-app/);
assert.match(snapshotMarkup,/pr=7/);
assert.match(snapshotMarkup,/Product unavailable/);
console.log("Dedicated suite catalog provenance and state checks passed");
