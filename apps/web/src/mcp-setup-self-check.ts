import assert from "node:assert/strict";
import { copyText, defaultMcpAuthentication, mcpClientSetup } from "./components/mcp-setup-card.js";
import { oauthReturnPath } from "./oauth-return.js";

const endpoint = "https://syncly.bugspray.io/mcp";

assert.equal(defaultMcpAuthentication(true), "oauth");
assert.equal(defaultMcpAuthentication(false), "service_token");

const codexOauth = mcpClientSetup("Codex", endpoint, "oauth");
assert.match(codexOauth.content, /codex mcp add bugspray --url https:\/\/syncly\.bugspray\.io\/mcp/);
assert.match(codexOauth.content, /codex mcp login bugspray/);
assert.doesNotMatch(codexOauth.content, /TOKEN|bearer/i);
assert.deepEqual(codexOauth.action, {
  label: "Open in Codex",
  url: "codex://settings/connections",
  copyContent: endpoint
});

let copiedText = "";
assert.equal(await copyText(endpoint, { writeText: async (content) => { copiedText = content; } }), "copied");
assert.equal(copiedText, endpoint);
assert.equal(await copyText(endpoint, { writeText: async () => { throw new Error("Clipboard unavailable"); } }), "failed");

const codexAutomation = mcpClientSetup("Codex", endpoint, "service_token");
assert.match(codexAutomation.content, /--bearer-token-env-var BUGSPRAY_MCP_TOKEN/);
assert.doesNotMatch(codexAutomation.content, /QA_SUITE_TOKEN/);

const claudeOauth = mcpClientSetup("Claude Code", endpoint, "oauth");
assert.doesNotMatch(claudeOauth.content, /Authorization|TOKEN/);
assert.match(claudeOauth.content, /--transport http --scope user bugspray/);
assert.match(mcpClientSetup("Claude Code", endpoint, "service_token").content, /BUGSPRAY_MCP_TOKEN/);

const cursorOauth = mcpClientSetup("Cursor", endpoint, "oauth");
assert.doesNotMatch(cursorOauth.content, /Authorization|TOKEN/);
assert.match(mcpClientSetup("Cursor", endpoint, "service_token").content, /BUGSPRAY_MCP_TOKEN/);

const geminiOauth = mcpClientSetup("Gemini CLI", endpoint, "oauth");
assert.doesNotMatch(geminiOauth.content, /Authorization|TOKEN/);
assert.match(geminiOauth.content, /gemini mcp add bugspray .* --transport http --scope user/);
assert.match(mcpClientSetup("Gemini CLI", endpoint, "service_token").content, /BUGSPRAY_MCP_TOKEN/);

const openCodeOauth = mcpClientSetup("OpenCode", endpoint, "oauth");
assert.doesNotMatch(openCodeOauth.content, /"oauth"/);
assert.doesNotMatch(openCodeOauth.content, /Authorization|TOKEN/);
const openCodeAutomation = mcpClientSetup("OpenCode", endpoint, "service_token");
assert.match(openCodeAutomation.content, /"oauth": false/);
assert.match(openCodeAutomation.content, /BUGSPRAY_MCP_TOKEN/);

assert.equal(
  oauthReturnPath("?oauth_return=%2Foauth%2Fauthorize%3Fclient_id%3Dclient_1%26state%3Dcodex"),
  "/oauth/authorize?client_id=client_1&state=codex"
);
assert.equal(oauthReturnPath("?oauth_return=https%3A%2F%2Fattacker.example%2Foauth%2Fauthorize"), null);
assert.equal(oauthReturnPath("?oauth_return=%2Fsettings"), null);

console.log("MCP setup self-check passed");
