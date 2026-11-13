import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import { directRecordsActions } from "./records-github-actions.js";
import { recordsPilotFixture } from "./records-pilot-fixture.js";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const config = { appId: "123", slug: "synthetic", privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), apiUrl: "https://synthetic-github.example", webhookSecret: "" };
const repository = { id: 341532874, fullName: "SynclyUS/snc-spa" }, f = await recordsPilotFixture();
const archive = execFileSync("python3", ["-c", "import io,zipfile,sys\nb=io.BytesIO()\nwith zipfile.ZipFile(b,'w',zipfile.ZIP_DEFLATED) as z:z.writestr('result.json','{}')\nsys.stdout.buffer.write(b.getvalue())"]);
let mode = "normal", permission = "", dispatched = 0, selectedComment = "/preview api=5600";
const repositoryUrls = Object.fromEntries([
  "archive_url","assignees_url","blobs_url","branches_url","collaborators_url","comments_url","commits_url","compare_url","contents_url","contributors_url","deployments_url","downloads_url","events_url","forks_url","git_commits_url","git_refs_url","git_tags_url","issue_comment_url","issue_events_url","issues_url","keys_url","labels_url","languages_url","merges_url","milestones_url","notifications_url","pulls_url","releases_url","stargazers_url","statuses_url","subscribers_url","subscription_url","tags_url","teams_url","trees_url","hooks_url"
].map(key=>[key,`https://api.github.com/repos/SyntheticOrganization/synthetic-records-validation-repository/${key}/{synthetic_ref}`]));
const metadataRepository = {id:341532874,name:"snc-spa",full_name:"SynclyUS/snc-spa",private:true,...repositoryUrls};
const fullRunPage = {total_count:1139,workflow_runs:Array.from({length:100},(_,i)=>({
  id:1000-i,path:".github/workflows/pr-preview-deploy.yml",event:"pull_request_target",head_sha:f.control.runnerCommit,head_branch:"main",display_title:`SPA preview automatic PR ${3660+i}`,status:"completed",conclusion:"success",run_attempt:1,created_at:new Date(f.time).toISOString(),
  repository:metadataRepository,head_repository:metadataRepository,actor:{id:123,login:"synthetic[bot]",type:"Bot"},triggering_actor:{id:123,login:"synthetic[bot]",type:"Bot"},pull_requests:[]
}))};
assert.ok(Buffer.byteLength(JSON.stringify(fullRunPage))>1024*1024,"Realistic 100-run metadata page reproduces the former JSON bound");
let manifestRef: string | null = null;
const original = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.hostname.endsWith(".blob.core.windows.net")) {
    assert.equal(init?.headers, undefined, "never forward the App token to signed artifact storage");
    assert.equal(init?.redirect, "manual", "Workers supports manual redirect rejection");
    return mode === "download-redirect" ? new Response(null, { status: 302, headers: { Location: "https://foreign.example/rejected" } }) : new Response(archive);
  }
  assert.equal(url.origin, config.apiUrl);
  if (url.pathname.endsWith("/access_tokens")) {
    const body = JSON.parse(String(init?.body)); assert.deepEqual(body.repository_ids, [repository.id]);
    assert.ok([JSON.stringify({ actions: "read" }), JSON.stringify({ actions: "write" }), JSON.stringify({ contents: "read" }), JSON.stringify({ pull_requests: "read" }), JSON.stringify({ checks: "write" })].includes(JSON.stringify(body.permissions)));
    permission = JSON.stringify(body.permissions); return Response.json({ token: "synthetic-scoped-token" });
  }
  const headers = new Headers(init?.headers); assert.equal(headers.get("Authorization"), "Bearer synthetic-scoped-token");
  assert.equal(init?.redirect, "manual");
  if (url.pathname.endsWith("/issues/3660/comments")) return Response.json([
    {id:71,body:selectedComment,created_at:"2026-11-05T00:00:00Z",user:{login:"maintainer"}},
    {id:72,body:"/preview api=9999",created_at:"2026-11-05T00:00:01Z",user:{login:"triage-user"}},
    {id:73,body:"ordinary discussion",created_at:"2026-11-05T00:00:02Z",user:{login:"maintainer"}}
  ]);
  if (url.pathname.includes("/collaborators/")) return Response.json({permission:url.pathname.includes("triage-user")?"triage":"write"});
  if (/\/actions\/(?:workflows\/[^/]+\/)?runs$/.test(url.pathname)) {
    assert.equal(url.searchParams.get("per_page"),"100","Keep the full existing search window");
    if (url.pathname.includes("pr-preview-deploy")) assert.equal(url.searchParams.get("head_sha"),f.control.runnerCommit,"Preview runs are looked up by commit, never by recency across all PRs");
    return mode === "oversize-run-list" ? new Response(" ".repeat(4*1024*1024+1)) : Response.json(fullRunPage);
  }
  if (url.pathname.endsWith("/dispatches")) {
    assert.equal(permission, JSON.stringify({ actions: "write" }));
    const dispatchedBody = JSON.parse(String(init?.body));
    assert.deepEqual(JSON.parse(dispatchedBody.inputs.request_json), f.request);
    if (dispatchedBody.inputs.standing_policy_json) {
      assert.equal(dispatchedBody.inputs.approval_run_id, undefined);
      assert.equal(dispatchedBody.inputs.profile, "records-bugspray");
      assert.equal(JSON.parse(dispatchedBody.inputs.standing_policy_json).kind, "standing-policy");
    } else assert.deepEqual({ ...dispatchedBody, inputs: { ...dispatchedBody.inputs, request_json: undefined } }, { ref: "main", inputs: { profile: "records-bugspray", request_json: undefined, approval_run_id: "20" } });
    dispatched++; return new Response(null, { status: 204 });
  }
  if (url.pathname.endsWith("/zip")) return new Response(null, { status: 302, headers: { Location: mode === "redirect" ? "https://foreign.example/token-should-never-arrive" : "https://synthetic.blob.core.windows.net/signed?not-a-real-secret" } });
  if (url.pathname.endsWith("/artifacts/31")) return Response.json({ workflow_run: { id: mode === "wrong-run" ? 999 : 30 }, expired: mode === "expired", size_in_bytes: archive.length });
  if(mode==="oversize-non-list")return new Response(" ".repeat(1024*1024+1));
  if(mode==="rate-limited")return new Response("{}",{status:403,headers:{"x-ratelimit-remaining":"0"}});
  if(mode==="secondary-limit")return new Response("{}",{status:429,headers:{"retry-after":"60"}});
  if(mode==="forbidden")return new Response("{}",{status:403});
  if (url.pathname.endsWith("/contents/.bugspray/suites.json")) { manifestRef = url.searchParams.get("ref"); return Response.json({ encoding: "base64", content: "" }); }
  return Response.json({ object: { sha: f.control.runnerCommit } });
};
try {
  const actions = directRecordsActions(config, 123, repository), signal = new AbortController().signal;
  await actions({ kind: "main" }, signal); assert.equal(permission, JSON.stringify({ contents: "read" }));
  await actions({ kind: "dispatch", request: f.request, approvalRunId: 20 }, signal); assert.equal(dispatched, 1);
  await actions({ kind: "dispatch-standing", request: f.request, authorization: { kind: "standing-policy", schemaVersion: 1, policyId: "syncly-records-full/v1", policyDigest: "a".repeat(64), declaration: f.control.declaration } }, signal);
  assert.equal(dispatched, 2);
  await actions({ kind: "pr", pr: 3660 }, signal); assert.equal(permission, JSON.stringify({ pull_requests: "read" }));
  await actions({ kind: "standing-policy" }, signal); assert.equal(permission, JSON.stringify({ contents: "read" }));
  await actions({ kind: "standing-manifest", commit: f.control.runnerCommit }, signal); assert.equal(permission, JSON.stringify({ contents: "read" }));
  assert.equal(manifestRef, f.control.runnerCommit, "The standing manifest is read at the exact runner commit, never a moving ref");
  await assert.rejects(actions({ kind: "standing-manifest", commit: "main" } as never, signal), "Only a full commit SHA names the manifest");
  mode="oversize-non-list";
  await assert.rejects(actions({kind:"standing-policy"},signal),/Response exceeds the read limit/,"Ordinary JSON reads keep their existing 1 MiB limit");mode="normal";
  for (const [next, code] of [["rate-limited","records_github_rate_limited"],["secondary-limit","records_github_rate_limited"],["forbidden","records_github_http_403"]]) {
    mode=next;await assert.rejects(actions({kind:"main"},signal),new RegExp(`^Error: ${code}$`),"Rate limits are told apart from a refused permission");mode="normal";
  }
  for (const operation of [{kind:"preview-runs",headSha:f.control.runnerCommit} as const,{kind:"runs"} as const,{kind:"baseline",candidate:f.control.runnerCommit} as const]) {
    assert.deepEqual(await actions(operation,signal),fullRunPage,"All 100 metadata records survive transport; provider still owns trust checks");
    assert.equal(permission,JSON.stringify({actions:"read"}));
    mode="oversize-run-list";await assert.rejects(actions(operation,signal),/Response exceeds the read limit/);mode="normal";
  }
  assert.deepEqual(await actions({kind:"selection",pr:3660},signal),{commentId:71,createdAt:"2026-11-05T00:00:00Z",backend:{kind:"api-pr",apiPr:5600,origin:"https://api-pr-5600.syncly-dev.net"}},"Repository permission is independently verified; triage cannot change selected backend");
  for (const prefix of ["/preview", "@bugspray"]) for (const selector of ["5600", "SynclyUS/api#5600", "https://api-pr-5600.syncly-dev.net", "https://api-pr-5600.syncly-dev.net/"]) {
    selectedComment = `${prefix} api=${selector}`;
    assert.deepEqual(await actions({kind:"selection",pr:3660},signal),{commentId:71,createdAt:"2026-11-05T00:00:00Z",backend:{kind:"api-pr",apiPr:5600,origin:"https://api-pr-5600.syncly-dev.net"}},selectedComment);
  }
  assert.equal(permission,JSON.stringify({pull_requests:"read"}));
  assert.deepEqual(await actions({ kind: "artifact", runId: 30, artifactId: 31, file: "result.json" }, signal), { text: "{}" });
  assert.equal(permission, JSON.stringify({ actions: "read" }));
  for (const next of ["redirect", "download-redirect", "wrong-run", "expired"]) { mode = next; await assert.rejects(actions({ kind: "artifact", runId: 30, artifactId: 31, file: "result.json" }, signal)); }
  assert.throws(() => directRecordsActions(config, 123, { ...repository, id: 999 }));
  await assert.rejects(actions({ kind: "dispatch", request: { ...f.request, command: "untrusted" }, approvalRunId: 20 } as never, signal));
} finally { globalThis.fetch = original; }
console.log("Records GitHub transport: fixed main workflow, per-repository least scopes, bounded authenticated ZIP, safe redirects and rejected external input passed");
