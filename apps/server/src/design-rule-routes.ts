import { z } from "zod";
import type express from "express";
import type { UiReviewProjectList } from "../../shared/design-rule-sets.js";
import { resolveUiChangeDetection, type UiChangeDetectionResponse } from "../../shared/ui-change-detection.js";
import { uiRuleTraceIdSchema } from "../../shared/ui-review.js";
import { CatalogError } from "./catalog-common.js";
import { catalogErrorBody } from "./catalog-routes.js";
import type { CatalogStore } from "./catalog-store.js";
import { createDesignRules } from "./design-rules.js";
import { createDesignRuleRepository, describeEnvironmentProjects } from "./design-rule-repository.js";
import type { DesignRuleContext, RuleRepositoryAccess } from "./design-rule-types.js";
import { createUiRuleTraces, type UiRuleTraces } from "./ui-rule-traces.js";

/** Host wiring: the env-var fallback text and, when GitHub is connected, repository access for import and export. */
export type DesignRuleRouteOptions = {
  baseUrl: string;
  environment?: () => string | undefined;
  access?: () => Promise<RuleRepositoryAccess | null> | RuleRepositoryAccess | null;
};
type Service = { context: DesignRuleContext; rules: ReturnType<typeof createDesignRules>; traces: UiRuleTraces; repository: () => Promise<ReturnType<typeof createDesignRuleRepository>>; environment?: string };
type Handler = (service: Service, params: string[], query: Record<string, unknown>, body: unknown) => Promise<unknown>;
type Route = { pattern: RegExp; methods: Partial<Record<"GET" | "POST" | "PATCH" | "DELETE", Handler>>; created?: "POST" };

export const designRuleRoutePattern = /^\/api\/(?:ui-review\/(?:projects(?:\/[^/]+(?:\/(?:rules|change-detection))?)?|traces(?:\/[^/]+(?:\/rules\/[^/]+)?)?)|design-rule-sets(?:\/[^/]+(?:\/(?:export|export-status|rules(?:\/[^/]+)?|revisions(?:\/[^/]+(?:\/restore)?)?))?)?)$/;

/** One service per request: the domain, rule traces, plus GitHub import/export for the same caller context. */
export function createDesignRuleService(store: CatalogStore, context: DesignRuleContext, options: Omit<DesignRuleRouteOptions, "baseUrl">): Service {
  const rules = createDesignRules(store, context);
  const environment = options.environment?.();
  return { context, rules, traces: createUiRuleTraces(store, { principal: context.principal }), environment, repository: async () => createDesignRuleRepository(rules, context, (await options.access?.()) ?? null, environment) };
}

const noQuery = (query: Record<string, unknown>) => {
  if (Object.keys(query).length) throw new CatalogError(400, "validation", "This design rule operation accepts no query fields.");
};
const ruleQuery = z.strictObject({ revisionId: z.string().min(1).max(64).optional() });
const traceRuleQuery = z.strictObject({ ruleSet: z.string().min(1).max(512).optional() });
const traceId = (id: string) => {
  if (!uiRuleTraceIdSchema.safeParse(id).success) throw new CatalogError(400, "validation", "Rule trace IDs are trc_ followed by 8 to 64 letters, digits, _ or -.");
  return id;
};
const read = (operation: (service: Service, params: string[], query: Record<string, unknown>) => Promise<unknown>): Handler =>
  (service, params, query) => operation(service, params, query);
const fixed = (operation: (service: Service, params: string[]) => Promise<unknown>): Handler =>
  (service, params, query) => { noQuery(query); return operation(service, params); };
const write = (operation: (service: Service, params: string[], body: unknown) => Promise<unknown>): Handler =>
  (service, params, query, body) => { noQuery(query); return operation(service, params, body); };

async function listProjects({ rules, environment, context }: Service): Promise<UiReviewProjectList> {
  const count = await rules.countProjects();
  const env = describeEnvironmentProjects(environment);
  return {
    source: count > 0 ? "database" : env.valid ? "environment" : "none",
    projects: count > 0 ? await rules.listProjects() : [],
    environment: { configured: env.configured, valid: env.valid, projects: env.projects },
    capabilities: { canAdminister: context.administer }
  };
}

const unconfiguredNotice = "This project has no change detection settings, so describe-ui-change falls back to the built-in Acorn preset and warns. An admin can configure them in Settings → UI review.";

/** What describe-ui-change needs from a project: its detection settings and the lint packages its rules name. */
async function changeDetection({ rules, environment }: Service, key: string): Promise<UiChangeDetectionResponse> {
  if (await rules.countProjects() === 0) {
    if (!describeEnvironmentProjects(environment).projects.some(project => project.key === key)) throw new CatalogError(404, "not_found", "UI review project not found.");
    return { project: key, configured: false, detection: null, lintPackages: [], notices: [
      "This project comes from the BUGSPRAY_UI_REVIEW_PROJECTS environment fallback, which has no change detection settings; describe-ui-change falls back to the built-in Acorn preset and warns. Create the project in Settings → UI review to configure them."] };
  }
  const { project, ruleSets } = await rules.loadProjectRuleSets(key);
  // The first set wins a duplicated rule ID, as in selection, so hidden rules name no package.
  const seen = new Set<string>(), packages = new Set<string>();
  for (const set of ruleSets) for (const { rule } of set.rules) {
    if (seen.has(rule.id)) continue;
    seen.add(rule.id);
    if (rule.enforcement === "lint" && rule.lint.introducedIn) packages.add(rule.lint.introducedIn.package);
  }
  return { project: project.key, configured: Boolean(project.changeDetection),
    detection: project.changeDetection ? resolveUiChangeDetection(project.changeDetection) : null,
    lintPackages: [...packages].sort(), notices: project.changeDetection ? [] : [unconfiguredNotice] };
}

// The action segments `import-environment` and `import` are also valid keys and names, so only POST reaches the action.
const routes: Route[] = [
  { pattern: /^ui-review\/projects$/, created: "POST", methods: {
    GET: fixed(listProjects), POST: write((s, _p, body) => s.rules.createProject(body)) } },
  { pattern: /^ui-review\/projects\/([^/]+)$/, methods: {
    GET: fixed((s, [key]) => s.rules.getProject(key)),
    PATCH: write((s, [key], body) => s.rules.updateProject(key, body)),
    DELETE: write((s, [key], body) => s.rules.deleteProject(key, body)) } },
  { pattern: /^ui-review\/projects\/([^/]+)\/rules$/, methods: { GET: fixed((s, [key]) => s.rules.listProjectRules(key)) } },
  { pattern: /^design-rule-sets$/, created: "POST", methods: {
    GET: fixed(s => s.rules.listRuleSets()), POST: write((s, _p, body) => s.rules.createRuleSet(body)) } },
  { pattern: /^design-rule-sets\/([^/]+)$/, methods: {
    GET: fixed((s, [set]) => s.rules.getRuleSet(set)),
    PATCH: write((s, [set], body) => s.rules.updateRuleSet(set, body)) } },
  { pattern: /^design-rule-sets\/([^/]+)\/export$/, methods: { POST: write(async (s, [set], body) => (await s.repository()).exportRuleSet(set, body)) } },
  { pattern: /^design-rule-sets\/([^/]+)\/export-status$/, methods: { GET: fixed(async (s, [set]) => (await s.repository()).exportStatus(set)) } },
  { pattern: /^design-rule-sets\/([^/]+)\/rules$/, created: "POST", methods: {
    GET: read((s, [set], query) => s.rules.listRules(set, query)), POST: write((s, [set], body) => s.rules.createRule(set, body)) } },
  { pattern: /^design-rule-sets\/([^/]+)\/rules\/([^/]+)$/, methods: {
    GET: read((s, [set, ruleId], query) => {
      const parsed = ruleQuery.safeParse(query);
      if (!parsed.success) throw new CatalogError(400, "validation", "Supply only an optional revisionId for rule detail.");
      return s.rules.getRule(set, ruleId, parsed.data.revisionId);
    }),
    PATCH: write((s, [set, ruleId], body) => s.rules.updateRule(set, ruleId, body)),
    DELETE: write((s, [set, ruleId], body) => s.rules.deleteRule(set, ruleId, body)) } },
  { pattern: /^design-rule-sets\/([^/]+)\/revisions$/, methods: { GET: read((s, [set], query) => s.rules.listRevisions(set, query)) } },
  { pattern: /^design-rule-sets\/([^/]+)\/revisions\/([^/]+)$/, methods: { GET: fixed((s, [set, revision]) => s.rules.getRevision(set, revision)) } },
  { pattern: /^design-rule-sets\/([^/]+)\/revisions\/([^/]+)\/restore$/, methods: { POST: write((s, [set, revision], body) => s.rules.restoreRevision(set, revision, body)) } },
  { pattern: /^ui-review\/traces$/, methods: { GET: read((s, _p, query) => s.traces.list(query)) } },
  { pattern: /^ui-review\/traces\/([^/]+)$/, methods: { GET: fixed((s, [id]) => s.traces.get(traceId(id))) } },
  { pattern: /^ui-review\/traces\/([^/]+)\/rules\/([^/]+)$/, methods: {
    GET: read((s, [id, ruleId], query) => {
      const parsed = traceRuleQuery.safeParse(query);
      if (!parsed.success) throw new CatalogError(400, "validation", "Supply only an optional ruleSet (the rule's set key) for a trace rule.");
      return s.traces.explain(traceId(id), ruleId, parsed.data.ruleSet);
    }) } },
  // Appended: actions below address routes by index.
  { pattern: /^ui-review\/projects\/([^/]+)\/change-detection$/, methods: { GET: fixed((s, [key]) => changeDetection(s, key)) } }
];
const actions: Record<string, { route: RegExp; run: Handler }> = {
  "import-environment": { route: routes[1].pattern, run: write(async (s, _p, body) => {
    const result = await (await s.repository()).importEnvironment(body);
    return { ...result, created: true };
  }) },
  import: { route: routes[4].pattern, run: write(async (s, _p, body) => {
    const { created, body: result } = await (await s.repository()).importRuleSet(body);
    return { ...result, created };
  }) }
};

/** Routes one design rule request. `created` tells an HTTP host to answer 201. 405s carry the Allow list. */
export async function routeDesignRules(service: Service, method: string, path: string, query: unknown, body: unknown) {
  const relative = path.replace(/^\/api\//, "").replace(/\/+$/, "");
  const verb = (method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase()) as keyof Route["methods"];
  for (const route of routes) {
    const match = relative.match(route.pattern);
    if (!match) continue;
    let params: string[];
    try { params = match.slice(1).map(decodeURIComponent); }
    catch { throw new CatalogError(400, "validation", "Invalid design rule record ID."); }
    const action = Object.hasOwn(actions, params[0]) ? actions[params[0]] : undefined;
    const actionHere = action?.route === route.pattern;
    if (verb === "POST" && action && actionHere) {
      const result = await action.run(service, params, (query ?? {}) as Record<string, unknown>, body) as Record<string, unknown> & { created: boolean };
      const { created, ...rest } = result;
      return { result: rest, created: created && !rest.replayed };
    }
    const handler = route.methods[verb];
    if (!handler) {
      const allowed = Object.keys(route.methods).flatMap(name => name === "GET" ? ["GET", "HEAD"] : [name]);
      if (actionHere) allowed.push("POST");
      throw Object.assign(new CatalogError(405, "method_not_allowed", "This design rule operation is not supported."), { allow: allowed.join(", ") });
    }
    const result = await handler(service, params, (query ?? {}) as Record<string, unknown>, body) as Record<string, unknown>;
    return { result, created: route.created === verb && !result.replayed };
  }
  throw new CatalogError(404, "not_found", "Design rule route not found.");
}

/** The in-process form used by hosted MCP: the response body only. */
export async function dispatchDesignRules(service: Service, method: string, path: string, query: unknown, body: unknown) {
  return (await routeDesignRules(service, method, path, query, body)).result;
}

/** Who is asking, as the catalog resolves it, plus administration: admin/owner members, mcp-scoped service tokens, local installs. */
export function designRuleRequestContext(res: express.Response, fallbackBaseUrl: string): DesignRuleContext {
  const { bugsprayIdentity: identity, bugsprayServiceToken: token, bugsprayActor: actor } = res.locals as {
    bugsprayIdentity?: { id: string; role?: string; name?: string | null; email?: string }; bugsprayServiceToken?: { id?: string; name?: string; scopes?: string[] }; bugsprayActor?: string };
  const mcpToken = Boolean(token?.scopes?.includes("mcp"));
  if (identity) return { principal: `user:${identity.id}`, author: identity.name || identity.email || "Workspace member", canWrite: identity.role !== "read_only", administer: !identity.role || ["admin", "owner"].includes(identity.role), baseUrl: fallbackBaseUrl };
  if (token) return { principal: `service:${token.id || "bootstrap"}`, author: token.name || "Service token", canWrite: mcpToken, administer: mcpToken, baseUrl: fallbackBaseUrl };
  const bootstrap = actor === "bootstrap-service-token";
  return { principal: bootstrap ? "service:bootstrap-service-token" : "installation:local", author: bootstrap ? "Default service token" : "Local install", canWrite: true, administer: true, baseUrl: fallbackBaseUrl };
}

export function registerDesignRuleRoutes(app: express.Express, store: CatalogStore, options: DesignRuleRouteOptions) {
  app.all(designRuleRoutePattern, async (req, res, next) => {
    const context = designRuleRequestContext(res, options.baseUrl || `${req.protocol}://${req.get("host")}`);
    try {
      const { result, created } = await routeDesignRules(createDesignRuleService(store, context, options), req.method, req.path, req.query, req.body);
      return res.status(created ? 201 : 200).json(result);
    } catch (error) {
      if (!(error instanceof CatalogError)) return next(error);
      const allow = (error as CatalogError & { allow?: string }).allow;
      if (allow) res.setHeader("Allow", allow);
      return res.status(error.status).json(catalogErrorBody(error));
    }
  });
}
