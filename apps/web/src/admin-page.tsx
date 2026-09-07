import type { AdminMetrics, OperationalHealth, OperationalHealthReason } from "@shared/types";
import { Activity, RefreshCw, ShieldCheck, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, errorMessage } from "./api";
import { AFButton, AFCard, AFCardContent, AFCardHeader, AFCardTitle, AFEmpty, AFMetricTile, AFPill } from "@useagentflow/ui/react/primitives";
import { cn } from "./components/class-names";
import { formatDateTime } from "./format";

const healthSignalLabels: Record<keyof OperationalHealth["signals"], string> = {
  recentIngestions: "Recent ingestions",
  recentIngestionErrors: "Ingestion errors",
  recentIngestionServerErrors: "Ingestion server errors",
  recentFailedReproRuns: "Failed repro runs",
  recentInconclusiveReproRuns: "Inconclusive repro runs",
  recentPlatformRetries: "Platform retries",
  stuckReproRuns: "Stuck repro runs",
  stuckRunnerJobs: "Stuck runner jobs",
  expiredDiscoverySessions: "Expired discovery sessions",
  recentDiscoveryTransportErrors: "Discovery transport errors",
  recentDiscoveryRecoveryFailures: "Discovery recovery failures",
  stuckPrRuns: "Stuck PR runs"
};

const healthReasonSignals: Record<OperationalHealthReason, keyof OperationalHealth["signals"]> = {
  ingestion_server_errors: "recentIngestionServerErrors",
  stuck_repro_runs: "stuckReproRuns",
  stuck_runner_jobs: "stuckRunnerJobs",
  expired_discovery_sessions: "expiredDiscoverySessions",
  discovery_recovery_failures: "recentDiscoveryRecoveryFailures",
  stuck_pr_runs: "stuckPrRuns"
};

export function AdminPage({ children }: { children?: ReactNode }) {
  const [metrics, setMetrics] = useState<AdminMetrics | null>(null);
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const activeRefresh = useRef<{ controller: AbortController; promise: Promise<void> } | null>(null);

  const refresh = useCallback(() => {
    if (activeRefresh.current) return activeRefresh.current.promise;
    const controller = new AbortController();
    setRefreshing(true);
    const promise = api<AdminMetrics>("/api/admin/metrics", { signal: controller.signal })
      .then((nextMetrics) => {
        setMetrics(nextMetrics);
        setError("");
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(errorMessage(err));
      })
      .finally(() => {
        if (activeRefresh.current?.controller === controller) activeRefresh.current = null;
        if (!controller.signal.aborted) setRefreshing(false);
      });
    activeRefresh.current = { controller, promise };
    return promise;
  }, []);

  useEffect(() => {
    void refresh();
    const interval = window.setInterval(() => void refresh(), 60_000);
    return () => {
      window.clearInterval(interval);
      activeRefresh.current?.controller.abort();
    };
  }, [refresh]);

  if (!metrics && !error) return <AFCard className="mx-auto max-w-7xl"><AFCardContent><AFEmpty loading /></AFCardContent></AFCard>;
  if (!metrics) {
    return <div role="alert" className="mx-auto max-w-3xl rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800">{error}</div>;
  }
  return (
    <>
      {error && <div role="alert" className="mx-auto mb-4 max-w-7xl rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</div>}
      <AdminDashboard metrics={metrics} refreshing={refreshing} onRefresh={() => void refresh()}>{children}</AdminDashboard>
    </>
  );
}

export function AdminDashboard({
  metrics,
  refreshing,
  onRefresh,
  children
}: {
  metrics: AdminMetrics;
  refreshing: boolean;
  onRefresh: () => void;
  children?: ReactNode;
}) {
  const health = metrics.health;
  const healthSignals = Object.entries(health.signals) as Array<[keyof typeof health.signals, number]>;
  return (
    <div data-testid="admin-dashboard" className="content-reveal mx-auto max-w-7xl space-y-5">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="flex items-center gap-2 text-sm font-medium text-slate-500">
            <ShieldCheck className="h-4 w-4" aria-hidden="true" /> Admin only
          </div>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-950">Admin dashboard</h1>
          <p className="mt-1 max-w-3xl text-sm leading-6 text-slate-600">
            Operational health, reliability, workload, and Cloudflare usage drivers for this Bugspray tenant.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-xs text-slate-500">Updated {formatDateTime(metrics.generatedAt)}</span>
          <AFButton data-testid="admin-refresh" type="button" variant="secondary" disabled={refreshing} onClick={onRefresh}>
            <RefreshCw className={cn("h-4 w-4", refreshing && "animate-spin")} aria-hidden="true" />
            {refreshing ? "Refreshing…" : "Refresh"}
          </AFButton>
        </div>
      </div>

      <AFCard className={health.ok ? "border-emerald-200" : "border-red-200"}>
        <AFCardHeader className={cn("flex flex-row items-center justify-between gap-3", health.ok ? "bg-emerald-50" : "bg-red-50")}>
          <AFCardTitle className="flex items-center gap-2">
            {health.ok
              ? <ShieldCheck className="h-5 w-5 text-emerald-700" aria-hidden="true" />
              : <TriangleAlert className="h-5 w-5 text-red-700" aria-hidden="true" />}
            Platform health
          </AFCardTitle>
          <AFPill className={health.ok
            ? "border-emerald-200 bg-white text-emerald-800"
            : "border-red-200 bg-white text-red-800"} label={health.ok ? "Healthy" : "Degraded"} />
        </AFCardHeader>
        <AFCardContent className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-3">
            <AFMetricTile label="D1 database" value={health.dependencies.d1.toUpperCase()} />
            <AFMetricTile label="R2 artifacts" value={(health.dependencies.r2 || "not checked").toUpperCase()} />
            <AFMetricTile label="Active alerts" value={String(health.reasons.length)} />
          </div>
          {health.reasons.length > 0 && (
            <ul className="flex flex-wrap gap-x-5 gap-y-1 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">
              {health.reasons.map((reason) => <li key={reason}>{healthSignalLabels[healthReasonSignals[reason]]}</li>)}
            </ul>
          )}
        </AFCardContent>
      </AFCard>

      <AdminMetricSection
        title="Cloudflare usage"
        description="Durable storage and workflow activity are the cost drivers Bugspray can measure inside the tenant. Invoice totals remain in Cloudflare Billing because the tenant Worker has no account-billing credential."
        metrics={[
          ["R2 storage", formatBytes(metrics.inventory.artifactBytes), `${metrics.inventory.artifacts.toLocaleString()} artifacts`],
          ["Runner jobs", formatNumber(metrics.activity.runnerJobs), `${metrics.activity.activeRunnerJobs} active`],
          ["Discovery sessions", formatNumber(metrics.activity.discoverySessions), `${metrics.activity.activeDiscoverySessions} active`],
          ["PR runs", formatNumber(metrics.activity.prRuns), `${metrics.activity.activePrRuns} active`],
          ["MCP calls", formatNumber(metrics.activity.mcpCalls)],
          ["Ingestion attempts", formatNumber(metrics.ingestion.total)]
        ]}
      />

      <div className="grid gap-5 xl:grid-cols-2">
        <AdminMetricSection
          title="Findings"
          description={`${metrics.inventory.activeFindings.toLocaleString()} active of ${metrics.inventory.findings.toLocaleString()} total findings.`}
          metrics={[
            ["Needs review", formatNumber(metrics.findingStatuses.needsReview)],
            ["Open", formatNumber(metrics.findingStatuses.open)],
            ["In progress", formatNumber(metrics.findingStatuses.inProgress)],
            ["Fixed", formatNumber(metrics.findingStatuses.fixed)],
            ["Dismissed", formatNumber(metrics.findingStatuses.dismissed)],
            ["Duplicate", formatNumber(metrics.findingStatuses.duplicate)],
            ["Archived", formatNumber(metrics.findingStatuses.archived)]
          ]}
        />
        <AdminMetricSection
          title="Reproduction outcomes"
          description={`${metrics.activity.activeReproRuns.toLocaleString()} active of ${metrics.activity.reproRuns.toLocaleString()} total repro runs.`}
          metrics={[
            ["Reproduced", formatNumber(metrics.reproOutcomes.reproduced)],
            ["Not reproduced", formatNumber(metrics.reproOutcomes.notReproduced)],
            ["Inconclusive", formatNumber(metrics.reproOutcomes.inconclusive)],
            ["Failed to run", formatNumber(metrics.reproOutcomes.failedToRun)],
            ["Cancelled", formatNumber(metrics.reproOutcomes.cancelled)],
            ["Not run", formatNumber(metrics.reproOutcomes.notRun)]
          ]}
        />
      </div>

      <AdminMetricSection
        title="Ingestion quality"
        description="All recorded finding submissions and validation outcomes."
        metrics={[
          ["Success rate", `${metrics.ingestion.successRate.toFixed(1)}%`, `${metrics.ingestion.successes} successful`],
          ["Error-first rate", `${metrics.ingestion.errorRate.toFixed(1)}%`, `${metrics.ingestion.errors} errors`],
          ["Schema errors", formatNumber(metrics.ingestion.byOutcome.schema_error)],
          ["Upload errors", formatNumber(metrics.ingestion.byOutcome.upload_error)],
          ["Server errors", formatNumber(metrics.ingestion.byOutcome.server_error)],
          ["Validated findings", formatNumber(metrics.ingestion.reproValidation.findings)],
          ["First-try reproduced", formatNumber(metrics.ingestion.reproValidation.firstAttemptReproduced)],
          ["Agent retries", formatNumber(metrics.ingestion.reproValidation.agentRetries)],
          ["Platform retries", formatNumber(metrics.ingestion.reproValidation.platformRetries)],
          ["Platform errors", formatNumber(metrics.ingestion.reproValidation.platformErrors)]
        ]}
      />

      <AdminMetricSection
        title={`Operational signals · last ${health.windows.recentMinutes} minutes`}
        description={`Stuck work uses ${health.windows.stuckJobMinutes}-minute job and ${health.windows.stuckPrRunMinutes}-minute PR thresholds.`}
        metrics={healthSignals.map(([name, value]) => [healthSignalLabels[name], formatNumber(value)])}
        alertLabels={new Set(health.reasons.map((reason) => healthSignalLabels[healthReasonSignals[reason]]))}
      />

      <AdminMetricSection
        title="Tenant inventory"
        description="Access and configuration records currently stored for this tenant. Elevated roles are assigned only by Bugspray developers through the backend."
        metrics={[
          ["Members", formatNumber(metrics.inventory.members)],
          ["Active service tokens", formatNumber(metrics.inventory.activeServiceTokens)],
          ["Auth profiles", formatNumber(metrics.inventory.authProfiles)],
          ["Agent feedback", formatNumber(metrics.activity.agentFeedback), `${metrics.activity.openAgentFeedback} open`]
        ]}
      />
      {children}
    </div>
  );
}

function AdminMetricSection({
  title,
  description,
  metrics,
  alertLabels = new Set<string>()
}: {
  title: string;
  description: string;
  metrics: Array<[string, string, string?]>;
  alertLabels?: Set<string>;
}) {
  return (
    <AFCard>
      <AFCardHeader>
        <AFCardTitle className="flex items-center gap-2"><Activity className="h-4 w-4 text-slate-500" aria-hidden="true" />{title}</AFCardTitle>
        <p className="mt-1 text-sm leading-6 text-slate-600">{description}</p>
      </AFCardHeader>
      <AFCardContent>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {metrics.map(([label, value, detail]) => (
            <AFMetricTile
              key={label}
              label={detail ? <>{label}<span className="block text-xs text-slate-500">{detail}</span></> : label}
              value={value}
              className={alertLabels.has(label) ? "border-red-200 bg-red-50" : undefined}
            />
          ))}
        </div>
      </AFCardContent>
    </AFCard>
  );
}

function formatNumber(value: number) {
  return value.toLocaleString();
}

function formatBytes(value: number) {
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let size = value / 1024;
  let unit = units[0];
  for (const nextUnit of units.slice(1)) {
    if (size < 1024) break;
    size /= 1024;
    unit = nextUnit;
  }
  return `${size.toFixed(size >= 10 ? 0 : 1)} ${unit}`;
}
