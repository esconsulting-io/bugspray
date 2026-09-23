import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { chromium } from "@playwright/test";
import { previewAdminMetrics } from "../apps/shared/admin-metrics.fixture.js";
import { inTransaction } from "../apps/server/src/utils.js";

// Additive fixtures for this checkout's disposable localhost preview only.
assert.notEqual(process.env.NODE_ENV, "production", "Never seed a production database.");
assert.equal(process.env.QA_SUITE_DATA_DIR, undefined, "Run against this checkout's own data directory, without QA_SUITE_DATA_DIR.");
const root = process.cwd();
const dataDir = path.join(root, "data");
const dbPath = path.join(dataDir, "qa.sqlite");
assert.ok(fs.existsSync(dbPath), "Start pnpm dev once to initialize the local schema before seeding.");
const mediaDir = path.join(dataDir, "artifacts", "ui-preview");
fs.mkdirSync(mediaDir, { recursive: true });

const steps = [
  "Open the Accounts page. All three demo accounts are visible.",
  "Set the status filter to Active. Only Acme Studio and Northstar Labs remain.",
  "Open Acme Studio to inspect its account details.",
  "Return to Accounts. The filter resets to All statuses and the inactive account reappears."
];
const meetingSteps = [
  "Open the meeting summary for the Acme Studio renewal call.",
  "Select the follow-up action Review renewal proposal.",
  "Enter an owner and due date, completing both required fields.",
  "Observe that Create task remains disabled even though the form is complete."
];

async function recordExample(name: string, meeting: boolean) {
  const videoPath = path.join(mediaDir, `${name}.webm`);
  const screenshotPath = path.join(mediaDir, `${name}.png`);
  if (fs.existsSync(videoPath) && fs.existsSync(screenshotPath)) return;
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, recordVideo: { dir: mediaDir, size: { width: 1280, height: 720 } } });
    const page = await context.newPage();
    const video = page.video()!;
    const labels = meeting ? meetingSteps : steps;
    await page.setContent(`<style>
      *{box-sizing:border-box}body{margin:0;background:#f5f7fa;color:#172033;font:18px Arial,sans-serif}
      header{height:76px;padding:24px 42px;background:white;border-bottom:1px solid #dde3ec;display:flex;justify-content:space-between}
      header span{color:#64748b;font-size:15px}main{margin:36px 60px}h1{font-size:30px;margin:0 0 12px}p{color:#64748b}
      section{background:white;border:1px solid #dde3ec;border-radius:12px;padding:24px;margin-top:24px}
      table{border-collapse:collapse;width:100%;margin-top:20px}td,th{text-align:left;padding:22px 14px;border-bottom:1px solid #e2e8f0}
      th{color:#64748b;font-size:14px}button,input{font:inherit;padding:12px 18px;border:1px solid #cbd5e1;border-radius:7px;background:white}
      button{color:#1d4ed8}button:disabled{color:#94a3b8;background:#f1f5f9}label{display:block;margin:20px 0}input{display:block;margin-top:8px;width:400px}
      .badge{background:#dcfce7;color:#166534;padding:6px 12px;border-radius:20px;font-size:14px}
      footer{position:fixed;bottom:0;background:#172033;color:white;padding:22px 60px;width:100%;font-size:18px}
    </style><header><strong>Acme Workspace</strong><span>Synthetic UI example · no customer data</span></header><main></main><footer></footer>`);
    for (let stage = 0; stage < 4; stage++) {
      const body = meeting
        ? `<h1>Acme Studio · Renewal call</h1><p>Meeting summary · September 7, 2026</p><section><h2>Follow-up: Review renewal proposal</h2><p>Send the revised proposal before the next customer meeting.</p>${stage > 0 ? `<label>Owner<input value="${stage > 1 ? "Alex Morgan" : ""}" placeholder="Select an owner"></label><label>Due date<input value="${stage > 1 ? "September 10, 2026" : ""}" placeholder="Choose a date"></label><button disabled>Create task</button>` : "<button>Review follow-up</button>"}</section>`
        : stage === 2
          ? "<h1>Acme Studio</h1><p>Account details</p><section><button>← Back to Accounts</button><h2>Renewal overview</h2><p>Owner: Alex Morgan · Annual revenue: $48,000</p><span class='badge'>Active customer</span></section>"
          : `<h1>Accounts</h1><p>Manage customer relationships and renewal work.</p><section><button>Status: ${stage === 1 ? "Active" : "All statuses"} ▾</button><table><thead><tr><th>ACCOUNT</th><th>OWNER</th><th>STATUS</th><th>ANNUAL REVENUE</th></tr></thead><tbody><tr><td>Acme Studio</td><td>Alex Morgan</td><td><span class="badge">Active</span></td><td>$48,000</td></tr><tr><td>Northstar Labs</td><td>Sam Rivera</td><td><span class="badge">Active</span></td><td>$72,000</td></tr>${stage === 1 ? "" : "<tr><td>Harbor Design</td><td>Jamie Chen</td><td>Inactive</td><td>$24,000</td></tr>"}</tbody></table></section>`;
      await page.locator("main").evaluate((element, html) => { element.innerHTML = html; }, body);
      await page.locator("footer").evaluate((element, text) => { element.textContent = text; }, `Step ${stage + 1} / 4 — ${labels[stage]}`);
      await page.waitForTimeout(3000);
    }
    await page.screenshot({ path: screenshotPath });
    await context.close();
    const rawPath = await video.path();
    // Playwright starts recording before page content is painted; omit the initial empty frame.
    execFileSync("ffmpeg", ["-y", "-ss", "0.5", "-i", rawPath, "-an", "-c:v", "libvpx-vp9", "-crf", "34", "-b:v", "0", "-deadline", "realtime", videoPath], { stdio: "pipe" });
    fs.unlinkSync(rawPath);
  } finally {
    await browser.close();
  }
}

await recordExample("account-filters", false);
await recordExample("meeting-followup", true);
const db = new DatabaseSync(dbPath);
db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
function insert(table: string, row: Record<string, SQLInputValue>) {
  const columns = Object.keys(row);
  return db.prepare(`INSERT OR IGNORE INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`).run(...Object.values(row));
}
const date = (minutes: number, seconds = 0) => new Date(Date.UTC(2026, 8, 7, 12, minutes, seconds)).toISOString();
const mainFinding = "finding_preview_filters";
const meetingFinding = "finding_preview_meeting";
const profiles = [
  ["reviewer", "Demo · QA reviewer", "ready", null],
  ["admin", "Demo · Workspace administrator", "ready", null],
  ["expired", "Demo · Expired session", "expired", "The demo session expired. Authenticate again to refresh it."],
  ["invalid", "Demo · Login needs attention", "invalid", "The verification page returned to the sign-in screen."],
  ["new", "Demo · New profile", "not_authenticated", null]
] as const;
const scenarios = [
  ["Accounts", "Saved filters reset after opening an account", "filters"],
  ["Meetings", "Follow-up action remains disabled after completing the form", "actions"],
  ["Analytics", "Revenue chart labels overlap at tablet width", "responsive"],
  ["Contacts", "New contact note appears only after refreshing", "notes"],
  ["Workflows", "Completed approval still appears in the pending list", "approvals"],
  ["Tasks", "Changing the due date leaves the old date in the calendar", "calendar"],
  ["Integrations", "Connection status does not update after reconnecting", "connections"],
  ["Search", "Clearing a search retains the previous empty state", "search"],
  ["Reports", "Export omits the last visible column", "exports"],
  ["Settings", "Member role selection resets after saving", "permissions"],
  ["Agents", "Conversation title is clipped beside a long agent name", "layout"],
  ["Dashboards", "Dragging a card leaves a gap in the previous position", "layout"]
];
const statuses = ["open", "in_progress", "fixed", "needs_review", "dismissed", "duplicate"];
const runOutcomes = ["reproduced", "not_reproduced", "inconclusive", "failed_to_run", "cancelled"];
const fixtureSettings = {
  appBaseUrl: "https://demo.example.invalid",
  reproExecutionAvailable: false, localAuthBrowserAvailable: false,
  githubAppAvailable: true, githubConnected: true, githubAccount: "Demo workspace (read-only)",
  githubRepositoryId: 101, githubRepository: "demo-workspace/customer-app", autoCreateGitHubIssues: false,
  linearAppAvailable: true, linearConnected: true, linearWorkspaceName: "Demo workspace (read-only)",
  linearTeamId: "demo_product", linearTeamName: "Product Engineering", autoCreateLinearIssues: false,
  cursorAgentAvailable: true, cursorAgentEnvironment: "syncly-product", autoLaunchCursorAgents: false,
  slackAppAvailable: true, slackConnected: true, slackTeamName: "Demo workspace (read-only)",
  slackChannelId: "demo_bugs", slackChannelName: "bug-triage"
};
const fixtures = {
  "/api/settings": fixtureSettings,
  "/api/integrations/github/repositories": { repositories: [
    { id: 101, fullName: "demo-workspace/customer-app", private: true },
    { id: 102, fullName: "demo-workspace/agent-runtime", private: true }
  ] },
  "/api/integrations/linear/teams": { teams: [
    { id: "demo_product", key: "APP", name: "Product Engineering" },
    { id: "demo_platform", key: "PLAT", name: "Platform" }
  ] },
  "/api/integrations/slack/channels": { channels: [
    { id: "demo_bugs", name: "bug-triage" }, { id: "demo_releases", name: "releases" }, { id: "demo_qa", name: "quality-assurance" }
  ] },
  "/api/admin/metrics": previewAdminMetrics
};

function artifact(findingId: string, runId: string | null, kind: string, filename: string, mimeType: string) {
  const filePath = path.join(mediaDir, filename);
  const id = `artifact_preview_${findingId}_${runId || "original"}_${kind}`;
  insert("artifacts", { id, finding_id: findingId, repro_run_id: runId, kind, filename, mime_type: mimeType,
    size_bytes: fs.statSync(filePath).size, storage_path: path.relative(root, filePath), created_at: date(runId ? 110 : 60) });
  return id;
}
function jsonFile(name: string, value: unknown) {
  fs.writeFileSync(path.join(mediaDir, name), JSON.stringify(value, null, 2));
}
jsonFile("steps.json", { version: 1, steps: steps.map((_, index) => ({ index: index + 1, startMs: index * 3000 })) });
jsonFile("console.json", { entries: [
  { level: "info", text: "Demo accounts loaded: 3 records", timestamp: date(0) },
  { level: "warning", text: "Saved filter state was not restored after navigation", timestamp: date(1) }
] });
jsonFile("network.json", { entries: [
  { method: "GET", url: "https://demo.example.invalid/api/accounts?status=active", status: 200, durationMs: 84, responseBodyPreview: '{"total":2}', timestamp: date(0) },
  { method: "GET", url: "https://demo.example.invalid/api/accounts", status: 200, durationMs: 112, responseBodyPreview: '{"total":3}', timestamp: date(1) }
] });
fs.writeFileSync(path.join(mediaDir, "repro-output.txt"), "Synthetic preview recording\nStep 4: the account filter returned to All statuses.\nOutcome: reproduced\n");

inTransaction(db, () => {
  for (const [key, name, status, error] of profiles) {
    insert("auth_profiles", { id: `auth_preview_${key}`, name, login_url: "https://demo.example.invalid/login",
      verify_url: "https://demo.example.invalid/accounts", status, error,
      last_validated_at: status === "ready" ? date(0) : null, created_at: date(-240), updated_at: date(0) });
  }
  for (const [email, role] of [["alex@example.invalid", "admin"], ["sam@example.invalid", "reviewer"], ["jamie@example.invalid", "read_only"]]) {
    insert("tenant_memberships", { email, role, created_at: date(-240), updated_at: date(-240) });
  }
  let nextNumber = Number((db.prepare("SELECT MAX(public_number) AS n FROM findings").get() as { n: number }).n || 0) + 1;
  for (let index = 0; index < 52; index++) {
    const [area, title, tag] = scenarios[index % scenarios.length];
    const id = index === 0 ? mainFinding : index === 1 ? meetingFinding : `finding_preview_${index}`;
    const result = insert("findings", {
      id, public_number: nextNumber, title: index < 12 ? `[Demo] ${title}` : `[Demo] ${title} · ${["Chrome", "Firefox", "Safari", "Mobile"][Math.floor(index / 12) - 1]}`,
      description: `Actual behavior:\n${title}.\n\nExpected behavior:\nThe ${area.toLowerCase()} view should preserve the user's selection and show the saved result immediately.\n\nImpact:\nReviewers must repeat their work or refresh the page to confirm the result.\n\nSynthetic example for local UI review; this is not a reported customer defect.`,
      analysis: "The visible result differs from the saved selection after returning to the list. The recording shows the complete sequence using synthetic data.",
      analysis_confidence: ["high", "medium", "low"][index % 3],
      url: `https://demo.example.invalid/${area.toLowerCase()}`,
      severity: [8.2, 5.4, 3.2, 9.5, 6.3, 1.8][index % 6], status: statuses[index % statuses.length],
      assignee_email: index % 3 === 0 ? "alex@example.invalid" : null,
      repro_steps: JSON.stringify(index === 0 ? steps : index === 1 ? meetingSteps : [`Open ${area}.`, "Complete the action described above using a demo record.", "Navigate away and return. Compare the visible result with the saved selection."]),
      tags: JSON.stringify(["demo", area.toLowerCase(), tag, ...(index === 0 ? ["navigation", "regression", "triage"] : [])]),
      requires_auth: index < 2 ? 1 : 0, auth_profile_id: index < 2 ? "auth_preview_reviewer" : null,
      agent_name: index % 2 ? "Demo Explorer" : "Demo QA Agent", source_run_id: `demo_discovery_${index}`,
      created_at: date(60 - index), updated_at: date(120 - index),
      false_positive_feedback: index % 6 === 4 ? "Demo review: this behavior matches the configured workspace policy. No product change is required." : null
    });
    if (result.changes) nextNumber++;
    if (index < 7) {
      for (let attempt = 0; attempt < (index < 2 ? 5 : 1); attempt++) {
        const runId = `repro_preview_${index}_${attempt}`;
        const outcome = runOutcomes[attempt === 4 ? 0 : (attempt + index + 1) % runOutcomes.length];
        insert("repro_runs", { id: runId, finding_id: id, queued_at: date(70 + attempt * 10), runner_started_at: date(70 + attempt * 10),
          started_at: date(70 + attempt * 10), finished_at: date(70 + attempt * 10, [18, 24, 4, 7, 12][attempt]), runner_status: "finished", outcome,
          summary: `Demo attempt ${attempt + 1}: ${outcome === "reproduced" ? "The recorded behavior matches the reported issue." : outcome === "not_reproduced" ? "The saved selection was preserved on this attempt." : outcome === "inconclusive" ? "The page did not reach a stable result before the observation window ended." : outcome === "cancelled" ? "A reviewer cancelled this attempt before the final assertion." : "The demo browser could not establish an authenticated session."}`,
          exit_code: outcome === "failed_to_run" ? 1 : 0, error: outcome === "failed_to_run" ? "Demo session expired before the browser reached the verification page." : null });
        if (index < 2 && attempt === 4) {
          const recording = index === 0 ? "account-filters" : "meeting-followup";
          const ids = [artifact(id, runId, "video", `${recording}.webm`, "video/webm"), artifact(id, runId, "screenshot", `${recording}.png`, "image/png"),
            artifact(id, runId, "repro_step_timing", "steps.json", "application/json")];
          if (index === 0) ids.push(artifact(id, runId, "stdout", "repro-output.txt", "text/plain"));
          db.prepare("UPDATE repro_runs SET created_artifacts = ? WHERE id = ?").run(JSON.stringify(ids), runId);
        }
        if (result.changes) db.prepare("UPDATE findings SET last_repro_run_id = ? WHERE id = ?").run(runId, id);
      }
      const history = [
        { kind: "comment", body: "I reproduced this on a fresh demo session. The steps above include all required setup.", from_value: null, to_value: null },
        { kind: "assignee_changed", body: null, from_value: null, to_value: "alex@example.invalid" },
        { kind: "status_changed", body: null, from_value: "needs_review", to_value: statuses[index % statuses.length] },
        { kind: "severity_changed", body: null, from_value: "2.0", to_value: String([8.2, 5.4, 3.2, 9.5, 6.3, 1.8][index % 6]) },
        { kind: "comment", body: index === 0 ? "The recording is useful: jump to 00:09 to see the filter disappear after returning from the account.\n\nExpected: Active stays selected. Actual: All statuses returns." : index === 1 ? "Jump to 00:09 in the recording: both required fields are complete but Create task is still disabled." : "I confirmed the visible result differs from the saved state after navigating back. Please verify this scenario during regression testing.", from_value: null, to_value: null },
        { kind: "comment", body: "Thanks, I have a fix ready for review. Please also check keyboard navigation and the narrow layout when validating.", from_value: null, to_value: null }
      ];
      for (const [offset, item] of history.entries()) {
        insert("finding_activity", { id: `activity_preview_${index}_${offset}`, finding_id: id, ...item,
          actor_type: "user", actor_id: offset % 2 ? "sam@example.invalid" : "alex@example.invalid",
          actor_name: offset % 2 ? "Sam Rivera" : "Alex Morgan", created_at: date(65 + offset * 8) });
      }
    }
  }
  artifact(mainFinding, null, "console_log", "console.json", "application/json");
  artifact(mainFinding, null, "network_log", "network.json", "application/json");
  for (let index = 0; index < 8; index++) {
    insert("ingestion_events", { id: `ingestion_preview_${index}`, created_at: date(index * 5), outcome: index % 4 ? "success" : "schema_error",
      agent_name: "Demo QA Agent", source_run_id: `demo_discovery_${index}`, finding_id: index % 4 ? mainFinding : null,
      error: index % 4 ? null : "Demo rejected submission: reproduction steps are required.", metadata_title: "Demo account filter review",
      metadata_fields: '["title","description","reproSteps"]', artifact_count: index % 4 ? 3 : 0 });
  }
  db.prepare("UPDATE settings SET next_finding_number = MAX(next_finding_number, ?) WHERE id = 1").run(nextNumber);
}, "BEGIN IMMEDIATE");
const numbers = db.prepare("SELECT public_number, title FROM findings WHERE id IN (?, ?) ORDER BY public_number").all(mainFinding, meetingFinding);
assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM findings WHERE id LIKE 'finding_preview_%'").get() as { n: number }).n), 52);
assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM auth_profiles WHERE id LIKE 'auth_preview_%'").get() as { n: number }).n), 5);
const count = (table: string, where = "1") => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n);
const ingestionTotal = count("ingestion_events");
const ingestionSuccesses = count("ingestion_events", "outcome = 'success'");
fixtures["/api/admin/metrics"] = {
  ...previewAdminMetrics,
  generatedAt: new Date().toISOString(),
  activity: { ...previewAdminMetrics.activity, reproRuns: count("repro_runs"), activeReproRuns: count("repro_runs", "finished_at IS NULL"),
    agentFeedback: count("agent_feedback"), openAgentFeedback: count("agent_feedback", "status = 'open'") },
  reproOutcomes: {
    reproduced: count("repro_runs", "outcome = 'reproduced'"), notReproduced: count("repro_runs", "outcome = 'not_reproduced'"),
    inconclusive: count("repro_runs", "outcome = 'inconclusive'"), failedToRun: count("repro_runs", "outcome = 'failed_to_run'"),
    cancelled: count("repro_runs", "outcome = 'cancelled'"), notRun: count("repro_runs", "outcome = 'not_run'")
  },
  ingestion: {
    ...previewAdminMetrics.ingestion, total: ingestionTotal, successes: ingestionSuccesses, errors: ingestionTotal - ingestionSuccesses,
    successRate: ingestionSuccesses / ingestionTotal * 100, errorRate: (ingestionTotal - ingestionSuccesses) / ingestionTotal * 100,
    byOutcome: { success: ingestionSuccesses, schema_error: count("ingestion_events", "outcome = 'schema_error'"),
      upload_error: count("ingestion_events", "outcome = 'upload_error'"), server_error: count("ingestion_events", "outcome = 'server_error'") }
  },
  inventory: {
    findings: count("findings"), activeFindings: count("findings", "archived_at IS NULL"), artifacts: count("artifacts"),
    artifactBytes: Number((db.prepare("SELECT COALESCE(SUM(size_bytes), 0) AS n FROM artifacts").get() as { n: number }).n),
    authProfiles: count("auth_profiles"), members: count("tenant_memberships"), activeServiceTokens: 0
  },
  findingStatuses: {
    needsReview: count("findings", "status = 'needs_review' AND archived_at IS NULL"),
    open: count("findings", "status = 'open' AND archived_at IS NULL"),
    inProgress: count("findings", "status = 'in_progress' AND archived_at IS NULL"),
    fixed: count("findings", "status = 'fixed' AND archived_at IS NULL"),
    dismissed: count("findings", "status = 'dismissed' AND archived_at IS NULL"),
    duplicate: count("findings", "status = 'duplicate' AND archived_at IS NULL"), archived: count("findings", "archived_at IS NOT NULL")
  }
};
db.close();
const fixturePath = path.join(dataDir, "ui-preview.json");
fs.writeFileSync(`${fixturePath}.tmp`, JSON.stringify(fixtures, null, 2));
fs.renameSync(`${fixturePath}.tmp`, fixturePath);
console.log("Seeded 52 demo findings, two recordings, timestamped steps, reproduction history, comments, activity, five profiles, and sample integrations. Existing rows are preserved.", numbers);
console.log("Restart with BUGSPRAY_UI_PREVIEW=1 BUGSPRAY_ENABLE_REPRO_EXECUTION=0 and the same local port. Provider connections/settings are read-only fixtures; finding edits and comments use local SQLite.");
