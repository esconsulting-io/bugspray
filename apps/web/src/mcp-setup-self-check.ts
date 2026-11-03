import assert from "node:assert/strict";
import {
  additionalMcpClients,
  authenticationAfterClientSelection,
  clientRequiresOauth,
  defaultMcpAuthentication,
  featuredMcpClients,
  isMcpClientAvailable,
  mcpClientSetup
} from "./components/mcp-setup-card.js";
import { oauthReturnPath } from "./oauth-return.js";

const endpoint = "https://mcp.bugspray.io/mcp";

assert.equal(defaultMcpAuthentication(true), "oauth");
assert.equal(defaultMcpAuthentication(false), "service_token");
assert.deepEqual(featuredMcpClients, ["Codex", "Claude Desktop", "Claude Code", "Cursor", "VS Code", "Antigravity"]);
assert.deepEqual(additionalMcpClients, ["OpenCode", "Windsurf (Cascade)", "Gemini CLI", "Other MCP client"]);
assert.equal(clientRequiresOauth("Claude Desktop"), true);
assert.equal(clientRequiresOauth("Antigravity"), true);
assert.equal(clientRequiresOauth("VS Code"), false);
assert.equal(isMcpClientAvailable("Antigravity", false), false);
assert.equal(isMcpClientAvailable("Claude Desktop", false), false);
assert.equal(isMcpClientAvailable("Antigravity", true), true);
assert.equal(isMcpClientAvailable("Windsurf (Cascade)", false), true);
assert.equal(authenticationAfterClientSelection("Antigravity", "service_token"), "oauth");
assert.equal(authenticationAfterClientSelection("Claude Desktop", "service_token"), "oauth");
assert.equal(authenticationAfterClientSelection("Windsurf (Cascade)", "service_token"), "service_token");

const codexOauth = mcpClientSetup("Codex", endpoint, "oauth");
assert.match(codexOauth.content, /codex mcp add bugspray --url https:\/\/mcp\.bugspray\.io\/mcp/);
assert.match(codexOauth.content, /--oauth-resource https:\/\/mcp\.bugspray\.io\/mcp/);
assert.match(codexOauth.content, /codex mcp login bugspray --scopes mcp/);
assert.doesNotMatch(codexOauth.content, /TOKEN|bearer/i);
assert.equal(codexOauth.action?.label, "Set up for me in Codex");
const codexSetupUrl = new URL(codexOauth.action?.url || "");
assert.equal(codexSetupUrl.protocol, "codex:");
assert.equal(codexSetupUrl.hostname, "new");
const codexSetupPrompt = codexSetupUrl.searchParams.get("prompt") || "";
assert.match(codexSetupPrompt, /Set up Bugspray .*OAuth-authenticated MCP server/i);
assert.match(codexSetupPrompt, /codex mcp get bugspray --json/);
assert.match(codexSetupPrompt, /codex mcp add bugspray --url https:\/\/mcp\.bugspray\.io\/mcp --oauth-resource https:\/\/mcp\.bugspray\.io\/mcp/);
assert.match(codexSetupPrompt, /codex mcp login bugspray --scopes mcp/);
assert.match(codexSetupPrompt, /do not overwrite or remove it/i);
assert.match(codexSetupPrompt, /do not ask me to copy or paste/i);

const codexAutomation = mcpClientSetup("Codex", endpoint, "service_token");
assert.match(codexAutomation.content, /--bearer-token-env-var BUGSPRAY_MCP_TOKEN/);
assert.doesNotMatch(codexAutomation.content, /QA_SUITE_TOKEN/);
assert.equal(codexAutomation.action, undefined);

const claudeOauth = mcpClientSetup("Claude Code", endpoint, "oauth");
assert.doesNotMatch(claudeOauth.content, /Authorization|TOKEN/);
assert.match(claudeOauth.content, /--transport http --scope user bugspray/);
assert.equal(claudeOauth.action?.label, "Set up for me in Claude Code");
const claudeSetupUrl = new URL(claudeOauth.action?.url || "");
assert.equal(claudeSetupUrl.protocol, "claude:");
assert.equal(claudeSetupUrl.hostname, "code");
assert.equal(claudeSetupUrl.pathname, "/new");
const claudeSetupPrompt = claudeSetupUrl.searchParams.get("q") || "";
assert.match(claudeSetupPrompt, /Set up Bugspray .*OAuth-authenticated MCP server/i);
assert.match(claudeSetupPrompt, /claude mcp get bugspray/);
assert.match(claudeSetupPrompt, /claude mcp add --transport http --scope user bugspray https:\/\/mcp\.bugspray\.io\/mcp/);
assert.match(claudeSetupPrompt, /claude mcp list/);
assert.match(claudeSetupPrompt, /open `\/mcp` inside Claude Code/);
assert.match(claudeSetupPrompt, /Do not claim authentication is complete until I confirm it/);
assert.doesNotMatch(claudeSetupPrompt, /claude mcp login/);
assert.match(claudeSetupPrompt, /do not overwrite or remove it/i);
assert.match(claudeSetupPrompt, /do not ask me to copy or paste/i);
assert.doesNotMatch(claudeSetupPrompt, /BUGSPRAY_MCP_TOKEN|QA_SUITE_TOKEN|bearer/i);
assert.ok(claudeSetupPrompt.length <= 14_000, "Claude Desktop deep-link prompts must stay within the platform limit");
assert.match(claudeOauth.help, /Press Enter/);
assert.match(claudeOauth.help, /use \/mcp to authorize/);
assert.match(claudeOauth.help, /Claude Code access/);
assert.match(claudeOauth.help, /Claude Desktop.*alone/i);

const claudeAutomation = mcpClientSetup("Claude Code", endpoint, "service_token");
assert.match(claudeAutomation.content, /BUGSPRAY_MCP_TOKEN/);
assert.equal(claudeAutomation.action, undefined);

const claudeDesktop = mcpClientSetup("Claude Desktop", endpoint, "oauth");
assert.equal(claudeDesktop.content, endpoint);
assert.equal(claudeDesktop.action?.label, "Open Claude connectors");
assert.equal(claudeDesktop.action?.url, "https://claude.ai/customize/connectors");
assert.match(claudeDesktop.help, /Customize → Connectors/);
assert.match(claudeDesktop.help, /Add custom connector/);
assert.match(claudeDesktop.help, /OAuth/);
assert.doesNotMatch(claudeDesktop.content + claudeDesktop.help, /service|QA_SUITE_TOKEN|bearer/i);

const cursorOauth = mcpClientSetup("Cursor", endpoint, "oauth");
assert.doesNotMatch(cursorOauth.content, /Authorization|TOKEN/);
assert.equal(cursorOauth.action?.label, "Install in Cursor");
assert.match(cursorOauth.action?.url || "", /^https:\/\/cursor\.com\/en\/install-mcp\?name=bugspray&config=/);
assert.match(mcpClientSetup("Cursor", endpoint, "service_token").content, /BUGSPRAY_MCP_TOKEN/);

const vsCodeOauth = mcpClientSetup("VS Code", endpoint, "oauth");
assert.doesNotMatch(vsCodeOauth.content, /Authorization|TOKEN/);
assert.equal(vsCodeOauth.action?.label, "Install in VS Code");
const vsCodeInstallUrl = new URL(vsCodeOauth.action?.url || "");
assert.equal(vsCodeInstallUrl.protocol, "vscode:");
assert.equal(vsCodeInstallUrl.pathname, "mcp/install");
const vsCodeInstallConfig = JSON.parse(decodeURIComponent(vsCodeInstallUrl.search.slice(1)));
assert.deepEqual(vsCodeInstallConfig, { name: "bugspray", type: "http", url: endpoint });
const vsCodeAutomation = mcpClientSetup("VS Code", endpoint, "service_token");
assert.match(vsCodeAutomation.content, /BUGSPRAY_MCP_TOKEN/);
assert.doesNotMatch(vsCodeAutomation.content, /QA_SUITE_TOKEN/);

const antigravityOauth = mcpClientSetup("Antigravity", endpoint, "oauth");
assert.match(antigravityOauth.content, /"serverUrl": "https:\/\/mcp\.bugspray\.io\/mcp"/);
assert.doesNotMatch(antigravityOauth.content, /Authorization|TOKEN/);
assert.match(antigravityOauth.help, /Authenticate/);
const antigravityAutomation = mcpClientSetup("Antigravity", endpoint, "service_token");
assert.equal(antigravityAutomation.kind, "OAuth required");
assert.doesNotMatch(antigravityAutomation.content + antigravityAutomation.help, /QA_SUITE_TOKEN|bearer/i);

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

const windsurfOauth = mcpClientSetup("Windsurf (Cascade)", endpoint, "oauth");
assert.match(windsurfOauth.content, /"serverUrl": "https:\/\/mcp\.bugspray\.io\/mcp"/);
assert.doesNotMatch(windsurfOauth.content, /Authorization|TOKEN/);
assert.match(windsurfOauth.help, /Cascade/);
assert.match(windsurfOauth.help, /Windsurf Settings/);
assert.doesNotMatch(windsurfOauth.help, /Devin Desktop/);
const windsurfAutomation = mcpClientSetup("Windsurf (Cascade)", endpoint, "service_token");
assert.match(windsurfAutomation.content, /\$\{env:BUGSPRAY_MCP_TOKEN\}/);

const otherOauth = mcpClientSetup("Other MCP client", endpoint, "oauth");
assert.match(otherOauth.content, /Transport: Streamable HTTP/);
assert.match(otherOauth.content, /Authentication: OAuth/);
assert.doesNotMatch(otherOauth.content, /TOKEN|bearer/i);
const otherAutomation = mcpClientSetup("Other MCP client", endpoint, "service_token");
assert.match(otherAutomation.content, /Credential environment variable: BUGSPRAY_MCP_TOKEN/);
assert.match(otherAutomation.content, /Runtime header value: Bearer plus the value read from BUGSPRAY_MCP_TOKEN/);
assert.match(otherAutomation.content, /never paste the token into saved config/i);
assert.doesNotMatch(otherAutomation.content, /<BUGSPRAY_MCP_TOKEN value>/);
assert.doesNotMatch(otherAutomation.content, /QA_SUITE_TOKEN/);

assert.equal(
  oauthReturnPath("?oauth_return=%2Foauth%2Fauthorize%3Fclient_id%3Dclient_1%26state%3Dcodex"),
  "/oauth/authorize?client_id=client_1&state=codex"
);
assert.equal(
  oauthReturnPath("?oauth_return=%2Foauth%2Fgateway%2Fauthorize%3Fstate%3Dbroker-state"),
  "/oauth/gateway/authorize?state=broker-state"
);
assert.equal(oauthReturnPath("?oauth_return=https%3A%2F%2Fattacker.example%2Foauth%2Fauthorize"), null);
assert.equal(oauthReturnPath("?oauth_return=https%3A%2F%2Fattacker.example%2Foauth%2Fgateway%2Fauthorize"), null);
assert.equal(oauthReturnPath("?oauth_return=%2Fsettings"), null);

console.log("MCP setup self-check passed");
