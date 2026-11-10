import { cursorFixSettings, type CursorFixRun, type CursorFixSettings } from "../../shared/cursor-fixes.js";
import type { CatalogStore } from "./catalog-store.js";
import { cancelCursorFix, DEFAULT_CURSOR_MODEL, listCursorModels, type FixAgentConfig } from "./fix-agent.js";
import { HttpError } from "./validation.js";

/** Tenant-local settings own new launches; deployment configuration is used only to seed the initial row. */
export function createCursorFixes(store: CatalogStore, provider: FixAgentConfig | null) {
  async function settings(): Promise<CursorFixSettings> {
    await store.all(`INSERT OR IGNORE INTO cursor_fix_settings
      (id, enabled, repository, branch, model_json) VALUES (1, ?, ?, ?, ?)`,
      [provider ? 1 : 0, provider?.repository || "", provider?.branch || "main", JSON.stringify(DEFAULT_CURSOR_MODEL)]);
    const [row] = await store.all("SELECT * FROM cursor_fix_settings WHERE id=1", []);
    return { enabled: Number(row.enabled) === 1, repository: String(row.repository), branch: String(row.branch),
      model: JSON.parse(String(row.model_json)), version: Number(row.version) };
  }

  function requireProvider() {
    if (!provider) throw new HttpError(409, "A workspace operator must configure the Cursor API key before using Cursor fixes.");
    return provider;
  }

  async function save(input: unknown) {
    const parsed = cursorFixSettings.safeParse(input);
    if (!parsed.success) throw new HttpError(400, "Invalid Cursor fix settings.");
    const next = parsed.data;
    if (next.repository) {
      let url: URL;
      try { url = new URL(next.repository); } catch { throw new HttpError(400, "Repository must be an HTTPS repository URL."); }
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname === "/") {
        throw new HttpError(400, "Repository must be an HTTPS repository URL without credentials, query or fragment.");
      }
    }
    if (next.enabled && !next.repository) throw new HttpError(400, "Select a repository before enabling Cursor fixes.");
    if (next.enabled) requireProvider();
    const current = await settings();
    if (current.version !== next.version) throw new HttpError(409, "Cursor settings changed in another session. Reload before saving again.");
    if (JSON.stringify(current.model) !== JSON.stringify(next.model)) {
      const model = (await listCursorModels(requireProvider())).find(model => model.id === next.model.id);
      const seen = new Set<string>();
      if (!model || next.model.params.some(param => {
        const duplicate = seen.has(param.id); seen.add(param.id);
        return duplicate || !model.parameters?.some(definition => definition.id === param.id && definition.values.some(value => value.value === param.value));
      })) throw new HttpError(400, "Choose a supported Cursor model and parameter values.");
    }
    const changed = await store.all(`UPDATE cursor_fix_settings SET enabled=?, repository=?, branch=?, model_json=?, version=version+1
      WHERE id=1 AND version=? RETURNING version`, [next.enabled ? 1 : 0, next.repository, next.branch, JSON.stringify(next.model), next.version]);
    if (!changed.length) throw new HttpError(409, "Cursor settings changed in another session. Reload before saving again.");
    return { ...next, version: Number(changed[0].version) };
  }

  async function runs(): Promise<CursorFixRun[]> {
    const rows = await store.all(`SELECT r.*, f.public_number, f.title FROM finding_fix_runs r
      JOIN findings f ON f.id=r.finding_id ORDER BY r.created_at DESC, r.id DESC LIMIT 30`, []);
    return rows.map(row => ({ id: String(row.id), findingNumber: Number(row.public_number), title: String(row.title),
      status: row.cancelled_at ? "cancelled" : String(row.status), requestedBy: String(row.requested_by), createdAt: String(row.created_at),
      agentUrl: row.agent_url ? String(row.agent_url) : null, prUrl: row.pr_url ? String(row.pr_url) : null,
      configuration: row.configuration_json ? JSON.parse(String(row.configuration_json)) : null,
      canCancel: Boolean(provider && row.status === "running" && row.agent_id && row.run_id && !row.cancelled_at) }));
  }

  async function cancel(id: string) {
    const [run] = await store.all("SELECT * FROM finding_fix_runs WHERE id=?", [id]);
    if (!run) throw new HttpError(404, "Cursor fix run not found.");
    if (run.cancelled_at) return;
    if (run.status !== "running" || !run.agent_id || !run.run_id) throw new HttpError(409, "This run cannot be cancelled. Refresh its status or open Cursor.");
    await cancelCursorFix(requireProvider(), String(run.agent_id), String(run.run_id));
    // Reconciliation may have fetched an older state before cancellation; its conditional write must not undo this receipt.
    await store.batch([{ sql: "UPDATE finding_fix_runs SET status='failed', cancelled_at=? WHERE id=?",
      values: [new Date().toISOString(), id] }]);
  }

  return { settings, save, runs, cancel, models: () => listCursorModels(requireProvider()) };
}
