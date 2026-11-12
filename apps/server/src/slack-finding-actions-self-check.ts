import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import express from "express";
import { createSlackFindingActions } from "./slack-finding-actions.js";
import { createSqliteCatalogStore } from "./catalog-sqlite.js";
import { createD1CatalogStore } from "./catalog-d1.js";
import { createSqliteD1 } from "./sqlite-d1-self-check.js";
import { asFinding } from "./finding-row.js";
import { readFixAgentConfig } from "./fix-agent.js";
import { verifySlackSignature } from "./slack-signature.js";
import { registerSlackActionRoute, slackActionsPath } from "./slack-action-route.js";
import { postFindingToSlack } from "./slack.js";
import { HttpError } from "./validation.js";
import { registerFindingFixRoutes } from "./finding-fixes.js";
import { createAccessControl } from "./access.js";
import { tenantRoleAllowsRequest } from "./tenant-authorization.js";
import type { FindingFixState } from "../../shared/types.js";

const secret = "local-signing-secret";
const timestamp = String(Math.floor(Date.now() / 1000));
const raw = Buffer.from("payload=%7B%7D");
const signature = "v0=" + createHmac("sha256", secret).update(`v0:${timestamp}:`).update(raw).digest("hex");
assert(verifySlackSignature(secret, timestamp, signature, raw));
assert(!verifySlackSignature(secret, timestamp, signature, Buffer.from("payload={}")));
assert(!verifySlackSignature(secret, timestamp, signature, raw, Date.now() + 301_000));
assert(!verifySlackSignature(undefined, timestamp, signature, raw));
assert.equal(readFixAgentConfig({}), null);
assert.throws(() => readFixAgentConfig({ BUGSPRAY_FIX_AGENT: "other" }));
assert.throws(() => readFixAgentConfig({ BUGSPRAY_FIX_AGENT: "cursor", BUGSPRAY_FIX_REPOSITORY: "https://user:password@example.com/repo" }));

const originalFetch = globalThis.fetch;
for (const adapter of ["sqlite", "d1"] as const) {
  const db = new DatabaseSync(":memory:");
  for (const file of readdirSync(new URL("../../../migrations/", import.meta.url)).filter(name => name.endsWith(".sql")).sort()) {
    db.exec(readFileSync(new URL(`../../../migrations/${file}`, import.meta.url), "utf8"));
  }
  db.prepare("UPDATE settings SET slack_access_token='test-token', slack_team_id='TTEAM', slack_channel_id='CCHAN' WHERE id=1").run();
  const now = new Date().toISOString();
  for (const [email, role] of [["alex@example.com", "reviewer"], ["sam@example.com", "reviewer"], ["viewer@example.com", "read_only"]]) {
    db.prepare("INSERT INTO tenant_memberships (email, role, created_at, updated_at) VALUES (?, ?, ?, ?)").run(email!, role!, now, now);
  }
  db.prepare(`INSERT INTO findings (id, title, description, severity, status, repro_steps, created_at, updated_at)
    VALUES ('finding-test', 'Account filter resets after navigation', 'The Active filter is lost when returning to Accounts.', 6, 'open', '["Open Accounts","Select Active","Open an account and return"]', ?, ?)`).run(now, now);
  const getFinding = (id: string) => { const row = db.prepare("SELECT * FROM findings WHERE id=?").get(id); return row ? asFinding(row) : null; };
  const queue: string[] = [];
  const calls: Array<{ method: string; body: Record<string, any> }> = [];
  const updates: Array<{ body: Record<string, unknown>; actor: string }> = [];
  let launches = 0;
  let cursorFindingNumber = getFinding("finding-test")!.publicNumber;
  let cursorFails = false;
  let releaseLaunch: (() => void) | undefined;
  let runStatus = "RUNNING";
  let slackUserEmail = "alex@example.com";
  let slowModal = false;
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (input instanceof Request) init = { method: input.method, headers: input.headers, body: await input.text() };
    if (url.startsWith("https://cursor.test")) {
      assert.equal(new Headers(init?.headers).get("authorization"), `Basic ${btoa("test-cursor-key:")}`);
      if (init?.method === "POST") {
        launches++;
        const body = JSON.parse(String(init.body));
        assert.deepEqual(body.model, { id: "grok-4.7", params: [
          { id: "context", value: "256k" }, { id: "reasoning_effort", value: "medium" }, { id: "fast", value: "false" }
        ] });
        assert.equal(body.autoCreatePR, true);
        assert.equal(body.skipReviewerRequest, true);
        assert.equal(body.workOnCurrentBranch, false);
        assert.deepEqual(body.repos, [{ url: "https://github.com/example/product", startingRef: "main" }]);
        assert.match(body.prompt.text, /Account filter resets/);
        assert.ok(body.prompt.text.split("\n\n").includes(`Include this source link in the pull request description's Summary section: [Bugspray finding](https://tenant.example.com/findings/${cursorFindingNumber}).`));
        if (cursorFails) throw new Error("Simulated lost launch response");
        if (releaseLaunch) await new Promise<void>(resolve => { releaseLaunch = resolve; });
        return Response.json({ agent: { id: "agent-1" }, run: { id: "run-1" } });
      }
      return Response.json({ status: runStatus, git: { branches: runStatus === "FINISHED" ?
        [{ repoUrl: "github.com/example/product", prUrl: "https://github.com/example/product/pull/42" }] : [] } });
    }
    const method = new URL(url).pathname.slice(1);
    if (method === "upload") return new Response("ok");
    const body = init?.body instanceof URLSearchParams ? Object.fromEntries(init.body) : JSON.parse(String(init?.body));
    calls.push({ method, body });
    if (method === "views.open" && slowModal) return new Promise<Response>((_resolve, reject) => {
      const guard = setTimeout(() => reject(new Error("Modal request exceeded Slack's acknowledgement deadline")), 3000);
      init!.signal!.addEventListener("abort", () => { clearTimeout(guard); reject(init!.signal!.reason); }, { once: true });
    });
    if (method === "users.info") {
      assert.equal(new Headers(init?.headers).get("content-type"), "application/x-www-form-urlencoded", "Slack ignores JSON arguments for users.info");
      assert.equal(body.user, slackUserEmail === "sam@example.com" ? "USAM" : "UALEX", "Look up the actor from the Slack interaction");
      return Response.json({ ok: true, user: { profile: { email: slackUserEmail } } });
    }
    if (method === "files.getUploadURLExternal") return Response.json({ ok: true, upload_url: "https://slack.test/upload", file_id: "video-1" });
    return Response.json({ ok: true, ts: "123.456" });
  };
  const actions = createSlackFindingActions({ store: adapter === "sqlite" ? createSqliteCatalogStore(db) : createD1CatalogStore(createSqliteD1(db) as unknown as D1Database),
    apiUrl: "https://slack.test", publicUrl: "https://tenant.example.com", getFinding,
    fixAgent: readFixAgentConfig({ BUGSPRAY_FIX_AGENT: "cursor", BUGSPRAY_CURSOR_API_KEY: "test-cursor-key",
      BUGSPRAY_FIX_REPOSITORY: "https://github.com/example/product", CURSOR_API_URL: "https://cursor.test" }),
    token: async () => "test-token", enqueue: async id => { queue.push(id); },
    updateFinding: async (id, body, actor, expectedStatus) => {
      if (expectedStatus !== undefined && getFinding(id)?.status !== expectedStatus) throw new HttpError(409, "Finding status changed.");
      updates.push({ body, actor: actor.id });
      for (const [field, key] of [["status", "status"], ["assigneeEmail", "assignee_email"], ["falsePositiveFeedback", "false_positive_feedback"]]) {
        if (body[field!] !== undefined) db.prepare(`UPDATE findings SET ${key}=? WHERE id=?`).run(String(body[field!]), id);
      }
      return getFinding(id)!;
    }
  });
  try {
    const finding = getFinding("finding-test")!;
    let releaseVideo!: (body: BodyInit) => void;
    const videoBody = new Promise<BodyInit>(resolve => { releaseVideo = resolve; });
    let parentRemembered!: () => void;
    const remembered = new Promise<void>(resolve => { parentRemembered = resolve; });
    const notification = postFindingToSlack("https://slack.test", "test-token", "CCHAN", finding, "https://tenant.example.com/1",
      { filename: "repro.webm", sizeBytes: 2, mimeType: "video/webm", body: () => videoBody }, "new", {
      blocks: await actions.blocks(finding), remember: async ts => { await actions.remember(finding, "CCHAN", ts); parentRemembered(); }
    });
    await remembered;
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM slack_finding_messages").get()?.count, 1);
    const card = calls.find(call => call.method === "chat.postMessage")!.body.blocks;
    assert.deepEqual(card.find((block: any) => block.type === "actions").elements.map((element: any) => element.text.text),
      ["Fix", "False positive", "Assign to me"]);
    assert(card.some((block: any) => block.text?.text === `<https://tenant.example.com/findings/${finding.publicNumber}|Open finding>`));
    const click = (actionId: string, nonce = "1", changes = {}) => ({ type: "block_actions", team: { id: "TTEAM" }, user: { id: "UALEX" },
      channel: { id: "CCHAN" }, message: { ts: "123.456" }, trigger_id: "trigger", actions: [{ action_id: actionId, value: finding.id, action_ts: nonce }], ...changes });
    await assert.rejects(actions.accept(click("bugspray_assign", "1", { team: { id: "TOTHER" } })), /not connected/);
    await assert.rejects(actions.accept(click("bugspray_assign", "1", { channel: { id: "COTHER" } })), /not connected/);
    await actions.accept(click("bugspray_assign"));
    await actions.accept(click("bugspray_assign"));
    await Promise.all(queue.splice(0).map(id => actions.process(id)));
    assert.equal(updates.length, 1, "Slack redelivery performs one update");
    assert.equal(getFinding(finding.id)?.assigneeEmail, "alex@example.com");
    const refreshed = calls.filter(call => call.method === "chat.update").at(-1)!.body;
    assert.equal(refreshed.ts, "123.456");
    assert.equal(refreshed.file_ids, undefined, "Refreshing controls must not replace the attached video");
    assert.equal(updates[0]?.actor, "alex@example.com");
    releaseVideo(new Uint8Array([1, 2]));
    await notification;
    const completion = calls.find(call => call.method === "files.completeUploadExternal")!;
    assert.deepEqual(completion.body, { files: [{ id: "video-1" }] }, "Finalize privately before attaching to the recorded parent");
    assert.deepEqual(calls.filter(call => call.method === "chat.update").at(-1)?.body,
      { channel: "CCHAN", ts: "123.456", file_ids: ["video-1"] }, "A late video upload must not overwrite a teammate's refreshed controls");
    assert.equal(calls.filter(call => call.method === "chat.postMessage").length, 1, "Video is attached to the single interactive parent");
    assert.equal(getFinding(finding.id)?.assigneeEmail, "alex@example.com");
    slackUserEmail = "sam@example.com";
    await actions.accept(click("bugspray_assign", "2", { user: { id: "USAM" } }));
    await actions.process(queue.pop()!);
    assert.equal(getFinding(finding.id)?.assigneeEmail, "sam@example.com");
    slackUserEmail = "viewer@example.com";
    await actions.accept(click("bugspray_assign", "3")); await actions.process(queue.pop()!);
    assert.equal(getFinding(finding.id)?.assigneeEmail, "sam@example.com", "Read-only users cannot claim findings");
    assert.match(String(calls.at(-1)?.body.text), /match an active/);
    slackUserEmail = "alex@example.com";
    await actions.accept(click("bugspray_false_positive"));
    const view = calls.find(call => call.method === "views.open")!.body.view;
    const submit = (reason: string) => ({ type: "view_submission", team: { id: "TTEAM" }, user: { id: "UALEX" },
      view: { ...view, id: "view-1", state: { values: { reason: { reason: { value: reason } } } } } });
    assert.equal((await actions.accept(submit("  "))).response_action, "errors");
    await actions.accept(submit("The filter is intentionally cleared when leaving this view.")); await actions.process(queue.pop()!);
    assert.equal(getFinding(finding.id)?.status, "dismissed");
    const dismissedCard = calls.filter(call => call.method === "chat.update").at(-1)!.body.blocks;
    assert(!dismissedCard.some((block: any) => block.type === "actions"), "Closed findings keep their link without an empty actions block");
    assert.match(getFinding(finding.id)!.falsePositiveFeedback!, /intentionally cleared/);
    db.prepare("UPDATE findings SET status='open'").run();
    await actions.accept(click("bugspray_fix", "4"));
    await actions.accept(click("bugspray_fix", "5"));
    releaseLaunch = () => {};
    const processing = actions.process(queue.shift()!);
    while (!launches) await new Promise(resolve => setTimeout(resolve, 1));
    await actions.process(queue.shift()!);
    assert.equal(launches, 1, "Concurrent clicks cannot launch two agents");
    releaseLaunch!(); await processing; releaseLaunch = undefined;
    assert.equal(getFinding(finding.id)?.status, "in_progress");
    assert.equal(getFinding(finding.id)?.assigneeEmail, "sam@example.com", "Launching does not steal human ownership");
    runStatus = "FINISHED";
    await actions.reconcile();
    assert.equal(getFinding(finding.id)?.status, "in_progress", "A PR is not fix verification");
    assert(calls.some(call => call.method === "chat.postMessage" && String(call.body.text).includes("pull/42")));
    assert(JSON.stringify(await actions.blocks(getFinding(finding.id)!)).includes("View fix run"));
    db.prepare("UPDATE findings SET status='fixed'").run(); await actions.reconcile();
    db.prepare("UPDATE findings SET status='open'").run(); cursorFails = true;
    await actions.accept(click("bugspray_fix", "6")); await assert.rejects(actions.process(queue.pop()!), /lost launch response/);
    await actions.accept(click("bugspray_fix", "7")); await actions.process(queue.pop()!);
    assert.equal(launches, 2, "Unknown launch outcome prevents an automatic duplicate");
    assert.equal(db.prepare("SELECT status FROM finding_fix_runs ORDER BY created_at DESC LIMIT 1").get()?.status, "unknown");

    db.prepare(`INSERT INTO findings (id, title, description, severity, status, repro_steps, created_at, updated_at)
      VALUES ('finding-race', 'Account filter resets after navigation', 'Same workflow in another finding', 6, 'open', '[]', ?, ?)`).run(now, now);
    await actions.remember(getFinding("finding-race")!, "CCHAN", "456.789");
    cursorFindingNumber = getFinding("finding-race")!.publicNumber;
    cursorFails = false; releaseLaunch = () => {};
    await actions.accept(click("bugspray_fix", "race", { message: { ts: "456.789" },
      actions: [{ action_id: "bugspray_fix", value: "finding-race", action_ts: "race" }] }));
    const racing = actions.process(queue.pop()!);
    while (launches < 3) await new Promise(resolve => setTimeout(resolve, 1));
    db.prepare("UPDATE findings SET status='dismissed' WHERE id='finding-race'").run();
    releaseLaunch!(); await racing; releaseLaunch = undefined;
    assert.equal(getFinding("finding-race")?.status, "dismissed", "A late agent launch cannot reopen a teammate's closed finding");
    if (adapter === "sqlite") {
      slowModal = true;
      const started = Date.now();
      await assert.rejects(actions.accept(click("bugspray_false_positive", "slow-modal")), { name: "TimeoutError" });
      assert(Date.now() - started < 2900, "A stalled Slack modal must fail inside the three-second acknowledgement window");
      slowModal = false;
    }

    const app = express(); registerSlackActionRoute(app, secret, actions);
    const access = createAccessControl({ enabled: true, adminPassword: "", apiToken: "", publicOrigin: "", secureCookie: false,
      accessJwtVerifier: async assertion => ({ id: assertion, email: `${assertion}@example.com`, name: assertion,
        role: assertion === "viewer" ? "read_only" : "reviewer" }),
      authorizeIdentity: (identity, req) => tenantRoleAllowsRequest(identity.role!, req.method, new URL(req.originalUrl, "http://test").pathname) });
    app.use("/api", access.requireApiAccess);
    registerFindingFixRoutes(app, actions.fixes);
    app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(error instanceof HttpError ? error.status : 500).json({ error: error instanceof HttpError ? error.message : "Provider request failed." });
    });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.on("listening", resolve));
    const address = server.address(); assert(address && typeof address === "object");
    const endpoint = `http://127.0.0.1:${address.port}${slackActionsPath}`;
    const requestBody = new URLSearchParams({ payload: JSON.stringify(click("bugspray_assign", "8")) }).toString();
    try {
      const headers = { "Content-Type": "application/x-www-form-urlencoded", "X-Slack-Request-Timestamp": timestamp,
        "X-Slack-Signature": "v0=" + createHmac("sha256", secret).update(`v0:${timestamp}:${requestBody}`).digest("hex") };
      assert.equal((await originalFetch(endpoint, { method: "POST", body: requestBody, headers })).status, 200);
      assert.equal((await originalFetch(endpoint, { method: "POST", body: requestBody + "x", headers })).status, 401);
      const fixUrl = (id: string) => `http://127.0.0.1:${address.port}/api/findings/${id}/fix`;
      const webRequest = (id: string, method = "GET", role = "reviewer") => originalFetch(fixUrl(id), { method, headers: { "Cf-Access-Jwt-Assertion": role, Origin: new URL(fixUrl(id)).origin } });
      db.prepare(`INSERT INTO findings (id, title, description, severity, status, repro_steps, created_at, updated_at)
        SELECT 'finding-web', title, description, severity, 'open', repro_steps, created_at, updated_at FROM findings WHERE id='finding-test'`).run();
      const webFinding = getFinding("finding-web")!;
      cursorFindingNumber = webFinding.publicNumber;
      assert.equal((await originalFetch(fixUrl(webFinding.id))).status, 401);
      assert.equal((await webRequest(webFinding.id, "POST", "viewer")).status, 403);
      assert.deepEqual(await (await webRequest(webFinding.id, "GET", "viewer")).json(), { available: true, eligible: true, run: null });
      assert.equal((await webRequest("missing")).status, 404);
      assert.equal((await webRequest("finding-race", "POST")).status, 409, "Closed findings cannot launch");
      releaseLaunch = () => {};
      const beforeWebLaunches = launches;
      const pendingWeb = webRequest(webFinding.id, "POST");
      while (launches === beforeWebLaunches) await new Promise(resolve => setTimeout(resolve, 1));
      const duplicate = await webRequest(webFinding.id, "POST");
      assert.equal(duplicate.status, 200);
      assert.equal(((await duplicate.json()) as FindingFixState).run?.status, "starting");
      await actions.remember(webFinding, "CCHAN", "web.123");
      await actions.accept(click("bugspray_fix", "web-race", { message: { ts: "web.123" },
        actions: [{ action_id: "bugspray_fix", value: webFinding.id, action_ts: "web-race" }] }));
      await actions.process(queue.pop()!);
      assert.equal(launches, beforeWebLaunches + 1, "Web and Slack share the same durable launch claim");
      releaseLaunch!(); releaseLaunch = undefined;
      const launched = await pendingWeb;
      assert.equal(launched.status, 201);
      const running = await launched.json() as FindingFixState;
      assert.equal(running.run?.status, "running");
      assert.equal(running.run?.agentUrl, "https://cursor.com/agents/agent-1");
      assert.equal(JSON.stringify(running).includes("test-cursor-key"), false);
      assert.equal(getFinding(webFinding.id)?.status, "in_progress");
      assert.equal(db.prepare("SELECT requested_by FROM finding_fix_runs WHERE finding_id=?").get(webFinding.id)?.requested_by, "reviewer@example.com");
      assert.deepEqual(await (await webRequest(webFinding.id, "GET", "viewer")).json(), running);
      assert.equal((await webRequest(webFinding.id, "POST")).status, 200);
      const unknown = await webRequest("finding-test", "POST");
      assert.equal(((await unknown.json()) as FindingFixState).run?.status, "unknown");
      assert.equal(launches, beforeWebLaunches + 1, "Reloads and unknown outcomes cannot duplicate a cloud run");
      db.prepare("UPDATE findings SET archived_at=? WHERE id=?").run(now, webFinding.id);
      assert.equal((await webRequest(webFinding.id, "POST")).status, 404);
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  } finally { globalThis.fetch = originalFetch; db.close(); }
}
console.log("Slack finding actions self-check passed for SQLite and D1");
