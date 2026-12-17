import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { standingExecutionPolicyV1Schema, standingExecutionPolicyV2Schema, standingPolicyReady } from "../../shared/automatic-pr.js";
import { previewBackendCommand } from "../../shared/preview-selection.js";
import { classifyGitHubWebhookEvent } from "./github-webhook.js";
const continuous=standingExecutionPolicyV2Schema.parse({...JSON.parse(readFileSync(new URL("../../../docs/examples/automatic-execution-policy.devnext.v2.json",import.meta.url),"utf8")),enabled:true});
assert.equal(standingPolicyReady(continuous,Date.now()),true,"Reviewed enabled v2 with null expiry is continuous until disabled");
assert.equal(standingPolicyReady({...continuous,enabled:false},Date.now()),false);
assert.equal(standingPolicyReady({...continuous,expiresAt:"2020-01-01T00:00:00Z"},Date.now()),false);
assert.equal(standingPolicyReady({...continuous,expiresAt:"2099-01-01T00:00:00Z"},Date.now()),true);
const legacy=standingExecutionPolicyV1Schema.parse(JSON.parse(readFileSync(new URL("../../../docs/examples/automatic-execution-policy.v1.json",import.meta.url),"utf8")));
assert.equal(standingPolicyReady({...legacy,enabled:true},Date.now()),false,"Legacy expiry semantics remain unchanged");
const db=new DatabaseSync(":memory:");
try {
  db.exec(readFileSync(new URL("../../../migrations/0047_suite_ci_deliveries.sql",import.meta.url),"utf8"));
  db.prepare("INSERT INTO suite_ci_deliveries (workspace_id,repository,product_id,request_id,pull_request_number,plan_id,attempt,request_json,claim_token,delivery_status,receipt_digest,receipt_json,receipt_claim,summary_digest,created_at) VALUES ('w','example/repo','p','original',7,'plan',1,'{}','claim','delivered','digest','{\"status\":\"passed\"}','receipt','summary','2026-11-05T00:00:00Z')").run();
  const original=db.prepare("SELECT * FROM suite_ci_deliveries").get()!;
  for(const name of ["0049_automatic_pr_work.sql","0050_automatic_pr_reconciliation.sql","0075_suite_ci_preflight.sql"]) db.exec(readFileSync(new URL(`../../../migrations/${name}`,import.meta.url),"utf8"));
  const {admission_version,preflight_json,...preserved}=db.prepare("SELECT * FROM suite_ci_deliveries").get()!;
  assert.equal(preflight_json,null);
  assert.deepEqual(preserved,{...original},"Migration preserves exact historical request/receipt/claims/digests");assert.equal(admission_version,"plan-attempt/v1");
  const insert=db.prepare("INSERT INTO suite_ci_deliveries (workspace_id,repository,product_id,request_id,pull_request_number,plan_id,attempt,request_json,claim_token,delivery_status,created_at,admission_version) VALUES ('w','example/repo','p',?,7,'plan',1,'{}','claim','delivered','2026-11-05T00:00:00Z',?)");
  assert.throws(()=>insert.run("manual-second-environment","plan-attempt/v1"),/UNIQUE/);
  insert.run("standing-first-environment","standing-request/v2");insert.run("standing-second-environment","standing-request/v2");
  assert.throws(()=>insert.run("standing-second-environment","standing-request/v2"),/UNIQUE/);
  assert.throws(()=>insert.run("manual-retry","plan-attempt/v1"),/UNIQUE/,"Standing admission cannot bypass the manual plan-attempt ceiling");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM suite_ci_deliveries").get()!.n,3);
}finally{db.close();}
const payload={action:"created",repository:{id:341532874,full_name:"SynclyUS/snc-spa"},installation:{id:1},sender:{login:"maintainer"},issue:{number:7,html_url:"https://github.com/SynclyUS/snc-spa/pull/7",pull_request:{}},comment:{id:77,body:"/preview api=5600",author_association:"COLLABORATOR"}};
assert.equal(classifyGitHubWebhookEvent("issue_comment",payload)!.previewSelectionRequested,true);
assert.equal(classifyGitHubWebhookEvent("issue_comment",{...payload,comment:{...payload.comment,body:"ordinary discussion"}})!.previewSelectionRequested,undefined);
for(const body of ["text /preview api=5600","```\n/preview api=5600\n```","/preview api=0","/preview api=2147483647","/preview api=2147483648"]) assert.equal(previewBackendCommand(body),null);
for (const prefix of ["/preview", "@bugspray"]) {
  for (const selector of ["123", "SynclyUS/api#123", "https://api-pr-123.syncly-dev.net", "https://api-pr-123.syncly-dev.net/"]) {
    const body = `${prefix} api=${selector}`;
    assert.deepEqual(previewBackendCommand(body),{kind:"api-pr",apiPr:123,origin:"https://api-pr-123.syncly-dev.net"},body);
    assert.equal(classifyGitHubWebhookEvent("issue_comment",{...payload,comment:{...payload.comment,body}})!.previewSelectionRequested,true,body);
  }
  assert.deepEqual(previewBackendCommand(`${prefix} api=default`),{kind:"dev-next",origin:"https://api.next.syncly-dev.net"});
  for (const selector of ["Other/api#123", "SynclyUS/other#123", "synclyus/api#123", "https://api-pr-123.next.syncly-dev.net", "http://api-pr-123.syncly-dev.net", "https://api-pr-123.syncly-dev.net.evil.test", "https://api-pr-123.syncly-dev.net/graphql", "https://api-pr-123.syncly-dev.net?x=1", "https://api-pr-123.syncly-dev.net#x", "https://api-pr-2147483647.syncly-dev.net", "https://api-pr-2147483648.syncly-dev.net", "SynclyUS/api#0", "0123"]) assert.equal(previewBackendCommand(`${prefix} api=${selector}`),null,selector);
  for (const body of [`text ${prefix} api=123`, `\`${prefix} api=123\``, `\`\`\`\n${prefix} api=123\n\`\`\``, `${prefix} api=123 trailing`, `${prefix}\napi=123`, prefix]) assert.equal(previewBackendCommand(body),null,body);
}
console.log("Automatic admission migration preserves historical/manual guards; standing per-environment idempotency and exact selection command classification passed; no live calls");
