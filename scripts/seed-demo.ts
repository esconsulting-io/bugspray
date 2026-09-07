/**
 * Fills a local database with representative data.
 *
 * Several surfaces render nothing until the data behind them exists: repro
 * history and its video player, finding activity and comments, authentication
 * profiles, the integration cards, and the admin dashboard. Reviewing those
 * screens, or a change to them, needs a populated instance.
 *
 * Local development only: it writes directly to the SQLite file and never talks
 * to a deployed environment.
 *
 *   npm run seed:demo               # add demo data
 *   npm run seed:demo -- --reset    # remove previous demo data first
 */
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data");
const DB_PATH = path.join(DATA_DIR, "qa.sqlite");
const RUN_ARTIFACT_DIR = path.join(DATA_DIR, "artifacts", "runs");
const DEMO_TAG = "seed-demo";

if (!fs.existsSync(DB_PATH)) {
  console.error(`No database at ${DB_PATH}. Start the server once to create it.`);
  process.exit(1);
}

const db = new DatabaseSync(DB_PATH);
const id = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
const iso = (offsetMinutes: number) => new Date(Date.now() - offsetMinutes * 60_000).toISOString();

function reset() {
  // Demo repro runs are recognised by their summary marker so real data is left alone.
  const runs = db.prepare(`SELECT id FROM repro_runs WHERE summary LIKE ?`).all(`%[${DEMO_TAG}]%`) as {
    id: string;
  }[];
  for (const run of runs) {
    db.prepare(`DELETE FROM artifacts WHERE repro_run_id = ?`).run(run.id);
    db.prepare(`DELETE FROM repro_runs WHERE id = ?`).run(run.id);
  }
  db.prepare(`UPDATE findings SET last_repro_run_id = NULL, active_repro_script_artifact_id = NULL`).run();
  db.prepare(`DELETE FROM artifacts WHERE kind = 'repro_script' AND filename = 'repro.spec.ts'`).run();
  db.prepare(`DELETE FROM auth_profiles WHERE name LIKE ?`).run("Demo %");
  db.prepare(`DELETE FROM findings WHERE title LIKE ?`).run("%`%");
  db.prepare(`DELETE FROM tenant_memberships WHERE email LIKE ?`).run("%@example.com");
  console.log(`reset: removed ${runs.length} demo repro runs and demo auth profiles`);
}

/** A tiny but valid WebM so the player has something real to load. */
function writeVideo(runId: string): { file: string; bytes: number } {
  fs.mkdirSync(RUN_ARTIFACT_DIR, { recursive: true });
  const source = [
    "/home/pi/sn/agent-c-chrome-mcp-native-screencast-20260703-125602.webm",
    "/home/pi/sn/syncly-chrome-mcp-demo.webm",
  ].find((candidate) => fs.existsSync(candidate));
  const target = path.join(RUN_ARTIFACT_DIR, `${runId}-recording.webm`);
  if (source) {
    fs.copyFileSync(source, target);
  } else {
    // Header-only placeholder: enough for the artifact row, not for playback.
    fs.writeFileSync(target, Buffer.from("1a45dfa3", "hex"));
  }
  return { file: target, bytes: fs.statSync(target).size };
}

function addArtifact(input: {
  findingId?: string;
  runId?: string;
  kind: string;
  filename: string;
  mime: string | null;
  bytes: number;
  storagePath: string;
}) {
  const artifactId = id("artifact");
  db.prepare(
    `INSERT INTO artifacts (id, finding_id, repro_run_id, kind, filename, mime_type, size_bytes, storage_path, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    artifactId,
    input.findingId ?? null,
    input.runId ?? null,
    input.kind,
    input.filename,
    input.mime,
    input.bytes,
    input.storagePath,
    iso(0),
  );
  return artifactId;
}

function writeJsonArtifact(runId: string, kind: string, filename: string, value: unknown) {
  fs.mkdirSync(RUN_ARTIFACT_DIR, { recursive: true });
  const target = path.join(RUN_ARTIFACT_DIR, `${runId}-${filename}`);
  fs.writeFileSync(target, JSON.stringify(value, null, 2));
  addArtifact({
    runId,
    kind,
    filename,
    mime: "application/json",
    bytes: fs.statSync(target).size,
    storagePath: target,
  });
}

/**
 * The list column reads the run named by `findings.last_repro_run_id`, so each
 * finding gets a designated newest run whose state is passed in. Without a
 * spread of those states every row reads "No test attached".
 */
type LatestReproState = { outcome: string | null; status: string };

function seedReproHistory(findingId: string, steps: string[], latest: LatestReproState, recencyMinutes = 30) {
  // Older runs give the history list something to show; the newest one decides
  // what the findings list reports for this finding.
  const shapes = [
    { ...latest, minutesAgo: recencyMinutes, withVideo: latest.status === "finished" },
    { outcome: "not_reproduced", status: "finished", minutesAgo: recencyMinutes + 150, withVideo: true },
    { outcome: "failed_to_run", status: "finished", minutesAgo: recencyMinutes + 1410, withVideo: false },
  ] as const;

  let latestRunId = "";
  for (const shape of shapes) {
    const runId = id("run");
    if (latestRunId === "") latestRunId = runId;
    db.prepare(
      `INSERT INTO repro_runs (id, finding_id, queued_at, runner_started_at, started_at, finished_at,
        outcome, summary, exit_code, error, created_artifacts, runner_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?)`,
    ).run(
      runId,
      findingId,
      iso(shape.minutesAgo + 2),
      iso(shape.minutesAgo + 1),
      iso(shape.minutesAgo),
      shape.status === "finished" ? iso(shape.minutesAgo - 1) : null,
      shape.outcome,
      `[${DEMO_TAG}] ${
        shape.outcome === "reproduced"
          ? "Reproduced on the first attempt; `save()` resolved after the modal opened."
          : shape.outcome === "not_reproduced"
            ? "Could not reproduce; the flow completed normally."
            : shape.outcome === "failed_to_run"
              ? "Runner could not reach the target; `net::ERR_CONNECTION_REFUSED` on `/login`."
              : "Replaying the recorded steps."
      }`,
      shape.outcome === "failed_to_run" ? 1 : 0,
      shape.outcome === "failed_to_run" ? "net::ERR_CONNECTION_REFUSED" : null,
      shape.status,
    );

    if (shape.withVideo) {
      const video = writeVideo(runId);
      addArtifact({
        runId,
        kind: "video",
        filename: "recording.webm",
        mime: "video/webm",
        bytes: video.bytes,
        storagePath: video.file,
      });
      // Timestamps let each step be jumped to in the player. The reader expects
      // a versioned envelope and 1-based indices starting at 1.
      writeJsonArtifact(runId, "repro_step_timing", "repro-step-timing.json", {
        version: 1,
        steps: steps.map((_step, index) => ({ index: index + 1, startMs: index * 2600 })),
      });
      writeJsonArtifact(runId, "console_log", "console.json", [
        { level: "warning", text: "Deprecated lifecycle hook used", timestamp: iso(shape.minutesAgo) },
        { level: "error", text: "Uncaught TypeError: cannot read properties of null", timestamp: iso(shape.minutesAgo) },
      ]);
    }
  }

  db.prepare(`UPDATE findings SET last_repro_run_id = ? WHERE id = ?`).run(latestRunId, findingId);
  return latestRunId;
}

/** Attaches a repro script so the list can report "not run" rather than "no test". */
function attachReproScript(findingId: string) {
  fs.mkdirSync(RUN_ARTIFACT_DIR, { recursive: true });
  const target = path.join(RUN_ARTIFACT_DIR, `${findingId}-repro.spec.ts`);
  fs.writeFileSync(
    target,
    ['import { test } from "@playwright/test";', "", 'test("repro", async ({ page }) => {', '  await page.goto("/");', "});", ""].join("\n"),
  );
  const artifactId = addArtifact({
    findingId,
    kind: "repro_script",
    filename: "repro.spec.ts",
    mime: "text/plain",
    bytes: fs.statSync(target).size,
    storagePath: target,
  });
  db.prepare(`UPDATE findings SET active_repro_script_artifact_id = ? WHERE id = ?`).run(artifactId, findingId);
}

function seedActivity(findingId: string, statusFrom: string, statusTo: string) {
  const entries = [
    {
      kind: "comment",
      actorName: "Dana Whitfield",
      body: "Reproduced on staging too. The modal mounts before the save response resolves.",
      from: null,
      to: null,
      minutesAgo: 240,
    },
    {
      kind: "status_changed",
      actorName: "Dana Whitfield",
      body: null,
      from: statusFrom,
      to: statusTo,
      minutesAgo: 200,
    },
    {
      kind: "comment",
      actorName: "Ravi Anand",
      body: "Picked this up. The fix is to await the mutation before opening the dialog.",
      from: null,
      to: null,
      minutesAgo: 90,
    },
    {
      kind: "assignee_changed",
      actorName: "Ravi Anand",
      body: null,
      from: null,
      to: "ravi@example.com",
      minutesAgo: 85,
    },
  ];
  for (const entry of entries) {
    db.prepare(
      `INSERT INTO finding_activity (id, finding_id, kind, actor_type, actor_id, actor_name, from_value, to_value, body, dedupe_key, created_at)
       VALUES (?, ?, ?, 'user', ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id("activity"),
      findingId,
      entry.kind,
      entry.actorName.toLowerCase().replace(/\s+/g, "."),
      entry.actorName,
      entry.from,
      entry.to,
      entry.body,
      id("dedupe"),
      iso(entry.minutesAgo),
    );
  }
}

function seedMembers() {
  // Assignee pickers and the team view read tenant memberships, so an empty
  // table leaves both with nothing to choose from.
  const members = [
    { email: "dana.whitfield@example.com", role: "owner" },
    { email: "ravi.anand@example.com", role: "admin" },
    { email: "mei.tanaka@example.com", role: "reviewer" },
    { email: "sam.okonkwo@example.com", role: "reviewer" },
    { email: "priya.raman@example.com", role: "read_only" },
  ];
  for (const member of members) {
    db.prepare(
      `INSERT OR REPLACE INTO tenant_memberships (email, role, created_at, updated_at) VALUES (?, ?, ?, ?)`,
    ).run(member.email, member.role, iso(20_000), iso(500));
  }
  return members;
}

/**
 * Findings whose text exercises inline code. Titles, repro steps, description
 * lines, and run summaries all render backticked spans, and nothing in the
 * ingested data happens to contain any, so that formatting goes unreviewed.
 */
function seedInlineCodeFindings(assignees: string[]) {
  const rows = [
    {
      title: "`POST /api/findings` rejects a valid `metadata` payload",
      description:
        "What happened:\nPosting a payload with `reproSteps` set returns `400`.\n\n" +
        "Expected behavior:\nThe request is accepted and returns `201`.\n\n" +
        "Actual behavior:\nThe API reports `metadata.reproSteps is required`.\n\n" +
        "User impact:\nAgents cannot file findings.\n\n" +
        "Evidence:\nSee the attached `console.json`.",
      steps: [
        "Run `curl -X POST /api/findings -F metadata=@payload.json`",
        "Inspect the `error` field in the response",
        "Compare against `metadataSchema` from `/api/findings/schema`",
      ],
      severity: 8.2,
      tags: ["api", "ingestion"],
    },
    {
      title: "`useReproPlayer` leaks a listener when `videoRef` changes",
      description:
        "What happened:\nThe `timeupdate` handler is registered twice.\n\n" +
        "Expected behavior:\nThe previous listener is removed in the cleanup.\n\n" +
        "Actual behavior:\n`removeEventListener` is called with a new closure.\n\n" +
        "User impact:\nScrubbing gets slower the longer the page is open.\n\n" +
        "Evidence:\nHeap snapshot attached.",
      steps: [
        "Open a finding with a recording",
        "Switch evidence with the `[` and `]` keys ten times",
        "Observe listener count in `getEventListeners(video)`",
      ],
      severity: 5.4,
      tags: ["web", "performance"],
    },
  ];

  const startNumber =
    (db.prepare(`SELECT COALESCE(MAX(public_number), 0) AS max FROM findings`).get() as { max: number })
      .max + 1;

  rows.forEach((row, index) => {
    const findingId = id("finding");
    db.prepare(
      `INSERT INTO findings (id, public_number, title, description, analysis, analysis_confidence, url,
         severity, status, assignee_email, repro_steps, tags, agent_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'medium', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      findingId,
      startNumber + index,
      row.title,
      row.description,
      "Checks performed: traced the request through `parseFindingFieldUpdates`. Likely explanation: unverified.",
      "https://app.example.com/settings/profile",
      row.severity,
      index === 0 ? "open" : "in_progress",
      assignees[index % assignees.length] ?? null,
      JSON.stringify(row.steps),
      JSON.stringify(row.tags),
      "codex-cli",
      iso(300 + index * 60),
      iso(120 + index * 60),
    );
    seedReproHistory(findingId, row.steps, { outcome: index === 0 ? "reproduced" : "not_reproduced", status: "finished" });
    attachReproScript(findingId);
    seedActivity(findingId, "needs_review", "in_progress");
  });
  return rows.length;
}

function seedAuthProfiles() {
  const profiles = [
    { name: "Demo admin session", status: "ready", error: null, validatedMinutesAgo: 45 },
    { name: "Demo read-only session", status: "ready", error: null, validatedMinutesAgo: 600 },
    {
      name: "Demo expired session",
      status: "expired",
      error: "Verification page redirected to the login form.",
      validatedMinutesAgo: 4320,
    },
    {
      name: "Demo invalid session",
      status: "invalid",
      error: "Stored cookies were rejected by the application.",
      validatedMinutesAgo: 8640,
    },
  ];
  for (const profile of profiles) {
    db.prepare(
      `INSERT INTO auth_profiles (id, name, login_url, verify_url, status, last_validated_at, error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id("auth"),
      profile.name,
      "https://app.example.com/login",
      "https://app.example.com/settings/profile",
      profile.status,
      iso(profile.validatedMinutesAgo),
      profile.error,
      iso(10_000),
      iso(profile.validatedMinutesAgo),
    );
  }
}

function seedIntegrations() {
  // Connected-looking values so the Slack, Linear, and GitHub cards render their
  // connected state. The tokens are obvious placeholders and reach nothing.
  db.prepare(
    `UPDATE settings SET
       app_base_url = ?,
       linear_api_key = ?, linear_oauth_tokens = ?, linear_team_id = ?, linear_team_name = ?,
       linear_workspace_id = ?, linear_workspace_name = ?, auto_create_linear_issues = 1,
       github_token = ?, github_installation_id = ?, github_repository_id = ?,
       github_repository = ?, github_account = ?, auto_create_github_issues = 1,
       slack_access_token = ?, slack_team_id = ?, slack_team_name = ?,
       slack_channel_id = ?, slack_channel_name = ?
     WHERE id = 1`,
  ).run(
    "https://app.example.com",
    "lin_api_demo_placeholder",
    JSON.stringify({ accessToken: "lin_oauth_demo_placeholder", createdAt: new Date().toISOString() }),
    "team_demo",
    "Quality",
    "ws_demo",
    "Example Corp",
    "ghp_demo_placeholder",
    424242,
    987654,
    "example-corp/web",
    "example-corp",
    "xoxb-demo-placeholder",
    "T0DEMO",
    "Example Corp",
    "C0DEMO",
    "#bugspray",
  );
}

function seedOperationalHistory() {
  const tools = ["submit_finding", "list_findings", "run_repro", "validate_repro_script", "get_finding"];
  const statuses = ["success", "success", "success", "error", "success"];
  for (let index = 0; index < 24; index += 1) {
    db.prepare(
      `INSERT INTO mcp_activity (id, tool_name, status, duration_ms, service_token_name, client_name, client_version, agent_name, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id("mcp"),
      tools[index % tools.length],
      statuses[index % statuses.length],
      120 + ((index * 37) % 900),
      "demo-agent-token",
      index % 2 === 0 ? "codex-cli" : "claude-code",
      "1.4.0",
      index % 3 === 0 ? "claude-agent" : "codex-cli",
      iso(index * 17),
    );
  }

  const outcomes = ["success", "success", "success", "schema_error", "upload_error"];
  for (let index = 0; index < 15; index += 1) {
    db.prepare(
      `INSERT INTO ingestion_events (id, created_at, outcome, agent_name, source_run_id, finding_id, error, details, metadata_title, metadata_fields, artifact_count)
       VALUES (?, ?, ?, ?, ?, NULL, ?, '[]', ?, '[]', ?)`,
    ).run(
      id("ingest"),
      iso(index * 41),
      outcomes[index % outcomes.length],
      index % 2 === 0 ? "codex-cli" : "qa-bot",
      `run-${1000 + index}`,
      outcomes[index % outcomes.length] === "success" ? null : "metadata.reproSteps is required",
      `Sweep finding ${index + 1}: \`GET /api/records\` returned \`500\``,
      index % 3,
    );
  }
}

function main() {
  if (process.argv.includes("--reset")) {
    reset();
  }

  const findings = db
    .prepare(
      `SELECT id, status, repro_steps FROM findings WHERE archived_at IS NULL ORDER BY created_at DESC`,
    )
    .all() as { id: string; status: string; repro_steps: string }[];

  if (findings.length === 0) {
    console.error("No findings to attach demo data to. Ingest some findings first.");
    process.exit(1);
  }

  // Every state the last-result column can report, so the list shows the full
  // range rather than one value repeated down the page. The two trailing cases
  // carry no finished run: one has a script and has never been run, the other
  // has no test at all.
  const latestStates: (LatestReproState | "script-only" | "nothing")[] = [
    { outcome: "reproduced", status: "finished" },
    { outcome: "not_reproduced", status: "finished" },
    { outcome: "inconclusive", status: "finished" },
    { outcome: "failed_to_run", status: "finished" },
    { outcome: "cancelled", status: "finished" },
    { outcome: null, status: "running" },
    { outcome: null, status: "queued" },
    "script-only",
    "nothing",
  ];

  for (const [index, finding] of findings.entries()) {
    // Time the finding's own steps: a timing per step the UI does not list would
    // put a marker on the scrubber with nothing to jump to.
    let steps: string[] = [];
    try {
      const parsed: unknown = JSON.parse(finding.repro_steps);
      steps = Array.isArray(parsed) ? parsed.filter((step): step is string => typeof step === "string") : [];
    } catch {
      steps = [];
    }
    if (steps.length === 0) continue;

    const state = latestStates[index % latestStates.length];
    if (state === "nothing") {
      // Left bare so the column reports that no test is attached.
    } else if (state === "script-only") {
      attachReproScript(finding.id);
    } else {
      seedReproHistory(finding.id, steps, state, 25 + index * 137);
      attachReproScript(finding.id);
    }

    if (index < 3) {
      seedActivity(finding.id, finding.status, index % 2 === 0 ? "in_progress" : "fixed");
    }
  }

  const members = seedMembers();
  const assignees = members.filter(({ role }) => role !== "read_only").map(({ email }) => email);
  for (const [index, finding] of findings.entries()) {
    if (index % 2 === 0) {
      db.prepare(`UPDATE findings SET assignee_email = ? WHERE id = ?`).run(
        assignees[index % assignees.length],
        finding.id,
      );
    }
  }
  const inlineCodeFindings = seedInlineCodeFindings(assignees);

  seedAuthProfiles();
  seedIntegrations();
  seedOperationalHistory();

  console.log(
    `seeded: repro history on ${findings.length} findings, activity on ${Math.min(3, findings.length)}, ` +
      `${members.length} members, ${inlineCodeFindings} inline-code findings, 4 auth profiles, ` +
      `Slack/Linear/GitHub integrations, 24 MCP calls, 15 ingestion events`,
  );
}

main();
