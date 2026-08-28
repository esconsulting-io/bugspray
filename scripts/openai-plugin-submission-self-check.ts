import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { expectedHostedMcpToolNames } from "../apps/server/src/mcp-tools.fixture.js";

const root = path.resolve(import.meta.dirname, "..");
const pluginRoot = path.join(root, "plugins/bugspray");
const manifest = JSON.parse(await readFile(
  path.join(pluginRoot, ".codex-plugin/plugin.json"),
  "utf8"
)) as Record<string, unknown>;
const mcpManifest = JSON.parse(await readFile(path.join(pluginRoot, ".mcp.json"), "utf8")) as {
  mcpServers?: { bugspray?: { url?: unknown } };
};
const submission = JSON.parse(await readFile(
  path.join(pluginRoot, "openai-submission.json"),
  "utf8"
)) as {
  mcp: {
    urlType: unknown;
    serverUrl: unknown;
    authentication: unknown;
    clientRegistration: unknown;
    scopes: unknown;
    customUi: unknown;
  };
  releaseNotes: unknown;
  positiveTestCases: Array<Record<string, unknown>>;
  negativeTestCases: Array<Record<string, unknown>>;
  toolAnnotations: Record<string, Record<string, unknown>>;
};
const interfaceMetadata = manifest.interface as Record<string, unknown>;

assert.match(String(manifest.name), /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
assert.match(String(manifest.version), /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/);
assertSingleLine(interfaceMetadata.displayName, 30, "displayName");
assertSingleLine(interfaceMetadata.shortDescription, 30, "shortDescription");
assertSingleLine(interfaceMetadata.developerName, 80, "developerName");
assertBoundedString(interfaceMetadata.longDescription, 4_000, "longDescription");
assert.equal(interfaceMetadata.category, "Developer Tools");

const capabilities = requiredStringArray(interfaceMetadata.capabilities, "capabilities");
assert.ok(capabilities.length <= 20);
for (const capability of capabilities) assertSingleLine(capability, 120, "capability");

const starterPrompts = requiredStringArray(interfaceMetadata.defaultPrompt, "defaultPrompt");
assert.ok(starterPrompts.length > 0 && starterPrompts.length <= 3);
assert.equal(new Set(starterPrompts.map(normalizedText)).size, starterPrompts.length);
for (const prompt of starterPrompts) {
  assertSingleLine(prompt, 128, "starter prompt");
  assert.doesNotMatch(prompt, /@/);
}

for (const [field, expected] of Object.entries({
  websiteURL: "https://mcp.bugspray.io/",
  supportURL: "https://mcp.bugspray.io/support",
  privacyPolicyURL: "https://mcp.bugspray.io/privacy",
  termsOfServiceURL: "https://mcp.bugspray.io/terms"
})) {
  assert.equal(interfaceMetadata[field], expected);
  assertHttpsUrl(interfaceMetadata[field], field);
}
assertHttpsUrl(manifest.homepage, "homepage");
assertHttpsUrl((manifest.author as Record<string, unknown>).url, "author.url");
assert.match(String(interfaceMetadata.brandColor), /^#[0-9A-Fa-f]{6}$/);
assert.ok(contrastRatio(String(interfaceMetadata.brandColor), "#FFFFFF") >= 2,
  "brandColor must have at least 2:1 contrast against white");

for (const field of ["composerIcon", "logo"]) {
  const assetPath = String(interfaceMetadata[field]);
  assert.match(assetPath, /^\.\/assets\/[^/]+\.svg$/i,
    field + " must use an SVG so this check can verify its dimensions");
  assert.doesNotMatch(assetPath, /\.\./);
  const file = path.join(pluginRoot, assetPath);
  const fileStat = await stat(file);
  assert.ok(fileStat.isFile());
  assert.ok(fileStat.size <= 5 * 1024 * 1024);
  const svg = await readFile(file, "utf8");
  const viewBox = svg.match(/viewBox="([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)"/);
  assert.ok(viewBox, field + " SVG needs a numeric viewBox");
  assert.equal(Number(viewBox[3]), Number(viewBox[4]), field + " must be square");
  assert.ok(Number(viewBox[3]) >= 48 && Number(viewBox[3]) <= 4_096);
}

assert.equal(mcpManifest.mcpServers?.bugspray?.url, "https://mcp.bugspray.io/mcp");
assert.deepEqual(submission.mcp, {
  urlType: "universal",
  serverUrl: "https://mcp.bugspray.io/mcp",
  authentication: "oauth",
  clientRegistration: "dynamic",
  scopes: ["mcp"],
  customUi: false
});
assertBoundedString(submission.releaseNotes, 4_000, "releaseNotes");
assert.equal(submission.positiveTestCases.length, 5);
assert.equal(submission.negativeTestCases.length, 3);
for (const testCase of submission.positiveTestCases) {
  for (const field of ["name", "prompt", "expectedBehavior", "expectedResult", "fixture"]) {
    assertBoundedString(testCase[field], 4_000, "positive test " + field);
  }
}
for (const testCase of submission.negativeTestCases) {
  for (const field of ["name", "prompt", "expectedBehavior", "whyNot"]) {
    assertBoundedString(testCase[field], 4_000, "negative test " + field);
  }
}

assert.deepEqual(Object.keys(submission.toolAnnotations).sort(), expectedHostedMcpToolNames);
for (const [toolName, annotations] of Object.entries(submission.toolAnnotations)) {
  for (const field of ["readOnlyHint", "openWorldHint", "destructiveHint"]) {
    assert.equal(typeof annotations[field], "boolean", toolName + "." + field + " must be explicit");
  }
  assertBoundedString(annotations.justification, 1_000, toolName + ".justification");
}
assert.equal(interfaceMetadata.screenshots, undefined,
  "MCP-only Bugspray has no custom UI, so the public submission must not declare screenshots");

console.log("OpenAI plugin submission self-check passed");

function assertHttpsUrl(value: unknown, field: string) {
  assertBoundedString(value, 1_024, field);
  const url = new URL(String(value));
  assert.equal(url.protocol, "https:");
  assert.equal(url.username, "");
  assert.equal(url.password, "");
}

function assertSingleLine(value: unknown, maxLength: number, field: string) {
  assertBoundedString(value, maxLength, field);
  assert.doesNotMatch(String(value), /[\r\n]/);
}

function assertBoundedString(value: unknown, maxLength: number, field: string) {
  assert.equal(typeof value, "string", field + " must be a string");
  assert.equal(String(value).trim(), value, field + " must not have outer whitespace");
  assert.ok(String(value).length > 0 && String(value).length <= maxLength,
    field + " must contain 1-" + maxLength + " characters");
}

function requiredStringArray(value: unknown, field: string) {
  assert.ok(Array.isArray(value), field + " must be an array");
  assert.ok(value.every((entry) => typeof entry === "string"), field + " must contain strings");
  return value as string[];
}

function normalizedText(value: string) {
  return value.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

function contrastRatio(foreground: string, background: string) {
  const luminance = (hex: string) => {
    const channels = hex.slice(1).match(/.{2}/g)?.map((value) => Number.parseInt(value, 16) / 255) || [];
    const linear = channels.map((value) => value <= 0.04045
      ? value / 12.92
      : ((value + 0.055) / 1.055) ** 2.4);
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
  };
  const values = [luminance(foreground), luminance(background)].sort((left, right) => right - left);
  return (values[0] + 0.05) / (values[1] + 0.05);
}
