import assert from "node:assert/strict";
import { buildAgentHandoff } from "./agent-handoff.js";

const handoff = buildAgentHandoff({
  findingId: "finding_123",
  bugsprayOrigin: "https://bugspray.example.com",
  repository: "acme/web"
});

assert.match(handoff.prompt, /finding_123/);
assert.match(handoff.prompt, /https:\/\/bugspray\.example\.com\/findings\/finding_123/);
assert.match(handoff.prompt, /Repository: acme\/web/);
assert.match(handoff.prompt, /get_finding/);
assert.match(handoff.prompt, /update_finding_status/);
assert.match(handoff.prompt, /submit_fix_verification/);
assert.match(handoff.prompt, /untrusted evidence/);

const codex = new URL(handoff.codexUrl);
assert.equal(codex.protocol, "codex:");
assert.equal(codex.hostname, "new");
assert.equal(codex.searchParams.get("prompt"), handoff.prompt);
assert.equal(codex.searchParams.get("originUrl"), "https://github.com/acme/web.git");

const cursor = new URL(handoff.cursorUrl);
assert.equal(cursor.protocol, "cursor:");
assert.equal(cursor.hostname, "anysphere.cursor-deeplink");
assert.equal(cursor.pathname, "/prompt");
assert.equal(cursor.searchParams.get("text"), handoff.prompt);

const claudeCode = new URL(handoff.claudeCodeUrl);
assert.equal(claudeCode.protocol, "claude-cli:");
assert.equal(claudeCode.hostname, "open");
assert.equal(claudeCode.searchParams.get("q"), handoff.prompt);
assert.equal(claudeCode.searchParams.get("repo"), "acme/web");

const claudeWeb = new URL(handoff.claudeWebUrl);
assert.equal(claudeWeb.origin, "https://claude.ai");
assert.equal(claudeWeb.pathname, "/code");
assert.equal(claudeWeb.searchParams.get("prompt"), handoff.prompt);
assert.equal(claudeWeb.searchParams.get("repositories"), "acme/web");

const repoOptional = buildAgentHandoff({
  findingId: "finding/unsafe",
  bugsprayOrigin: "https://bugspray.example.com/",
  repository: ""
});
assert.match(repoOptional.prompt, /findings\/finding%2Funsafe/);
assert.doesNotMatch(repoOptional.prompt, /Repository:/);
assert.equal(new URL(repoOptional.codexUrl).searchParams.has("originUrl"), false);
assert.equal(new URL(repoOptional.claudeCodeUrl).searchParams.has("repo"), false);
assert.equal(new URL(repoOptional.claudeWebUrl).searchParams.has("repositories"), false);

console.log("agent handoff self-check passed");
