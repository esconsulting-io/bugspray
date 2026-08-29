import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import type { AdminMetrics } from "@shared/types";
import { AdminDashboard } from "./admin-page.js";

const metrics: AdminMetrics = {
  generatedAt: "2026-08-29T04:00:00.000Z",
  health: {
    ok: false,
    status: "degraded",
    checkedAt: "2026-08-29T04:00:00.000Z",
    reasons: ["stuck_runner_jobs"],
    windows: { recentMinutes: 15, stuckJobMinutes: 30, stuckPrRunMinutes: 120 },
    dependencies: { d1: "ok", r2: "ok" },
    signals: {
      recentIngestions: 12,
      recentIngestionErrors: 1,
      recentIngestionServerErrors: 0,
      recentFailedReproRuns: 2,
      recentInconclusiveReproRuns: 1,
      recentPlatformRetries: 3,
      stuckReproRuns: 0,
      stuckRunnerJobs: 1,
      expiredDiscoverySessions: 0,
      recentDiscoveryTransportErrors: 2,
      recentDiscoveryRecoveryFailures: 0,
      stuckPrRuns: 0
    }
  },
  inventory: {
    findings: 18,
    activeFindings: 16,
    artifacts: 8,
    artifactBytes: 1536,
    authProfiles: 2,
    members: 4,
    activeServiceTokens: 3
  },
  findingStatuses: { needsReview: 2, open: 5, inProgress: 3, fixed: 4, dismissed: 1, duplicate: 1, archived: 2 },
  activity: {
    reproRuns: 21,
    activeReproRuns: 2,
    runnerJobs: 20,
    activeRunnerJobs: 1,
    discoverySessions: 7,
    activeDiscoverySessions: 1,
    prRuns: 9,
    activePrRuns: 1,
    mcpCalls: 44,
    agentFeedback: 6,
    openAgentFeedback: 2
  },
  reproOutcomes: { reproduced: 8, notReproduced: 5, inconclusive: 2, failedToRun: 3, cancelled: 2, notRun: 1 },
  ingestion: {
    total: 20,
    successes: 17,
    errors: 3,
    successRate: 85,
    errorRate: 15,
    byOutcome: { success: 17, schema_error: 1, upload_error: 1, server_error: 1 },
    reproValidation: {
      findings: 10,
      firstAttemptReproduced: 6,
      firstAttemptActionRequired: 3,
      agentRetries: 2,
      secondAttemptReproduced: 1,
      platformRetries: 3,
      platformErrors: 1
    }
  }
};

const dashboard = renderToStaticMarkup(<AdminDashboard metrics={metrics} refreshing={false} onRefresh={() => {}} />);
assert.match(dashboard, /Admin dashboard/);
assert.match(dashboard, /Degraded/);
assert.match(dashboard, /R2 storage/);
assert.match(dashboard, /1\.5 KB/);
assert.match(dashboard, /Platform retries/);
assert.match(dashboard, /Cloudflare Billing/);
assert.match(dashboard, /data-testid="admin-dashboard"/);

console.log("admin page self-check passed");
