import type express from "express";
import {
  MERGE_RISK_LIMITS,
  defaultMergeRiskSettings,
  mergeRiskIssues,
  mergeRiskRepositorySchema,
  mergeRiskSettingsSchema,
  mergeRiskSettingsUpdateSchema,
  type MergeRiskRepositorySettings,
  type MergeRiskSettings,
  type MergeRiskSettingsList
} from "../../shared/merge-risk-settings.js";
import { conditionalAuditCommand } from "./audit-events.js";
import { canManageSuiteDiscovery } from "./suite-discovery-routes.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import { HttpError } from "./validation.js";

export const MERGE_RISK_SETTINGS_AUDIT_ACTION = "UPDATE_MERGE_RISK_SETTINGS";

type Row = Record<string, unknown>;

async function settingsRow(store: SuiteRegistryStore, repository: string): Promise<Row | undefined> {
  return (await store.all("SELECT * FROM merge_risk_settings WHERE repository = ?", [repository]))[0];
}

function parseRepository(value: unknown) {
  const parsed = mergeRiskRepositorySchema.safeParse(value);
  if (!parsed.success) throw new HttpError(400, `Invalid repository: ${mergeRiskIssues(parsed.error)}`);
  return parsed.data;
}

/** Saved settings, or null when the row no longer satisfies the current contract. */
function settingsFromRow(row: Row): MergeRiskSettings | null {
  try {
    const parsed = mergeRiskSettingsSchema.safeParse({
      mode: row.mode,
      threshold: Number(row.threshold),
      allowedLinearTeamKeys: JSON.parse(String(row.allowed_linear_team_keys)),
      areaRules: row.area_rules == null ? null : JSON.parse(String(row.area_rules)),
      // Absent before migration 0058 and null for rows saved before it: the schema supplies the defaults.
      aiReview: row.ai_review == null ? undefined : JSON.parse(String(row.ai_review))
    });
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function repositorySettings(repository: string, row: Row | undefined, gated: boolean): MergeRiskRepositorySettings {
  const saved = row ? settingsFromRow(row) : null;
  if (row && !saved) {
    // Fail safe: an unreadable row never enforces. The editor shows defaults at the stored version so a save repairs it.
    console.warn("Merge risk settings row is invalid; using defaults", { kind: "merge_risk_settings_invalid", repository });
  }
  return {
    repository,
    settings: saved ?? defaultMergeRiskSettings(),
    source: saved ? "saved" : "default",
    version: row ? Number(row.version) : 0,
    updatedAt: row ? String(row.updated_at) : null,
    updatedBy: row ? String(row.updated_by) : null,
    gated
  };
}

/**
 * The merge-risk settings for one repository (GitHub full name, any case), or the defaults when
 * none were saved or the saved row is unreadable. Works against the SQLite and D1 stores.
 */
export async function readMergeRiskSettings(store: SuiteRegistryStore, repository: string): Promise<MergeRiskSettings> {
  const name = parseRepository(repository);
  return repositorySettings(name, await settingsRow(store, name), false).settings;
}

export type MergeRiskSettingsContext = {
  store: SuiteRegistryStore;
  /** Full names of the repositories this tenant gates (Settings repository plus manifest repositories). */
  gatedRepositories(): Promise<string[]>;
};

export function createMergeRiskSettings(context: MergeRiskSettingsContext) {
  const { store } = context;
  async function gated() {
    const names = new Set<string>();
    for (const name of await context.gatedRepositories()) {
      const parsed = mergeRiskRepositorySchema.safeParse(name);
      if (parsed.success) names.add(parsed.data);
    }
    return names;
  }
  async function list(canManage: boolean): Promise<MergeRiskSettingsList> {
    const gatedNames = await gated();
    const rows = await store.all("SELECT * FROM merge_risk_settings ORDER BY repository", []);
    const byName = new Map(rows.map(row => [String(row.repository), row]));
    const names = [...gatedNames, ...[...byName.keys()].filter(name => !gatedNames.has(name))];
    return {
      canManage,
      defaults: defaultMergeRiskSettings(),
      repositories: names.map(name => repositorySettings(name, byName.get(name), gatedNames.has(name)))
    };
  }
  async function read(repository: unknown) {
    const name = parseRepository(repository);
    return repositorySettings(name, await settingsRow(store, name), (await gated()).has(name));
  }
  async function save(repository: unknown, raw: unknown, principal: { canManage: boolean; actor: string }) {
    if (!principal.canManage) throw new HttpError(403, "Only a workspace administrator can change merge risk settings.");
    const name = parseRepository(repository);
    const parsed = mergeRiskSettingsUpdateSchema.safeParse(raw);
    if (!parsed.success) throw new HttpError(400, `Invalid merge risk settings: ${mergeRiskIssues(parsed.error)}`);
    const { expectedVersion, ...settings } = parsed.data;
    const previous = await settingsRow(store, name);
    if ((previous ? Number(previous.version) : 0) !== expectedVersion) {
      throw new HttpError(409, "Merge risk settings changed. Reload them before saving again.");
    }
    if (!previous) {
      const [{ count }] = await store.all("SELECT COUNT(*) AS count FROM merge_risk_settings", []);
      if (Number(count) >= MERGE_RISK_LIMITS.repositories) {
        throw new HttpError(409, `Merge risk settings are limited to ${MERGE_RISK_LIMITS.repositories} repositories.`);
      }
    }
    const token = crypto.randomUUID();
    const actor = principal.actor.slice(0, 320) || "unknown";
    // One batch: the version-guarded upsert, then an audit row that exists only if this upsert won.
    await store.batch([
      {
        sql: `INSERT INTO merge_risk_settings
          (repository, mode, threshold, allowed_linear_team_keys, area_rules, ai_review, version, update_token, updated_by, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(repository) DO UPDATE SET mode = excluded.mode, threshold = excluded.threshold,
            allowed_linear_team_keys = excluded.allowed_linear_team_keys, area_rules = excluded.area_rules, ai_review = excluded.ai_review,
            version = excluded.version, update_token = excluded.update_token,
            updated_by = excluded.updated_by, updated_at = excluded.updated_at
          WHERE merge_risk_settings.version = ?`,
        values: [
          name, settings.mode, settings.threshold, JSON.stringify(settings.allowedLinearTeamKeys),
          settings.areaRules === null ? null : JSON.stringify(settings.areaRules), JSON.stringify(settings.aiReview),
          expectedVersion + 1, token, actor, new Date().toISOString(), expectedVersion
        ]
      },
      conditionalAuditCommand(actor, MERGE_RISK_SETTINGS_AUDIT_ACTION, name, 200,
        "EXISTS (SELECT 1 FROM merge_risk_settings WHERE repository = ? AND update_token = ?)", [name, token])
    ]);
    const saved = await settingsRow(store, name);
    if (saved?.update_token !== token) throw new HttpError(409, "Merge risk settings changed. Reload them before saving again.");
    return repositorySettings(name, saved, (await gated()).has(name));
  }
  return { list, read, save };
}

function actorOf(locals: Record<string, unknown>) {
  const actor = locals.bugsprayActor;
  return typeof actor === "string" && actor ? actor : "local";
}

/** Reads need only tenant read access; writes need a workspace administrator (never a service token). */
export function registerMergeRiskSettingsRoutes(app: express.Express, settings: ReturnType<typeof createMergeRiskSettings>) {
  app.get("/api/merge-risk-settings", async (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    try { res.json(await settings.list(canManageSuiteDiscovery(res.locals))); }
    catch (error) { next(error); }
  });
  app.get("/api/merge-risk-settings/:owner/:name", async (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    try { res.json(await settings.read(`${req.params.owner}/${req.params.name}`)); }
    catch (error) { next(error); }
  });
  app.put("/api/merge-risk-settings/:owner/:name", async (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      res.json(await settings.save(`${req.params.owner}/${req.params.name}`, req.body,
        { canManage: canManageSuiteDiscovery(res.locals), actor: actorOf(res.locals) }));
    } catch (error) { next(error); }
  });
}
