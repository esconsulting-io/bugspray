import { z } from "zod";
import { slackFixSettingsSchema, type SlackFixSettings, type CursorModel } from "../../shared/slack-fix.js";
import type { CatalogStore } from "./catalog-store.js";
import { decryptJson, encryptJson } from "./cloudflare-storage.js";
import { DEFAULT_CURSOR_MODEL, listCursorModels, type FixAgentConfig } from "./fix-agent.js";
import { HttpError } from "./validation.js";

const tokenSchema = z.string().trim().min(1).max(4000).regex(/^[\x21-\x7e]+$/);
const modelInputSchema = z.object({ cursorApiKey: tokenSchema.optional() }).strict();
const updateSchema = slackFixSettingsSchema.extend({
  cursorApiKey: tokenSchema.optional(),
  claudeToken: tokenSchema.optional()
}).strict();
type Credentials = { cursor?: string; claude?: string };

/** Settings and write-only credentials belong to the tenant store, with version checks covering both. */
export function createSlackFixSettings(store: CatalogStore, provider: FixAgentConfig | null, dataKey: string) {
  async function read() {
    const [row] = await store.all("SELECT * FROM slack_fix_settings WHERE id=1", []);
    const settings: SlackFixSettings = row ? { ...JSON.parse(String(row.configuration)), version: Number(row.version) } : {
      action: "cursor", repository: provider?.repository || "", branch: provider?.branch || "main",
      model: DEFAULT_CURSOR_MODEL, claudeRoutineUrl: "", instructions: "", version: 0
    };
    const credentials = row ? await decryptJson<Credentials>(dataKey, String(row.credentials)) : {};
    return { settings, credentials };
  }

  function cursorConfig(settings: SlackFixSettings, credentials: Credentials): FixAgentConfig {
    const apiKey = credentials.cursor || provider?.apiKey;
    if (!apiKey) throw new HttpError(409, "A workspace admin must connect Cursor before starting a cloud fix.");
    return { apiKey, repository: settings.repository, branch: settings.branch, apiUrl: provider?.apiUrl || "https://api.cursor.com" };
  }

  async function get() {
    const { settings, credentials } = await read();
    return { settings, cursorConnected: Boolean(credentials.cursor || provider?.apiKey), claudeConnected: Boolean(credentials.claude) };
  }

  async function models(input: unknown = {}): Promise<CursorModel[]> {
    const parsed = modelInputSchema.safeParse(input);
    if (!parsed.success) throw new HttpError(400, "Invalid Cursor connection.");
    const { settings, credentials } = await read();
    return listCursorModels(cursorConfig(settings, { ...credentials, ...(parsed.data.cursorApiKey ? { cursor: parsed.data.cursorApiKey } : {}) }));
  }

  async function save(body: unknown) {
    const parsed = updateSchema.safeParse(body);
    if (!parsed.success) throw new HttpError(400, "Invalid Slack Fix settings.");
    const { cursorApiKey, claudeToken, ...next } = parsed.data;
    const current = await read();
    if (current.settings.version !== next.version) throw new HttpError(409, "Slack Fix settings changed. Reload before saving again.");
    const credentials = { ...current.credentials, ...(cursorApiKey ? { cursor: cursorApiKey } : {}), ...(claudeToken ? { claude: claudeToken } : {}) };
    if (next.repository) {
      let url: URL;
      try { url = new URL(next.repository); } catch { throw new HttpError(400, "Repository must be an HTTPS URL."); }
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname === "/") {
        throw new HttpError(400, "Repository must be an HTTPS URL without credentials, query or fragment.");
      }
    }
    if (next.claudeRoutineUrl) validateClaudeRoutineUrl(next.claudeRoutineUrl);
    if (next.action === "cursor") {
      cursorConfig(next, credentials);
      if (!next.repository) throw new HttpError(400, "Choose a repository for Cursor fixes.");
    }
    if (next.action === "claude" && (!next.claudeRoutineUrl || !credentials.claude)) {
      throw new HttpError(400, "Enter the Claude routine fire URL and token.");
    }
    if (cursorApiKey || JSON.stringify(current.settings.model) !== JSON.stringify(next.model)) {
      const model = (await listCursorModels(cursorConfig(next, credentials))).find(model => model.id === next.model.id);
      const seen = new Set<string>();
      if (!model || next.model.params.some(param => {
        const duplicate = seen.has(param.id); seen.add(param.id);
        return duplicate || !model.parameters?.some(definition => definition.id === param.id && definition.values.some(value => value.value === param.value));
      })) throw new HttpError(400, "Choose a supported Cursor model and parameter values.");
    }
    const changed = await store.all(`INSERT INTO slack_fix_settings (id, configuration, credentials, version) VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET configuration=excluded.configuration, credentials=excluded.credentials, version=excluded.version
      WHERE slack_fix_settings.version=? RETURNING version`,
      [JSON.stringify(next), await encryptJson(dataKey, credentials), next.version + 1, next.version]);
    if (!changed.length) throw new HttpError(409, "Slack Fix settings changed. Reload before saving again.");
    return get();
  }

  return { get, models, save, read, cursorConfig,
    sealCursorKey: (apiKey: string) => encryptJson(dataKey, apiKey),
    openCursorKey: (value: string) => decryptJson<string>(dataKey, value) };
}

/** The routine token may only be sent to Anthropic's documented fire endpoint. */
export function validateClaudeRoutineUrl(value: string) {
  const parsed = z.url().safeParse(value);
  if (!parsed.success) throw new HttpError(400, "Enter the Claude routine fire URL from Claude Code settings.");
  const url = new URL(parsed.data);
  if (url.origin !== "https://api.anthropic.com" || url.username || url.password || url.search || url.hash ||
    !/^\/v1\/claude_code\/routines\/trig_[A-Za-z0-9_-]+\/fire$/.test(url.pathname)) {
    throw new HttpError(400, "Use the api.anthropic.com Claude routine fire URL without query parameters.");
  }
  return url.href;
}
