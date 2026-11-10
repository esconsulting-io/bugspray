import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { RUNNER_TOKEN_TTL_SECONDS } from "../apps/shared/types.js";
import { runCommandLine } from "./command-line.js";
import { brokerManifestPath, repositoryRoot, tenantManifestPath } from "./operations-paths.js";
import { cleanSensitiveEnvironment } from "./sensitive-environment.js";
import { activeMigrationExceptions, type MigrationException } from "./tenant-policy.js";

// Read-only evidence for leaving a migration exception. It never changes a manifest, secret or row:
// the exit itself is a reviewed infrastructure change followed by a guarded migration-only release.

/** Mirrors the five-minute cleanup cron trigger that scripts/tenant.ts renders for tenant Workers. */
export const SCHEDULED_CLEANUP_INTERVAL_SECONDS = 5 * 60;
/** Mirrors DISCOVERY_HARD_TTL_MS in apps/server/src/worker-app.ts; the self-check pins the source value. */
export const DISCOVERY_HARD_TTL_SECONDS = 2 * 60 * 60;
/**
 * Longest an abandoned callback credential can stay usable after its last refresh: a runner token
 * lives RUNNER_TOKEN_TTL_SECONDS past its latest callback and is reclaimed by the next cleanup;
 * a discovery session is bounded by its hard expiry. Active jobs refresh their token on every
 * callback, so live rows are checked directly instead of trusting this window alone.
 */
export const LEGACY_DRAIN_WINDOW_SECONDS =
  Math.max(RUNNER_TOKEN_TTL_SECONDS, DISCOVERY_HARD_TTL_SECONDS) + SCHEDULED_CLEANUP_INTERVAL_SECONDS;

/** Tenant Worker secrets that only the direct (non-broker) provider paths read. */
export const DIRECT_PROVIDER_SECRETS = [
  "BUGSPRAY_GITHUB_APP_ID",
  "BUGSPRAY_GITHUB_APP_SLUG",
  "BUGSPRAY_GITHUB_APP_PRIVATE_KEY",
  "BUGSPRAY_SLACK_CLIENT_ID",
  "BUGSPRAY_SLACK_CLIENT_SECRET",
  // Verifies Slack interactivity on the tenant's own route; brokered actions arrive pre-verified.
  "BUGSPRAY_SLACK_SIGNING_SECRET",
  "BUGSPRAY_LINEAR_CLIENT_ID",
  "BUGSPRAY_LINEAR_CLIENT_SECRET"
] as const;
// BUGSPRAY_GITHUB_WEBHOOK_SECRET is deliberately absent: the broker forwards exact signed bytes and
// the tenant still verifies them, so brokered tenants keep that secret.

const ROW_LIMIT = 200;
const isoTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const mutatingKeyword = /\b(INSERT|UPDATE|DELETE|REPLACE|UPSERT|DROP|ALTER|CREATE|ATTACH|DETACH|PRAGMA|VACUUM|REINDEX|ANALYZE|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

export type Verdict = "PASS" | "FAIL" | "UNKNOWN";
export type Finding = { verdict: Verdict; evidence: string };
export type ExceptionReport = {
  exception: MigrationException;
  verdict: Verdict;
  findings: Finding[];
  notProven: string[];
};
export type Row = Record<string, unknown>;
/** Everything the decisions read. The wrangler runner and the offline self-check both implement it. */
export type EvidenceSource = {
  select(sql: string): Row[];
  secretNames(): string[];
};
type TenantFacts = {
  id: string;
  integrationBrokerMode: string;
  humanAccessMode: string;
  brokerWebhook?: { tenantId: string; installationId: number };
};

/** Wrangler runs every `;`-separated statement, so a single leading SELECT is the whole contract. */
export function assertReadOnlySelect(sql: string) {
  const withoutLiterals = sql.replace(/'(?:[^']|'')*'/g, "''");
  if (!/^\s*SELECT\b/i.test(sql) || withoutLiterals.includes(";") || mutatingKeyword.test(withoutLiterals)) {
    throw new Error("Exit-readiness queries must be a single read-only SELECT statement.");
  }
  return sql;
}

/** `wrangler d1 execute --command` cannot bind parameters, so timestamps are validated before use. */
function sqlTimestamp(value: string) {
  if (!isoTimestamp.test(value) || new Date(value).toISOString() !== value) {
    throw new Error("Exit-readiness timestamps must be UTC ISO strings with milliseconds.");
  }
  return `'${value}'`;
}

// Any token that is unexpired or belongs to unfinished work can still authenticate a callback or a
// queue delivery. Callback verification checks the token hash and expiry but not the job status.
export function runnerExposureSql(now: string) {
  const at = sqlTimestamp(now);
  return assertReadOnlySelect(
    "SELECT 'runner_jobs' AS source, id, kind, status, created_at, token_expires_at, NULL AS hard_expires_at " +
    `FROM runner_jobs WHERE status != 'finished' OR token_expires_at > ${at} ` +
    "UNION ALL SELECT 'discovery_sessions' AS source, id, 'discovery' AS kind, status, created_at, token_expires_at, hard_expires_at " +
    `FROM discovery_sessions WHERE status != 'finished' OR token_expires_at > ${at} ` +
    `ORDER BY created_at LIMIT ${ROW_LIMIT}`
  );
}

// Connection presence only; credential columns are reduced to booleans inside D1.
export function integrationConnectionsSql() {
  return assertReadOnlySelect(
    "SELECT github_installation_id, " +
    "CASE WHEN COALESCE(slack_access_token, '') != '' THEN 1 ELSE 0 END AS slack_connected, " +
    "CASE WHEN COALESCE(linear_oauth_tokens, '') != '' THEN 1 ELSE 0 END AS linear_connected " +
    "FROM settings WHERE id = 1"
  );
}

// Direct OAuth callbacks audit as `<provider>:<account>`; broker callbacks audit as the human who
// started the connection (or `integration-broker`). Actors are classified in D1 and not returned.
export function integrationProvenanceSql() {
  return assertReadOnlySelect(
    "SELECT action, CASE " +
    "WHEN (action = 'CONNECT_GITHUB' AND substr(actor, 1, 7) = 'github:') " +
    "OR (action = 'CONNECT_SLACK' AND substr(actor, 1, 6) = 'slack:') " +
    "OR (action = 'CONNECT_LINEAR' AND substr(actor, 1, 7) = 'linear:') THEN 'direct' " +
    "WHEN action IN ('CONNECT_GITHUB', 'CONNECT_SLACK', 'CONNECT_LINEAR') THEN 'broker' " +
    "ELSE 'disconnect' END AS path, created_at FROM audit_events " +
    "WHERE status = 200 AND action IN ('CONNECT_GITHUB', 'CONNECT_SLACK', 'CONNECT_LINEAR', " +
    "'DISCONNECT_GITHUB', 'DISCONNECT_SLACK', 'DISCONNECT_LINEAR') " +
    `ORDER BY created_at DESC LIMIT ${ROW_LIMIT}`
  );
}

// Password-mode MCP grants carry a `password-admin:` actor and outlive a switch to Access.
export function passwordAuthSql(now: string) {
  const at = sqlTimestamp(now);
  return assertReadOnlySelect(
    "SELECT (SELECT COUNT(*) FROM tenant_memberships WHERE role = 'owner') AS owners, " +
    "(SELECT COUNT(*) FROM mcp_oauth_access_tokens WHERE actor_id LIKE 'password-admin:%' " +
    `AND revoked_at IS NULL AND expires_at > ${at}) AS password_access_tokens, ` +
    "(SELECT COUNT(*) FROM mcp_oauth_refresh_tokens WHERE actor_id LIKE 'password-admin:%' " +
    `AND expires_at > ${at}) AS password_refresh_tokens`
  );
}

export function decideLegacyRunnerCallbacks(
  rows: Row[],
  secrets: string[],
  now: string,
  cutover?: string
): Omit<ExceptionReport, "exception" | "verdict"> {
  const findings: Finding[] = [];
  const notProven = [
    "The deployed Worker's BUGSPRAY_ACCEPT_LEGACY_RUNNER_CALLBACKS var: it is a plain var, so `secret list` cannot see it. Confirm the rendered config of the release that disables the exception omits it.",
    "Queue contents: they are not readable. A delivery for a finished job is acknowledged without running, so this is covered once no rows remain in flight.",
    `Work queued after this check is not covered: run it immediately before the release that disables compatibility, and treat a result older than the ${Math.ceil(LEGACY_DRAIN_WINDOW_SECONDS / 60)}-minute drain window as stale.`
  ];
  if (secrets.includes("BUGSPRAY_ACCEPT_LEGACY_RUNNER_CALLBACKS")) {
    findings.push({ verdict: "FAIL", evidence: "A Worker secret named BUGSPRAY_ACCEPT_LEGACY_RUNNER_CALLBACKS exists; it would keep compatibility on after the manifest var is removed." });
  }
  const describe = (row: Row) =>
    `${String(row.source)} ${String(row.id)} (${String(row.kind)}, ${String(row.status)}, created ${String(row.created_at)}, token until ${String(row.token_expires_at)})`;
  if (!rows.length) {
    findings.push({
      verdict: "PASS",
      evidence: `No runner job or discovery session is unfinished or holds an unexpired callback token at ${now}; no runner token of any format can authenticate a callback or queue delivery.`
    });
  } else if (!cutover) {
    findings.push({
      verdict: "UNKNOWN",
      evidence: `${rows.length}${rows.length >= ROW_LIMIT ? "+" : ""} runner rows are in flight or hold unexpired tokens (oldest: ${describe(rows[0])}). Tokens are stored as hashes, so D1 cannot show which message format created them. Re-run once they drain, or pass --legacy-cutover with the reviewed time the tenant first ran tenant-scoped runner messages.`
    });
  } else {
    const legacy = rows.filter((row) => String(row.created_at) < cutover);
    const windowEnds = new Date(Date.parse(cutover) + LEGACY_DRAIN_WINDOW_SECONDS * 1000).toISOString();
    if (legacy.length) {
      findings.push({ verdict: "FAIL", evidence: `${legacy.length} in-flight rows predate the ${cutover} cutover and may use the legacy path: ${legacy.slice(0, 5).map(describe).join("; ")}.` });
    } else if (now < windowEnds) {
      findings.push({ verdict: "UNKNOWN", evidence: `The ${cutover} cutover is younger than the ${LEGACY_DRAIN_WINDOW_SECONDS}s drain window (ends ${windowEnds}); re-run after it.` });
    } else {
      findings.push({ verdict: "PASS", evidence: `${rows.length} in-flight rows all postdate the ${cutover} cutover, so their messages and containers carry the tenant identity.` });
    }
    notProven.unshift(`The --legacy-cutover value ${cutover}: it must be the reviewed deployment time of tenant-scoped runner messages for this tenant.`);
  }
  return { findings, notProven };
}

type Provider = "github" | "slack" | "linear";
export function decideDirectIntegrations(
  tenant: TenantFacts,
  secrets: string[],
  connections: Row | undefined,
  provenance: Row[]
): Omit<ExceptionReport, "exception" | "verdict"> {
  const findings: Finding[] = [];
  if (tenant.integrationBrokerMode !== "broker") {
    findings.push({ verdict: "FAIL", evidence: `The manifest still selects integrationBroker.mode ${tenant.integrationBrokerMode}.` });
  }
  const direct = DIRECT_PROVIDER_SECRETS.filter((name) => secrets.includes(name));
  findings.push(direct.length
    ? { verdict: "FAIL", evidence: `Direct provider secrets remain on the tenant Worker: ${direct.join(", ")}.` }
    : { verdict: "PASS", evidence: "No direct GitHub App, Slack app or Linear OAuth secret names are set on the tenant Worker." });
  findings.push(secrets.includes("BUGSPRAY_BROKER_TOKEN")
    ? { verdict: "PASS", evidence: "BUGSPRAY_BROKER_TOKEN is set, so brokered provider calls can authenticate." }
    : { verdict: "FAIL", evidence: "BUGSPRAY_BROKER_TOKEN is not set; the tenant cannot reach the integration broker." });
  if (!connections) {
    findings.push({ verdict: "UNKNOWN", evidence: "The settings row is missing, so connection state could not be read." });
  } else {
    const installationId = connections.github_installation_id === null || connections.github_installation_id === undefined
      ? null
      : Number(connections.github_installation_id);
    const connected: Record<Provider, boolean> = {
      github: installationId !== null,
      slack: Number(connections.slack_connected) === 1,
      linear: Number(connections.linear_connected) === 1
    };
    for (const provider of ["github", "slack", "linear"] as const) {
      const name = { github: "GitHub", slack: "Slack", linear: "Linear" }[provider];
      if (!connected[provider]) {
        findings.push({ verdict: "PASS", evidence: `${name} is not connected.` });
        continue;
      }
      const latest = provenance.find((row) => String(row.action).endsWith(`_${provider.toUpperCase()}`));
      const brokerRouted = provider === "github" && tenant.brokerWebhook?.tenantId === tenant.id &&
        tenant.brokerWebhook.installationId === installationId;
      if (latest?.path === "direct") {
        findings.push({ verdict: "FAIL", evidence: `${name} was last connected through the direct OAuth callback at ${String(latest.created_at)}; reconnect it through the broker.` });
      } else if (latest?.path === "broker") {
        findings.push({ verdict: "PASS", evidence: `${name} was last connected through the broker at ${String(latest.created_at)}.` });
      } else if (brokerRouted) {
        findings.push({ verdict: "PASS", evidence: `GitHub installation ${installationId} has no connect audit record but is the installation the broker manifest routes to ${tenant.id}.` });
      } else {
        findings.push({ verdict: "UNKNOWN", evidence: `${name} is connected but no connect audit record follows its last disconnect; connect audits exist only since July 2026, so its provenance cannot be read.` });
      }
    }
  }
  return {
    findings,
    notProven: [
      "Broker-side registration: the active broker tenant record and installation routing live in the broker database, which this check does not read.",
      "That provider tokens obtained before connect auditing were issued by the same Slack and Linear OAuth apps the broker holds; otherwise broker refreshes and Slack actions fail.",
      "That the GitHub App webhook URL points at the broker rather than this tenant's hostname.",
      "A live smoke test of each connected provider through the broker after the release."
    ]
  };
}

export function decidePasswordAuth(
  tenant: TenantFacts,
  secrets: string[],
  counts: Row | undefined
): Omit<ExceptionReport, "exception" | "verdict"> {
  const findings: Finding[] = [];
  findings.push(tenant.humanAccessMode === "password"
    ? { verdict: "FAIL", evidence: "The manifest still selects humanAccess.mode password." }
    : { verdict: "PASS", evidence: `The manifest selects humanAccess.mode ${tenant.humanAccessMode}.` });
  findings.push(secrets.includes("BUGSPRAY_ADMIN_PASSWORD")
    ? { verdict: "FAIL", evidence: "BUGSPRAY_ADMIN_PASSWORD is still set on the tenant Worker." }
    : { verdict: "PASS", evidence: "BUGSPRAY_ADMIN_PASSWORD is not set." });
  if (!counts) {
    findings.push({ verdict: "UNKNOWN", evidence: "Membership and MCP grant counts could not be read." });
  } else {
    const owners = Number(counts.owners);
    findings.push(owners > 0
      ? { verdict: "PASS", evidence: `${owners} tenant owner memberships exist for Access sign-in.` }
      : { verdict: "FAIL", evidence: "No owner membership exists; removing password sign-in would leave no owner." });
    const grants = Number(counts.password_access_tokens) + Number(counts.password_refresh_tokens);
    findings.push(grants > 0
      ? { verdict: "FAIL", evidence: `${grants} unexpired MCP OAuth tokens were granted to the password administrator.` }
      : { verdict: "PASS", evidence: "No unexpired MCP OAuth token belongs to the password administrator." });
  }
  return {
    findings,
    notProven: ["That Cloudflare Access enforces every tenant route; the release verifier checks live Access claims."]
  };
}

function worst(findings: Finding[]): Verdict {
  if (findings.some((finding) => finding.verdict === "FAIL")) return "FAIL";
  if (!findings.length || findings.some((finding) => finding.verdict === "UNKNOWN")) return "UNKNOWN";
  return "PASS";
}

export function evaluateExitReadiness(
  manifest: unknown,
  source: EvidenceSource,
  options: { now: string; legacyCutover?: string; brokerWebhook?: TenantFacts["brokerWebhook"] }
): ExceptionReport[] {
  const exceptions = activeMigrationExceptions(manifest);
  const value = manifest as { id: string; integrationBroker: { mode: string }; humanAccess: { mode: string } };
  const tenant: TenantFacts = {
    id: value.id,
    integrationBrokerMode: value.integrationBroker.mode,
    humanAccessMode: value.humanAccess.mode,
    brokerWebhook: options.brokerWebhook
  };
  if (options.legacyCutover) sqlTimestamp(options.legacyCutover);
  let secrets: string[] | undefined;
  const secretNames = () => secrets ??= source.secretNames();
  return exceptions.map((exception) => {
    let result: Omit<ExceptionReport, "exception" | "verdict">;
    try {
      if (exception === "legacyRunnerCallbacks") {
        result = decideLegacyRunnerCallbacks(source.select(runnerExposureSql(options.now)), secretNames(), options.now, options.legacyCutover);
      } else if (exception === "directIntegrations") {
        result = decideDirectIntegrations(tenant, secretNames(), source.select(integrationConnectionsSql())[0], source.select(integrationProvenanceSql()));
      } else {
        result = decidePasswordAuth(tenant, secretNames(), source.select(passwordAuthSql(options.now))[0]);
      }
    } catch (error) {
      result = {
        findings: [{ verdict: "UNKNOWN", evidence: `Evidence could not be gathered: ${error instanceof Error ? error.message : String(error)}` }],
        notProven: []
      };
    }
    return { exception, verdict: worst(result.findings), ...result };
  });
}

export function formatExitReadiness(id: string, now: string, reports: ExceptionReport[]) {
  const lines = [`Compatibility exit readiness for ${id} at ${now} (read-only).`];
  if (!reports.length) {
    lines.push("No migration exception is active; ordinary release policy applies.");
    return lines.join("\n");
  }
  lines.push(`Active exceptions: ${reports.map((report) => report.exception).join(", ")}.`);
  for (const report of reports) {
    lines.push("", `[${report.verdict}] ${report.exception}`);
    for (const finding of report.findings) lines.push(`  - ${finding.verdict}: ${finding.evidence}`);
    if (report.notProven.length) {
      lines.push("  Not proven here (needs human judgement):");
      for (const item of report.notProven) lines.push(`  - ${item}`);
    }
  }
  const ready = reports.every((report) => report.verdict === "PASS");
  lines.push("", ready
    ? "Overall: PASS. Evidence supports disabling these exceptions through a reviewed manifest change; it is not a release approval."
    : `Overall: NOT READY (${reports.filter((report) => report.verdict !== "PASS").map((report) => `${report.exception} ${report.verdict}`).join(", ")}). Keep the exceptions.`);
  return lines.join("\n");
}

export type Exec = (command: string, args: string[]) => { status: number | null; stdout: string; stderr: string };

const spawnExec: Exec = (command, args) => {
  const result = spawnSync(process.platform === "win32" ? `${command}.cmd` : command, args, {
    cwd: repositoryRoot,
    encoding: "utf8",
    env: cleanSensitiveEnvironment()
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout || "", stderr: result.stderr || "" };
};

function failure(what: string, stderr: string) {
  return new Error(`${what} failed${stderr.trim() ? `: ${stderr.trim().split("\n").slice(-3).join(" ").slice(0, 500)}` : "."}`);
}

export function parseD1Results(stdout: string): Row[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error("Wrangler did not return D1 JSON.");
  }
  const results = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] as { results?: unknown; success?: unknown } : null;
  if (!results || results.success !== true || !Array.isArray(results.results) ||
    !results.results.every((row) => row && typeof row === "object" && !Array.isArray(row))) {
    throw new Error("Wrangler returned an unexpected D1 result shape.");
  }
  return results.results as Row[];
}

export function parseSecretNames(stdout: string) {
  let values: unknown;
  try {
    values = JSON.parse(stdout);
  } catch {
    throw new Error("Wrangler did not return secret-list JSON.");
  }
  if (!Array.isArray(values)) throw new Error("Wrangler returned an unexpected secret-list shape.");
  return values.flatMap((value) => typeof value?.name === "string" ? [value.name as string] : []);
}

/** Thin remote runner: D1 SELECTs and secret names only, both against the rendered tenant config. */
export function wranglerEvidenceSource(config: string, exec: Exec = spawnExec): EvidenceSource {
  return {
    select(sql) {
      const result = exec("pnpm", ["exec", "wrangler", "d1", "execute", "DB", "--remote", "--json", "--command", assertReadOnlySelect(sql), "--config", config]);
      if (result.status !== 0) throw failure("D1 read", result.stderr);
      return parseD1Results(result.stdout);
    },
    secretNames() {
      const result = exec("pnpm", ["exec", "wrangler", "secret", "list", "--format", "json", "--config", config]);
      if (result.status !== 0) throw failure("Worker secret-name listing", result.stderr);
      return parseSecretNames(result.stdout);
    }
  };
}

/** Uses the authoritative renderer, which writes the private config and prints its path. */
export function renderTenantConfig(id: string, exec: Exec = spawnExec) {
  const result = exec("pnpm", ["exec", "tsx", "scripts/tenant.ts", "config", id]);
  if (result.status !== 0) throw failure(`Rendering ${id}`, result.stderr);
  const expected = path.join(repositoryRoot, ".wrangler", "tenants", `${id}.json`);
  if (result.stdout.trim().split("\n").at(-1)?.trim() !== expected) throw new Error(`The renderer did not produce ${expected}.`);
  return expected;
}

export function parseArguments(argv: string[]) {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  const id = args[0]?.trim() || "";
  if (!/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(id)) {
    throw new Error("Usage: pnpm tenant:exit-readiness -- <tenant-id> [--legacy-cutover <UTC ISO timestamp>]");
  }
  let legacyCutover: string | undefined;
  for (let index = 1; index < args.length; index++) {
    if (args[index] === "--legacy-cutover" && args[index + 1]) legacyCutover = args[++index];
    else throw new Error(`Unrecognized argument ${args[index]}.`);
  }
  return { id, legacyCutover };
}

function readBrokerWebhook() {
  const file = brokerManifestPath();
  if (!existsSync(file)) return undefined;
  const webhook = (JSON.parse(readFileSync(file, "utf8")) as { githubWebhook?: { tenantId?: unknown; installationId?: unknown } }).githubWebhook;
  return typeof webhook?.tenantId === "string" && typeof webhook.installationId === "number"
    ? { tenantId: webhook.tenantId, installationId: webhook.installationId }
    : undefined;
}

async function main() {
  const { id, legacyCutover } = parseArguments(process.argv.slice(2));
  const now = new Date().toISOString();
  const manifest = JSON.parse(readFileSync(tenantManifestPath(id), "utf8")) as unknown;
  const active = activeMigrationExceptions(manifest);
  const reports = active.length
    ? evaluateExitReadiness(manifest, wranglerEvidenceSource(renderTenantConfig(id)), { now, legacyCutover, brokerWebhook: readBrokerWebhook() })
    : [];
  console.log(formatExitReadiness(id, now, reports));
  if (reports.some((report) => report.verdict !== "PASS")) process.exitCode = 1;
}

await runCommandLine(import.meta.url, main);
