import type {
  Artifact,
  ArtifactKind,
  ConsoleLogEntry,
  Finding,
  FindingDetail,
  FindingStatus,
  GitHubIssueLink,
  IngestionEvent,
  IngestionOutcome,
  IngestionStats,
  LinearIssueLink,
  NetworkLogEntry,
  ReproOutcome,
  ReproRun,
  Settings,
  SubmissionSkill
} from "../../shared/types.js";
import { issueDescription } from "../../shared/issues.js";
import { DESCRIPTION_SECTION_LABELS } from "../../shared/descriptions.js";
import express from "express";
import multer from "multer";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import { escapeLikePattern } from "./utils.js";
import { badRequest, parseFindingMetadata, validateTags } from "./validation.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "../../..");
const DATA_DIR = process.env.QA_SUITE_DATA_DIR
  ? path.resolve(process.env.QA_SUITE_DATA_DIR)
  : path.join(ROOT_DIR, "data");
const TMP_DIR = path.join(DATA_DIR, "tmp");
const FINDING_ARTIFACT_DIR = path.join(DATA_DIR, "artifacts", "findings");
const RUN_ARTIFACT_DIR = path.join(DATA_DIR, "artifacts", "runs");
const DB_PATH = path.join(DATA_DIR, "qa.sqlite");
const PORT = Number(process.env.PORT || 3737);
const HOST = process.env.HOST || "127.0.0.1";
const LINEAR_API_URL = "https://api.linear.app/graphql";
const GITHUB_API_URL = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "");
const GITHUB_API_VERSION = "2026-03-10";
const MAX_REPRO_TIMEOUT_SECONDS = 600;
const CONDENSED_VIDEO_FILTER = "mpdecimate=max=14:hi=0:lo=0:frac=0,setpts=N/FRAME_RATE/TB";
const CONDENSED_VIDEO_TIMEOUT_MS = 90_000;
const SUBMISSION_SKILL_PATH = path.join(
  process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : path.join(os.homedir(), ".codex"),
  "skills",
  "agent-qa-suite",
  "SKILL.md"
);
const MAX_SUBMISSION_SKILL_BYTES = 256 * 1024;

const statuses = new Set<FindingStatus>([
  "open",
  "addressed",
  "dismissed",
  "duplicate",
  "needs_review"
]);
const outcomes = new Set<ReproOutcome>([
  "reproduced",
  "not_reproduced",
  "inconclusive",
  "failed_to_run"
]);

const uploadRules: Record<
  string,
  { kind: ArtifactKind; maxBytes: number; mimes?: string[]; extensions?: string[]; subdir?: string }
> = {
  video: { kind: "video", maxBytes: 500 * 1024 * 1024, mimes: ["video/webm", "video/mp4"], extensions: [".webm", ".mp4"] },
  trace: {
    kind: "trace",
    maxBytes: 200 * 1024 * 1024,
    mimes: ["application/zip", "application/x-zip-compressed"],
    extensions: [".zip"]
  },
  screenshot: {
    kind: "screenshot",
    maxBytes: 25 * 1024 * 1024,
    mimes: ["image/png", "image/jpeg", "image/webp"],
    subdir: "screenshots"
  },
  consoleLog: {
    kind: "console_log",
    maxBytes: 25 * 1024 * 1024,
    mimes: ["application/json", "text/json", "text/plain"]
  },
  networkLog: {
    kind: "network_log",
    maxBytes: 25 * 1024 * 1024,
    mimes: ["application/json", "text/json", "text/plain"]
  },
  reproScript: {
    kind: "repro_script",
    maxBytes: 2 * 1024 * 1024,
    extensions: [".ts", ".js", ".mjs"]
  }
};

function ingestionGuide() {
  return {
    endpoint: "POST /api/findings",
    contentType: "multipart/form-data",
    requiredFields: {
      metadata: "JSON string matching metadataSchema"
    },
    metadataSchema: {
      title: "string, required, non-empty",
      description: `string, required, with sections: ${DESCRIPTION_SECTION_LABELS.map((label) => `${label}:`).join(", ")}`,
      url: "string, required, absolute http or https URL for the page where the bug occurred",
      severity: "number, required, 1.0 through 10.0",
      reproSteps: "string[], required, at least one non-empty step",
      tags: "string[], optional, up to 10 unique non-empty tags of 32 characters or fewer",
      agentName: "string | null, optional",
      sourceRunId: "string | null, optional",
      appBaseUrl: "string | null, optional"
    },
    fileFields: Object.fromEntries(
      Object.entries(uploadRules).map(([field, rule]) => [
        field,
        {
          kind: rule.kind,
          maxBytes: rule.maxBytes,
          acceptedMimeTypes: rule.mimes || null,
          acceptedExtensions: rule.extensions || null,
          multiple: field === "screenshot"
        }
      ])
    ),
    exampleMetadata: {
      title: "[Settings] Save button opens blank modal",
      description:
        "What happened:\nClicking Save opens a blank confirmation modal.\n\nExpected behavior:\nThe modal explains the save result and offers actions.\n\nActual behavior:\nThe modal body is empty.\n\nUser impact:\nUsers cannot tell whether their profile was saved.\n\nEvidence:\nSee the attached video and console log.",
      url: "http://localhost:3000/settings/profile",
      severity: 7.5,
      reproSteps: ["Open /settings/profile", "Change Display Name", "Click Save", "Observe blank modal"],
      tags: ["settings", "modal", "save"],
      agentName: "codex-cli",
      sourceRunId: "qa-run-001",
      appBaseUrl: "http://localhost:3000"
    },
    derivedArtifacts: {
      condensed_video:
        "When enabled in Settings and ffmpeg is available, uploaded video files also get a condensed WebM artifact with exact duplicate frames thinned, keeping a small static-frame buffer."
    },
    exampleCurl:
      "curl -X POST http://localhost:3737/api/findings -F 'metadata={\"title\":\"[Settings] Save button opens blank modal\",\"description\":\"What happened:\\nClicking Save opens a blank confirmation modal.\\n\\nExpected behavior:\\nThe modal explains the save result and offers actions.\\n\\nActual behavior:\\nThe modal body is empty.\\n\\nUser impact:\\nUsers cannot tell whether their profile was saved.\\n\\nEvidence:\\nSee the attached video.\",\"url\":\"http://localhost:3000/settings/profile\",\"severity\":7.5,\"reproSteps\":[\"Open /settings/profile\",\"Click Save\",\"Observe blank modal\"],\"tags\":[\"settings\",\"modal\"],\"agentName\":\"codex-cli\"}' -F video=@./bug-video.webm"
  };
}

for (const dir of [DATA_DIR, TMP_DIR, FINDING_ARTIFACT_DIR, RUN_ARTIFACT_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS findings (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    url TEXT,
    severity REAL NOT NULL CHECK (severity >= 1.0 AND severity <= 10.0),
    status TEXT NOT NULL,
    false_positive_feedback TEXT,
    repro_steps TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    agent_name TEXT,
    source_run_id TEXT,
    app_base_url TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_repro_run_id TEXT
  );

  CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    finding_id TEXT,
    repro_run_id TEXT,
    kind TEXT NOT NULL,
    filename TEXT NOT NULL,
    mime_type TEXT,
    size_bytes INTEGER NOT NULL,
    storage_path TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (finding_id) REFERENCES findings(id) ON DELETE CASCADE,
    FOREIGN KEY (repro_run_id) REFERENCES repro_runs(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS repro_runs (
    id TEXT PRIMARY KEY,
    finding_id TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    outcome TEXT,
    summary TEXT,
    exit_code INTEGER,
    error TEXT,
    created_artifacts TEXT NOT NULL DEFAULT '[]',
    FOREIGN KEY (finding_id) REFERENCES findings(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    app_base_url TEXT NOT NULL DEFAULT '',
    trusted_repro_execution INTEGER NOT NULL DEFAULT 1,
    condense_videos INTEGER NOT NULL DEFAULT 1,
    repro_timeout_seconds INTEGER NOT NULL DEFAULT 120,
    linear_api_key TEXT,
    linear_team_id TEXT NOT NULL DEFAULT '',
    github_token TEXT,
    github_repository TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS ingestion_events (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    outcome TEXT NOT NULL,
    agent_name TEXT,
    source_run_id TEXT,
    finding_id TEXT,
    error TEXT,
    details TEXT NOT NULL DEFAULT '[]',
    metadata_title TEXT,
    metadata_fields TEXT NOT NULL DEFAULT '[]',
    artifact_count INTEGER NOT NULL DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS findings_status_idx ON findings(status);
  CREATE INDEX IF NOT EXISTS findings_created_at_idx ON findings(created_at);
  CREATE INDEX IF NOT EXISTS findings_severity_idx ON findings(severity);
  CREATE INDEX IF NOT EXISTS artifacts_finding_id_idx ON artifacts(finding_id);
  CREATE INDEX IF NOT EXISTS artifacts_repro_run_id_idx ON artifacts(repro_run_id);
  CREATE INDEX IF NOT EXISTS repro_runs_finding_id_idx ON repro_runs(finding_id);
  CREATE INDEX IF NOT EXISTS ingestion_events_created_at_idx ON ingestion_events(created_at);
  CREATE INDEX IF NOT EXISTS ingestion_events_outcome_idx ON ingestion_events(outcome);
`);

function ensureColumn(table: string, column: string, definition: string) {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!rows.some((row) => row.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

ensureColumn("findings", "linear_issue_id", "TEXT");
ensureColumn("findings", "linear_issue_identifier", "TEXT");
ensureColumn("findings", "linear_issue_url", "TEXT");
ensureColumn("findings", "github_issue_number", "INTEGER");
ensureColumn("findings", "github_issue_url", "TEXT");
ensureColumn("findings", "tags", "TEXT NOT NULL DEFAULT '[]'");
ensureColumn("findings", "false_positive_feedback", "TEXT");
ensureColumn("settings", "linear_api_key", "TEXT");
ensureColumn("settings", "linear_team_id", "TEXT NOT NULL DEFAULT ''");
ensureColumn("settings", "condense_videos", "INTEGER NOT NULL DEFAULT 1");
ensureColumn("settings", "github_token", "TEXT");
ensureColumn("settings", "github_repository", "TEXT NOT NULL DEFAULT ''");
db.prepare("INSERT OR IGNORE INTO settings (id) VALUES (1)").run();
for (const filename of [DB_PATH, `${DB_PATH}-shm`, `${DB_PATH}-wal`]) {
  if (fs.existsSync(filename)) fs.chmodSync(filename, 0o600);
}

function nowIso() {
  return new Date().toISOString();
}

function makeId(prefix: string) {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string" || value.length === 0) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function asFinding(row: Record<string, unknown>): Finding {
  return {
    id: String(row.id),
    title: String(row.title),
    description: String(row.description),
    url: row.url ? String(row.url) : null,
    severity: Number(row.severity),
    status: String(row.status) as FindingStatus,
    falsePositiveFeedback: row.false_positive_feedback ? String(row.false_positive_feedback) : null,
    reproSteps: parseJson<string[]>(row.repro_steps, []),
    tags: parseJson<string[]>(row.tags, []),
    agentName: row.agent_name ? String(row.agent_name) : null,
    sourceRunId: row.source_run_id ? String(row.source_run_id) : null,
    appBaseUrl: row.app_base_url ? String(row.app_base_url) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    lastReproRunId: row.last_repro_run_id ? String(row.last_repro_run_id) : null,
    linearIssueId: row.linear_issue_id ? String(row.linear_issue_id) : null,
    linearIssueIdentifier: row.linear_issue_identifier ? String(row.linear_issue_identifier) : null,
    linearIssueUrl: row.linear_issue_url ? String(row.linear_issue_url) : null,
    githubIssueNumber: row.github_issue_number === null || row.github_issue_number === undefined ? null : Number(row.github_issue_number),
    githubIssueUrl: row.github_issue_url ? String(row.github_issue_url) : null,
    latestOutcome: row.latest_outcome ? (String(row.latest_outcome) as ReproOutcome) : null,
    artifactCount: row.artifact_count === undefined ? undefined : Number(row.artifact_count),
    hasReproScript: row.has_repro_script === undefined ? undefined : Number(row.has_repro_script) === 1
  };
}

function asArtifact(row: Record<string, unknown>): Artifact {
  const id = String(row.id);
  return {
    id,
    findingId: row.finding_id ? String(row.finding_id) : null,
    reproRunId: row.repro_run_id ? String(row.repro_run_id) : null,
    kind: String(row.kind) as ArtifactKind,
    filename: String(row.filename),
    mimeType: row.mime_type ? String(row.mime_type) : null,
    sizeBytes: Number(row.size_bytes),
    storagePath: String(row.storage_path),
    createdAt: String(row.created_at),
    url: `/api/artifacts/${id}`
  };
}

function asReproRun(row: Record<string, unknown>): ReproRun {
  return {
    id: String(row.id),
    findingId: String(row.finding_id),
    startedAt: String(row.started_at),
    finishedAt: row.finished_at ? String(row.finished_at) : null,
    outcome: row.outcome ? (String(row.outcome) as ReproOutcome) : null,
    summary: row.summary ? String(row.summary) : null,
    exitCode: row.exit_code === null || row.exit_code === undefined ? null : Number(row.exit_code),
    error: row.error ? String(row.error) : null,
    createdArtifacts: parseJson<string[]>(row.created_artifacts, [])
  };
}

function asIngestionEvent(row: Record<string, unknown>): IngestionEvent {
  return {
    id: String(row.id),
    createdAt: String(row.created_at),
    outcome: String(row.outcome) as IngestionOutcome,
    agentName: row.agent_name ? String(row.agent_name) : null,
    sourceRunId: row.source_run_id ? String(row.source_run_id) : null,
    findingId: row.finding_id ? String(row.finding_id) : null,
    error: row.error ? String(row.error) : null,
    details: parseJson<string[]>(row.details, []),
    metadataTitle: row.metadata_title ? String(row.metadata_title) : null,
    metadataFields: parseJson<string[]>(row.metadata_fields, []),
    artifactCount: Number(row.artifact_count || 0)
  };
}

function logIngestionEvent(input: {
  outcome: IngestionOutcome;
  agentName?: string | null;
  sourceRunId?: string | null;
  findingId?: string | null;
  error?: string | null;
  details?: string[];
  metadataTitle?: string | null;
  metadataFields?: string[];
  artifactCount?: number;
}) {
  db.prepare(
    `INSERT INTO ingestion_events
      (id, created_at, outcome, agent_name, source_run_id, finding_id, error, details,
       metadata_title, metadata_fields, artifact_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    makeId("ingest"),
    nowIso(),
    input.outcome,
    input.agentName || null,
    input.sourceRunId || null,
    input.findingId || null,
    input.error || null,
    JSON.stringify(input.details || []),
    input.metadataTitle || null,
    JSON.stringify(input.metadataFields || []),
    input.artifactCount || 0
  );
}

function tryLogIngestionEvent(input: Parameters<typeof logIngestionEvent>[0]) {
  try {
    logIngestionEvent(input);
  } catch (error) {
    console.error("Failed to log ingestion event", error);
  }
}

function getFinding(id: string) {
  const row = db.prepare("SELECT * FROM findings WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  return row ? asFinding(row) : null;
}

function findingPublicUrl(req: express.Request, findingId: string) {
  const configuredBase = process.env.QA_SUITE_PUBLIC_URL?.trim().replace(/\/$/, "");
  const base = configuredBase || `${req.protocol}://${req.get("host")}`;
  return `${base}/findings/${findingId}`;
}

async function createLinearIssue(finding: Finding, bugsprayUrl: string): Promise<LinearIssueLink> {
  const row = db.prepare("SELECT linear_api_key, linear_team_id FROM settings WHERE id = 1").get() as Record<string, unknown>;
  const apiKey = String(row.linear_api_key || "").trim();
  const teamId = String(row.linear_team_id || "").trim();
  if (!apiKey || !teamId) {
    throw badRequest("Linear is not configured. Add an API key and team ID in Settings.");
  }

  const response = await fetch(LINEAR_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: apiKey
    },
    body: JSON.stringify({
      query: `
        mutation CreateIssue($input: IssueCreateInput!) {
          issueCreate(input: $input) {
            success
            issue { id identifier url }
          }
        }
      `,
      variables: {
        input: {
          teamId,
          title: finding.title,
          description: issueDescription(finding, bugsprayUrl)
        }
      }
    }),
    signal: AbortSignal.timeout(15_000)
  });
  const body = (await response.json().catch(() => null)) as
    | { data?: { issueCreate?: { success?: boolean; issue?: LinearIssueLink } }; errors?: Array<{ message?: string }> }
    | null;
  if (!response.ok) throw Object.assign(new Error(`Linear request failed with HTTP ${response.status}.`), { status: 502 });
  if (body?.errors?.length) {
    throw Object.assign(new Error(`Linear rejected the issue: ${body.errors.map((error) => error.message).filter(Boolean).join("; ")}`), {
      status: 502
    });
  }
  const issue = body?.data?.issueCreate?.issue;
  if (!body?.data?.issueCreate?.success || !issue?.url) {
    throw Object.assign(new Error("Linear did not return a created issue."), { status: 502 });
  }
  return issue;
}

async function createGitHubIssue(finding: Finding, bugsprayUrl: string): Promise<GitHubIssueLink> {
  const row = db.prepare("SELECT github_token, github_repository FROM settings WHERE id = 1").get() as Record<string, unknown>;
  const token = String(row.github_token || "").trim();
  const repository = String(row.github_repository || "").trim();
  if (!token || !repository) {
    throw badRequest("GitHub is not configured. Add a token and repository in Settings.");
  }

  const response = await fetch(`${GITHUB_API_URL}/repos/${repository}/issues`, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": GITHUB_API_VERSION
    },
    body: JSON.stringify({ title: finding.title, body: issueDescription(finding, bugsprayUrl) }),
    signal: AbortSignal.timeout(15_000)
  });
  const body = (await response.json().catch(() => null)) as
    | { number?: number; html_url?: string; message?: string }
    | null;
  if (!response.ok) {
    const detail = body?.message ? `: ${body.message}` : ` with HTTP ${response.status}`;
    throw Object.assign(new Error(`GitHub rejected the issue${detail}.`), { status: 502 });
  }
  if (!Number.isInteger(body?.number) || !body?.html_url) {
    throw Object.assign(new Error("GitHub did not return a created issue."), { status: 502 });
  }
  return { number: body.number!, url: body.html_url };
}

function getSettings(): Settings {
  const row = db.prepare("SELECT * FROM settings WHERE id = 1").get() as Record<string, unknown>;
  return {
    appBaseUrl: String(row.app_base_url || ""),
    trustedReproExecution: Number(row.trusted_repro_execution) === 1,
    condenseVideos: Number(row.condense_videos) === 1,
    reproTimeoutSeconds: Number(row.repro_timeout_seconds || 120),
    linearApiKeyConfigured: Boolean(row.linear_api_key),
    linearTeamId: String(row.linear_team_id || ""),
    githubTokenConfigured: Boolean(row.github_token),
    githubRepository: String(row.github_repository || "")
  };
}

function getSubmissionSkill(): SubmissionSkill {
  return {
    path: SUBMISSION_SKILL_PATH,
    markdown: fs.readFileSync(SUBMISSION_SKILL_PATH, "utf8")
  };
}

function sanitizeFilename(filename: string) {
  const base = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
  return base || "artifact";
}

function uniquePath(dir: string, filename: string) {
  const parsed = path.parse(filename);
  let candidate = filename;
  let index = 2;
  while (fs.existsSync(path.join(dir, candidate))) {
    candidate = `${parsed.name}-${index}${parsed.ext}`;
    index += 1;
  }
  return path.join(dir, candidate);
}

function toStoragePath(filePath: string) {
  return path.relative(ROOT_DIR, filePath).split(path.sep).join("/");
}

function resolveStoragePath(storagePath: string) {
  const fullPath = path.resolve(ROOT_DIR, storagePath);
  const dataRoot = path.resolve(DATA_DIR);
  if (fullPath !== dataRoot && !fullPath.startsWith(`${dataRoot}${path.sep}`)) {
    throw new Error("Artifact path is outside data directory.");
  }
  return fullPath;
}

function validateUploadedFile(field: string, file: Express.Multer.File) {
  const rule = uploadRules[field];
  if (!rule) throw badRequest(`Unsupported upload field: ${field}`);
  if (file.size > rule.maxBytes) throw badRequest(`${field} exceeds its size limit.`);
  const ext = path.extname(file.originalname).toLowerCase();
  const mimeAllowed = !rule.mimes || rule.mimes.includes(file.mimetype);
  const extAllowed = !rule.extensions || rule.extensions.includes(ext);
  if (rule.mimes && rule.extensions && !mimeAllowed && !extAllowed) {
    throw badRequest(`${field} must use one of: ${[...rule.mimes, ...rule.extensions].join(", ")}`);
  }
  if (rule.mimes && !rule.extensions && !mimeAllowed) {
    throw badRequest(`${field} has unsupported type: ${file.mimetype || "unknown"}`);
  }
  if (rule.extensions && !rule.mimes && !extAllowed) {
    throw badRequest(`${field} must use one of: ${rule.extensions.join(", ")}`);
  }
}

function artifactMimeType(rule: (typeof uploadRules)[string], file: Express.Multer.File) {
  if (file.mimetype && file.mimetype !== "application/octet-stream") return file.mimetype;
  const ext = path.extname(file.originalname).toLowerCase();
  if (rule.kind === "video" && ext === ".webm") return "video/webm";
  if (rule.kind === "video" && ext === ".mp4") return "video/mp4";
  return file.mimetype || null;
}

function insertArtifact(input: {
  findingId?: string | null;
  reproRunId?: string | null;
  kind: ArtifactKind;
  filename: string;
  mimeType?: string | null;
  sizeBytes: number;
  storagePath: string;
}) {
  const id = makeId("artifact");
  const createdAt = nowIso();
  db.prepare(
    `INSERT INTO artifacts
      (id, finding_id, repro_run_id, kind, filename, mime_type, size_bytes, storage_path, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.findingId || null,
    input.reproRunId || null,
    input.kind,
    input.filename,
    input.mimeType || null,
    input.sizeBytes,
    input.storagePath,
    createdAt
  );
  return id;
}

async function insertCondensedVideoArtifact(findingId: string, sourcePath: string) {
  const parsed = path.parse(sourcePath);
  const targetPath = uniquePath(parsed.dir, `${parsed.name}.condensed.webm`);
  try {
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        sourcePath,
        "-an",
        "-vf",
        CONDENSED_VIDEO_FILTER,
        "-c:v",
        "libvpx-vp9",
        "-deadline",
        "realtime",
        "-cpu-used",
        "6",
        "-b:v",
        "0",
        "-crf",
        "34",
        targetPath
      ],
      { timeout: CONDENSED_VIDEO_TIMEOUT_MS, maxBuffer: 1024 * 1024 }
    );
    const stat = fs.statSync(targetPath);
    if (stat.size === 0) throw new Error("ffmpeg created an empty condensed video.");
    return insertArtifact({
      findingId,
      kind: "condensed_video",
      filename: path.basename(targetPath),
      mimeType: "video/webm",
      sizeBytes: stat.size,
      storagePath: toStoragePath(targetPath)
    });
  } catch (error) {
    fs.rmSync(targetPath, { force: true });
    console.warn("Failed to create condensed video artifact", error);
    return null;
  }
}

function listArtifacts(where: string, params: SQLInputValue[] = []) {
  return (
    db
      .prepare(`SELECT * FROM artifacts WHERE ${where} ORDER BY created_at ASC`)
      .all(...params) as Record<string, unknown>[]
  ).map(asArtifact);
}

function cleanupUploads(files: Record<string, Express.Multer.File[]> | undefined) {
  if (!files) return;
  for (const fileList of Object.values(files)) {
    for (const file of fileList) {
      fs.rmSync(file.path, { force: true });
    }
  }
}

function countUploadedFiles(files: Record<string, Express.Multer.File[]> | undefined) {
  return Object.values(files || {}).reduce((total, fileList) => total + fileList.length, 0);
}

function metadataHint(raw: unknown) {
  if (typeof raw !== "string") return { fields: [] as string[], title: null, agentName: null, sourceRunId: null };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { fields: [] as string[], title: null, agentName: null, sourceRunId: null };
    }
    const metadata = parsed as Record<string, unknown>;
    return {
      fields: Object.keys(metadata),
      title: typeof metadata.title === "string" && metadata.title.trim() ? metadata.title.trim() : null,
      agentName: typeof metadata.agentName === "string" && metadata.agentName.trim() ? metadata.agentName.trim() : null,
      sourceRunId:
        typeof metadata.sourceRunId === "string" && metadata.sourceRunId.trim() ? metadata.sourceRunId.trim() : null
    };
  } catch {
    return { fields: [] as string[], title: null, agentName: null, sourceRunId: null };
  }
}

function classifyIngestionError(error: unknown): IngestionOutcome {
  const status = (error as { status?: number }).status;
  const message = error instanceof Error ? error.message : String(error);
  const details = (error as { details?: string[] }).details || [];
  if (
    status === 400 &&
    (message.startsWith("metadata ") ||
      message.includes("finding schema") ||
      details.some((detail) => detail.startsWith("metadata.")))
  ) {
    return "schema_error";
  }
  if (status === 400) return "upload_error";
  return "server_error";
}

function readJsonArtifact<T>(artifact: Artifact): T[] {
  try {
    const raw = fs.readFileSync(resolveStoragePath(artifact.storagePath), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return parsed as T[];
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as { entries?: unknown }).entries)) {
      return (parsed as { entries: T[] }).entries;
    }
    return [parsed as T];
  } catch {
    return [];
  }
}

function getReproRuns(findingId: string) {
  return (
    db
      .prepare("SELECT * FROM repro_runs WHERE finding_id = ? ORDER BY started_at DESC")
      .all(findingId) as Record<string, unknown>[]
  ).map((row) => {
    const run = asReproRun(row);
    run.artifacts = listArtifacts("repro_run_id = ?", [run.id]);
    return run;
  });
}

const upload = multer({
  storage: multer.diskStorage({
    destination: TMP_DIR,
    filename: (_req, _file, cb) => cb(null, crypto.randomUUID())
  }),
  limits: {
    fileSize: 500 * 1024 * 1024,
    files: 30
  }
});

const app = express();
app.use(express.json({ limit: "2mb" }));

function requireIngestionToken(req: express.Request, res: express.Response, next: express.NextFunction) {
  const token = process.env.QA_SUITE_TOKEN;
  if (!token) return next();
  if (req.header("authorization") === `Bearer ${token}`) return next();
  return res.status(401).json({ error: "Missing or invalid ingestion token." });
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/api/settings", (_req, res) => {
  res.json(getSettings());
});

app.get("/api/settings/submission-skill", (_req, res, next) => {
  try {
    res.json(getSubmissionSkill());
  } catch (error) {
    next(error);
  }
});

app.patch("/api/settings/submission-skill", (req, res, next) => {
  try {
    const markdown = req.body.markdown;
    if (typeof markdown !== "string" || !markdown.trim()) {
      throw badRequest("markdown must be a non-empty string.");
    }
    if (Buffer.byteLength(markdown, "utf8") > MAX_SUBMISSION_SKILL_BYTES) {
      throw badRequest("markdown must be 256 KB or smaller.");
    }
    fs.writeFileSync(SUBMISSION_SKILL_PATH, markdown, "utf8");
    res.json(getSubmissionSkill());
  } catch (error) {
    next(error);
  }
});

app.patch("/api/settings", (req, res, next) => {
  try {
    const current = getSettings();
    const appBaseUrl =
      typeof req.body.appBaseUrl === "string" ? req.body.appBaseUrl.trim() : current.appBaseUrl;
    const trustedReproExecution =
      typeof req.body.trustedReproExecution === "boolean"
        ? req.body.trustedReproExecution
        : current.trustedReproExecution;
    if (req.body.condenseVideos !== undefined && typeof req.body.condenseVideos !== "boolean") {
      throw badRequest("condenseVideos must be a boolean.");
    }
    const condenseVideos =
      typeof req.body.condenseVideos === "boolean" ? req.body.condenseVideos : current.condenseVideos;
    const timeout = Number(req.body.reproTimeoutSeconds ?? current.reproTimeoutSeconds);
    if (!Number.isFinite(timeout) || timeout < 1 || timeout > MAX_REPRO_TIMEOUT_SECONDS) {
      throw badRequest("reproTimeoutSeconds must be between 1 and 600.");
    }
    let linearApiKey: string | null | undefined;
    if (req.body.linearApiKey !== undefined) {
      if (req.body.linearApiKey === null) {
        linearApiKey = null;
      } else if (typeof req.body.linearApiKey === "string" && req.body.linearApiKey.trim()) {
        linearApiKey = req.body.linearApiKey.trim();
      } else {
        throw badRequest("linearApiKey must be a non-empty string or null when provided.");
      }
    }
    if (req.body.linearTeamId !== undefined && typeof req.body.linearTeamId !== "string") {
      throw badRequest("linearTeamId must be a string.");
    }
    const linearTeamId =
      typeof req.body.linearTeamId === "string" ? req.body.linearTeamId.trim() : current.linearTeamId;
    let githubToken: string | null | undefined;
    if (req.body.githubToken !== undefined) {
      if (req.body.githubToken === null) {
        githubToken = null;
      } else if (typeof req.body.githubToken === "string" && req.body.githubToken.trim()) {
        githubToken = req.body.githubToken.trim();
      } else {
        throw badRequest("githubToken must be a non-empty string or null when provided.");
      }
    }
    if (req.body.githubRepository !== undefined && typeof req.body.githubRepository !== "string") {
      throw badRequest("githubRepository must be a string.");
    }
    const githubRepository =
      typeof req.body.githubRepository === "string" ? req.body.githubRepository.trim() : current.githubRepository;
    if (githubRepository && !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/.test(githubRepository)) {
      throw badRequest("githubRepository must use the owner/repository format.");
    }
    db.prepare(
      `UPDATE settings
       SET app_base_url = ?, trusted_repro_execution = ?, condense_videos = ?, repro_timeout_seconds = ?,
           linear_api_key = CASE WHEN ? = 1 THEN ? ELSE linear_api_key END, linear_team_id = ?,
           github_token = CASE WHEN ? = 1 THEN ? ELSE github_token END, github_repository = ?
       WHERE id = 1`
    ).run(
      appBaseUrl,
      trustedReproExecution ? 1 : 0,
      condenseVideos ? 1 : 0,
      Math.floor(timeout),
      linearApiKey === undefined ? 0 : 1,
      linearApiKey ?? null,
      linearTeamId,
      githubToken === undefined ? 0 : 1,
      githubToken ?? null,
      githubRepository
    );
    res.json(getSettings());
  } catch (error) {
    next(error);
  }
});

app.get("/api/ingestion-stats", (_req, res, next) => {
  try {
    const byOutcome: Record<IngestionOutcome, number> = {
      success: 0,
      schema_error: 0,
      upload_error: 0,
      server_error: 0
    };
    const counts = db
      .prepare("SELECT outcome, COUNT(*) AS count FROM ingestion_events GROUP BY outcome")
      .all() as Record<string, unknown>[];
    for (const row of counts) {
      const outcome = String(row.outcome) as IngestionOutcome;
      if (outcome in byOutcome) byOutcome[outcome] = Number(row.count);
    }
    const total = Object.values(byOutcome).reduce((sum, count) => sum + count, 0);
    const successes = byOutcome.success;
    const errors = total - successes;
    const recentEvents = (
      db.prepare("SELECT * FROM ingestion_events ORDER BY created_at DESC LIMIT 50").all() as Record<
        string,
        unknown
      >[]
    ).map(asIngestionEvent);
    const stats: IngestionStats = {
      total,
      successes,
      errors,
      successRate: total ? (successes / total) * 100 : 0,
      errorRate: total ? (errors / total) * 100 : 0,
      byOutcome,
      recentEvents
    };
    res.json(stats);
  } catch (error) {
    next(error);
  }
});

app.get("/api/findings/schema", (_req, res) => {
  res.json(ingestionGuide());
});

app.post(
  "/api/findings",
  requireIngestionToken,
  upload.fields([
    { name: "video", maxCount: 1 },
    { name: "trace", maxCount: 1 },
    { name: "screenshot", maxCount: 20 },
    { name: "consoleLog", maxCount: 1 },
    { name: "networkLog", maxCount: 1 },
    { name: "reproScript", maxCount: 1 }
  ]),
  async (req, res, next) => {
    const files = req.files as Record<string, Express.Multer.File[]> | undefined;
    const hint = metadataHint(req.body.metadata);
    let findingId: string | null = null;
    try {
      const metadata = parseFindingMetadata(req.body.metadata);
      for (const [field, fileList] of Object.entries(files || {})) {
        for (const file of fileList) validateUploadedFile(field, file);
      }

      findingId = makeId("finding");
      const timestamp = nowIso();
      db.prepare(
        `INSERT INTO findings
          (id, title, description, url, severity, status, repro_steps, tags, agent_name, source_run_id,
           app_base_url, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'needs_review', ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        findingId,
        metadata.title,
        metadata.description,
        metadata.url,
        metadata.severity,
        JSON.stringify(metadata.reproSteps),
        JSON.stringify(metadata.tags),
        metadata.agentName,
        metadata.sourceRunId,
        metadata.appBaseUrl,
        timestamp,
        timestamp
      );

      const findingDir = path.join(FINDING_ARTIFACT_DIR, findingId);
      fs.mkdirSync(findingDir, { recursive: true });
      let artifactCount = 0;
      for (const [field, fileList] of Object.entries(files || {})) {
        const rule = uploadRules[field];
        for (const file of fileList) {
          const targetDir = rule.subdir ? path.join(findingDir, rule.subdir) : findingDir;
          fs.mkdirSync(targetDir, { recursive: true });
          const targetPath = uniquePath(targetDir, sanitizeFilename(file.originalname));
          fs.renameSync(file.path, targetPath);
          insertArtifact({
            findingId,
            kind: rule.kind,
            filename: path.basename(targetPath),
            mimeType: artifactMimeType(rule, file),
            sizeBytes: file.size,
            storagePath: toStoragePath(targetPath)
          });
          artifactCount += 1;
          if (rule.kind === "video" && getSettings().condenseVideos && (await insertCondensedVideoArtifact(findingId, targetPath))) {
            artifactCount += 1;
          }
        }
      }
      tryLogIngestionEvent({
        outcome: "success",
        agentName: metadata.agentName,
        sourceRunId: metadata.sourceRunId,
        findingId,
        metadataTitle: metadata.title,
        metadataFields: hint.fields,
        artifactCount
      });
      res.status(201).json({ id: findingId, status: "needs_review", artifactCount });
    } catch (error) {
      cleanupUploads(files);
      if (findingId) db.prepare("DELETE FROM findings WHERE id = ?").run(findingId);
      tryLogIngestionEvent({
        outcome: classifyIngestionError(error),
        agentName: hint.agentName,
        sourceRunId: hint.sourceRunId,
        findingId: null,
        error: error instanceof Error ? error.message : String(error),
        details: (error as { details?: string[] }).details || [],
        metadataTitle: hint.title,
        metadataFields: hint.fields,
        artifactCount: countUploadedFiles(files)
      });
      next(error);
    }
  }
);

app.get("/api/findings", (req, res, next) => {
  try {
    const sortMap = {
      createdAt: "f.created_at",
      severity: "f.severity",
      status: "f.status"
    } as const;
    const sort = typeof req.query.sort === "string" && req.query.sort in sortMap ? req.query.sort : "createdAt";
    const direction = req.query.direction === "asc" ? "ASC" : "DESC";
    const where: string[] = [];
    const params: SQLInputValue[] = [];

    if (typeof req.query.status === "string" && req.query.status) {
      if (!statuses.has(req.query.status as FindingStatus)) throw badRequest("Unsupported status.");
      where.push("f.status = ?");
      params.push(req.query.status);
    }
    if (req.query.minSeverity !== undefined) {
      const value = Number(req.query.minSeverity);
      if (!Number.isFinite(value)) throw badRequest("minSeverity must be a number.");
      where.push("f.severity >= ?");
      params.push(value);
    }
    if (req.query.maxSeverity !== undefined) {
      const value = Number(req.query.maxSeverity);
      if (!Number.isFinite(value)) throw badRequest("maxSeverity must be a number.");
      where.push("f.severity <= ?");
      params.push(value);
    }
    if (typeof req.query.q === "string" && req.query.q.trim()) {
      const query = req.query.q.trim().replace(/^#/, "");
      if (query) {
        const pattern = `%${escapeLikePattern(query)}%`;
        where.push("(f.title LIKE ? ESCAPE '\\' OR f.description LIKE ? ESCAPE '\\' OR f.url LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM json_each(f.tags) AS tag WHERE tag.value LIKE ? ESCAPE '\\'))");
        params.push(pattern, pattern, pattern, pattern);
      }
    }

    const rows = db
      .prepare(
        `SELECT f.*,
          latest.outcome AS latest_outcome,
          (SELECT COUNT(*) FROM artifacts a WHERE a.finding_id = f.id) AS artifact_count,
          EXISTS (SELECT 1 FROM artifacts a WHERE a.finding_id = f.id AND a.kind = 'repro_script') AS has_repro_script
         FROM findings f
         LEFT JOIN repro_runs latest ON latest.id = f.last_repro_run_id
         ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY ${sortMap[sort as keyof typeof sortMap]} ${direction}, f.created_at DESC
         LIMIT 500`
      )
      .all(...params) as Record<string, unknown>[];

    res.json({ findings: rows.map(asFinding) });
  } catch (error) {
    next(error);
  }
});

app.get("/api/findings/:id", (req, res, next) => {
  try {
    const finding = getFinding(req.params.id);
    if (!finding) return res.status(404).json({ error: "Finding not found." });
    const condenseVideos = getSettings().condenseVideos;
    const artifacts = listArtifacts("finding_id = ?", [finding.id]).filter(
      (artifact) => condenseVideos || artifact.kind !== "condensed_video"
    );
    const reproRuns = getReproRuns(finding.id);
    const consoleEntries = artifacts
      .filter((artifact) => artifact.kind === "console_log")
      .flatMap((artifact) => readJsonArtifact<ConsoleLogEntry>(artifact));
    const networkEntries = artifacts
      .filter((artifact) => artifact.kind === "network_log")
      .flatMap((artifact) => readJsonArtifact<NetworkLogEntry>(artifact));
    const detail: FindingDetail = {
      ...finding,
      artifacts,
      reproRuns,
      latestReproRun: reproRuns[0] || null,
      consoleEntries,
      networkEntries
    };
    res.json(detail);
  } catch (error) {
    next(error);
  }
});

app.patch("/api/findings/:id", (req, res, next) => {
  try {
    const finding = getFinding(req.params.id);
    if (!finding) return res.status(404).json({ error: "Finding not found." });
    const updates: string[] = [];
    const params: SQLInputValue[] = [];
    let falsePositiveFeedback = finding.falsePositiveFeedback;

    if (req.body.status !== undefined) {
      if (typeof req.body.status !== "string" || !statuses.has(req.body.status as FindingStatus)) {
        throw badRequest("Unsupported status.");
      }
      updates.push("status = ?");
      params.push(req.body.status);
    }
    if (req.body.falsePositiveFeedback !== undefined) {
      if (typeof req.body.falsePositiveFeedback !== "string" || !req.body.falsePositiveFeedback.trim()) {
        throw badRequest("falsePositiveFeedback is required when marking a finding as a false positive.");
      }
      falsePositiveFeedback = req.body.falsePositiveFeedback.trim();
      updates.push("false_positive_feedback = ?");
      params.push(falsePositiveFeedback);
    }
    if (req.body.status === "dismissed" && !falsePositiveFeedback) {
      throw badRequest("falsePositiveFeedback is required when marking a finding as a false positive.");
    }
    if (req.body.severity !== undefined) {
      const severity = Number(req.body.severity);
      if (!Number.isFinite(severity) || severity < 1 || severity > 10) {
        throw badRequest("severity must be between 1.0 and 10.0.");
      }
      updates.push("severity = ?");
      params.push(severity);
    }
    if (req.body.title !== undefined) {
      if (typeof req.body.title !== "string" || !req.body.title.trim()) throw badRequest("title is required.");
      updates.push("title = ?");
      params.push(req.body.title.trim());
    }
    if (req.body.description !== undefined) {
      if (typeof req.body.description !== "string" || !req.body.description.trim()) {
        throw badRequest("description is required.");
      }
      updates.push("description = ?");
      params.push(req.body.description.trim());
    }
    if (req.body.tags !== undefined) {
      const details: string[] = [];
      const tags = validateTags(req.body.tags, details, "tags");
      if (details.length) throw badRequest("tags do not match the finding schema.", details);
      updates.push("tags = ?");
      params.push(JSON.stringify(tags));
    }
    if (updates.length === 0) throw badRequest("No supported updates provided.");
    updates.push("updated_at = ?");
    params.push(nowIso(), req.params.id);
    db.prepare(`UPDATE findings SET ${updates.join(", ")} WHERE id = ?`).run(...params);
    res.json(getFinding(req.params.id));
  } catch (error) {
    next(error);
  }
});

app.post("/api/findings/:id/linear", async (req, res, next) => {
  try {
    const finding = getFinding(req.params.id);
    if (!finding) return res.status(404).json({ error: "Finding not found." });
    if (finding.linearIssueUrl) {
      return res.json({
        created: false,
        issue: {
          id: finding.linearIssueId || "",
          identifier: finding.linearIssueIdentifier || "",
          url: finding.linearIssueUrl
        }
      });
    }
    const issue = await createLinearIssue(finding, findingPublicUrl(req, finding.id));
    db.prepare(
      `UPDATE findings
       SET linear_issue_id = ?, linear_issue_identifier = ?, linear_issue_url = ?, updated_at = ?
       WHERE id = ?`
    ).run(issue.id, issue.identifier, issue.url, nowIso(), finding.id);
    res.status(201).json({ created: true, issue });
  } catch (error) {
    next(error);
  }
});

app.post("/api/findings/:id/github", async (req, res, next) => {
  try {
    const finding = getFinding(req.params.id);
    if (!finding) return res.status(404).json({ error: "Finding not found." });
    if (finding.githubIssueUrl) {
      return res.json({
        created: false,
        issue: { number: finding.githubIssueNumber || 0, url: finding.githubIssueUrl }
      });
    }
    const issue = await createGitHubIssue(finding, findingPublicUrl(req, finding.id));
    db.prepare(
      `UPDATE findings
       SET github_issue_number = ?, github_issue_url = ?, updated_at = ?
       WHERE id = ?`
    ).run(issue.number, issue.url, nowIso(), finding.id);
    res.status(201).json({ created: true, issue });
  } catch (error) {
    next(error);
  }
});

app.post("/api/findings/:id/repro", (req, res, next) => {
  try {
    const finding = getFinding(req.params.id);
    if (!finding) return res.status(404).json({ error: "Finding not found." });
    const reproRunId = makeId("repro");
    db.prepare(
      `INSERT INTO repro_runs (id, finding_id, started_at, created_artifacts)
       VALUES (?, ?, ?, '[]')`
    ).run(reproRunId, finding.id, nowIso());
    db.prepare("UPDATE findings SET last_repro_run_id = ?, updated_at = ? WHERE id = ?").run(
      reproRunId,
      nowIso(),
      finding.id
    );
    void runRepro(reproRunId);
    res.status(202).json({ reproRunId, status: "queued" });
  } catch (error) {
    next(error);
  }
});

app.get("/api/repro-runs/:id", (req, res) => {
  const row = db.prepare("SELECT * FROM repro_runs WHERE id = ?").get(req.params.id) as
    | Record<string, unknown>
    | undefined;
  if (!row) return res.status(404).json({ error: "Repro run not found." });
  const run = asReproRun(row);
  run.artifacts = listArtifacts("repro_run_id = ?", [run.id]);
  res.json(run);
});

app.get("/api/artifacts/:id", (req, res, next) => {
  try {
    const row = db.prepare("SELECT * FROM artifacts WHERE id = ?").get(req.params.id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return res.status(404).json({ error: "Artifact not found." });
    const artifact = asArtifact(row);
    const fullPath = resolveStoragePath(artifact.storagePath);
    res.type(artifact.mimeType || "application/octet-stream");
    if (req.query.download === "1") {
      res.attachment(artifact.filename);
    }
    res.sendFile(fullPath);
  } catch (error) {
    next(error);
  }
});

app.use("/api", (_req, res) => {
  res.status(404).json({ error: "API route not found." });
});

async function runRepro(reproRunId: string) {
  try {
    const runRow = db.prepare("SELECT * FROM repro_runs WHERE id = ?").get(reproRunId) as
      | Record<string, unknown>
      | undefined;
    if (!runRow) return;
    const run = asReproRun(runRow);
    const finding = getFinding(run.findingId);
    const settings = getSettings();
    if (!finding) {
      finishRepro(reproRunId, {
        outcome: "failed_to_run",
        summary: "Finding no longer exists.",
        exitCode: null,
        error: "Finding no longer exists.",
        artifactIds: []
      });
      return;
    }
    if (!settings.trustedReproExecution) {
      finishRepro(reproRunId, {
        outcome: "failed_to_run",
        summary: "Trusted repro execution is disabled.",
        exitCode: null,
        error: "Enable trusted local mode in Settings to run uploaded scripts.",
        artifactIds: []
      });
      return;
    }
    const script = (
      db
        .prepare("SELECT * FROM artifacts WHERE finding_id = ? AND kind = 'repro_script' ORDER BY created_at DESC LIMIT 1")
        .get(finding.id) as Record<string, unknown> | undefined
    );
    if (!script) {
      finishRepro(reproRunId, {
        outcome: "failed_to_run",
        summary: "No repro script is attached to this finding.",
        exitCode: null,
        error: "Missing repro script.",
        artifactIds: []
      });
      return;
    }

    const scriptArtifact = asArtifact(script);
    const timeoutSeconds = Math.min(settings.reproTimeoutSeconds, MAX_REPRO_TIMEOUT_SECONDS);
    const runDir = path.join(RUN_ARTIFACT_DIR, reproRunId);
    const outputDir = path.join(runDir, "playwright-output");
    const resultPath = path.join(runDir, "result.json");
    const stdoutPath = path.join(runDir, "stdout.log");
    const stderrPath = path.join(runDir, "stderr.log");
    fs.mkdirSync(runDir, { recursive: true });

    let stdout = "";
    let stderr = "";
    let exitCode: number | null = 0;
    try {
      const result = await execFileAsync(
        "pnpm",
        [
          "exec",
          "playwright",
          "test",
          resolveStoragePath(scriptArtifact.storagePath),
          "--config",
          path.join(ROOT_DIR, "playwright.repro.config.ts")
        ],
        {
          cwd: ROOT_DIR,
          env: {
            ...process.env,
            QA_FINDING_ID: finding.id,
            QA_REPRO_RUN_ID: reproRunId,
            QA_REPRO_RESULT_PATH: resultPath,
            QA_REPRO_OUTPUT_DIR: outputDir,
            QA_REPRO_TIMEOUT_SECONDS: String(timeoutSeconds),
            APP_BASE_URL: finding.appBaseUrl || settings.appBaseUrl || originFromUrl(finding.url) || ""
          },
          timeout: (timeoutSeconds + 10) * 1000,
          maxBuffer: 25 * 1024 * 1024
        }
      );
      stdout = result.stdout;
      stderr = result.stderr;
    } catch (error) {
      const execError = error as Error & { stdout?: string; stderr?: string; code?: number | string; signal?: string };
      stdout = execError.stdout || "";
      stderr = execError.stderr || execError.message;
      exitCode = typeof execError.code === "number" ? execError.code : null;
      if (execError.signal && !stderr.includes(execError.signal)) stderr += `\nSignal: ${execError.signal}`;
    }

    const artifactIds: string[] = [];
    if (stdout.trim()) {
      fs.writeFileSync(stdoutPath, stdout);
      artifactIds.push(insertFileArtifact(reproRunId, "stdout", stdoutPath, "text/plain"));
    }
    if (stderr.trim()) {
      fs.writeFileSync(stderrPath, stderr);
      artifactIds.push(insertFileArtifact(reproRunId, "stderr", stderrPath, "text/plain"));
    }
    artifactIds.push(...collectRunArtifacts(reproRunId, outputDir));

    const result = readReproResult(resultPath);
    finishRepro(reproRunId, {
      outcome: result.outcome,
      summary: result.summary,
      exitCode,
      error: result.error,
      artifactIds
    });
    if (result.outcome === "reproduced" || result.outcome === "not_reproduced") {
      db.prepare("UPDATE findings SET status = ?, updated_at = ? WHERE id = ?").run(
        result.outcome === "reproduced" ? "open" : "addressed",
        nowIso(),
        finding.id
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    finishRepro(reproRunId, {
      outcome: "failed_to_run",
      summary: "The repro runner crashed.",
      exitCode: null,
      error: message,
      artifactIds: []
    });
  }
}

function readReproResult(resultPath: string): { outcome: ReproOutcome; summary: string; error: string | null } {
  if (!fs.existsSync(resultPath)) {
    return {
      outcome: "failed_to_run",
      summary: "Repro script did not write QA_REPRO_RESULT_PATH.",
      error: "Missing structured result file."
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(resultPath, "utf8")) as {
      outcome?: string;
      summary?: string;
      error?: string | null;
    };
    if (!parsed.outcome || !outcomes.has(parsed.outcome as ReproOutcome)) {
      return {
        outcome: "failed_to_run",
        summary: "Repro result used an unsupported outcome.",
        error: parsed.outcome || "Missing outcome."
      };
    }
    return {
      outcome: parsed.outcome as ReproOutcome,
      summary: parsed.summary || "Repro run finished.",
      error: parsed.error || null
    };
  } catch (error) {
    return {
      outcome: "failed_to_run",
      summary: "Repro result file was not valid JSON.",
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

function originFromUrl(url: string | null) {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function insertFileArtifact(reproRunId: string, kind: ArtifactKind, fullPath: string, mimeType: string | null) {
  const stat = fs.statSync(fullPath);
  return insertArtifact({
    reproRunId,
    kind,
    filename: path.basename(fullPath),
    mimeType,
    sizeBytes: stat.size,
    storagePath: toStoragePath(fullPath)
  });
}

function collectRunArtifacts(reproRunId: string, dir: string) {
  const artifactIds: string[] = [];
  if (!fs.existsSync(dir)) return artifactIds;
  for (const fullPath of walkFiles(dir)) {
    const ext = path.extname(fullPath).toLowerCase();
    if (ext === ".webm" || ext === ".mp4") {
      artifactIds.push(insertFileArtifact(reproRunId, "video", fullPath, ext === ".mp4" ? "video/mp4" : "video/webm"));
    } else if (ext === ".zip") {
      artifactIds.push(insertFileArtifact(reproRunId, "trace", fullPath, "application/zip"));
    } else if ([".png", ".jpg", ".jpeg", ".webp"].includes(ext)) {
      artifactIds.push(insertFileArtifact(reproRunId, "screenshot", fullPath, `image/${ext.slice(1).replace("jpg", "jpeg")}`));
    }
  }
  return artifactIds;
}

function walkFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(fullPath));
    if (entry.isFile()) files.push(fullPath);
  }
  return files;
}

function finishRepro(
  reproRunId: string,
  input: {
    outcome: ReproOutcome;
    summary: string;
    exitCode: number | null;
    error: string | null;
    artifactIds: string[];
  }
) {
  db.prepare(
    `UPDATE repro_runs
     SET finished_at = ?, outcome = ?, summary = ?, exit_code = ?, error = ?, created_artifacts = ?
     WHERE id = ?`
  ).run(
    nowIso(),
    input.outcome,
    input.summary,
    input.exitCode,
    input.error,
    JSON.stringify(input.artifactIds),
    reproRunId
  );
}

app.use((error: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = (error as Error & { status?: number }).status || 500;
  const message = error instanceof Error ? error.message : String(error);
  const details = (error as Error & { details?: string[] }).details;
  const ingestionHelp =
    status === 400 && req.method === "POST" && req.path === "/api/findings"
      ? { helpUrl: "/api/findings/schema", ingestion: ingestionGuide() }
      : {};
  res.status(status).json({ error: message, ...(details ? { details } : {}), ...ingestionHelp });
});

if (process.env.QA_SUITE_API_ONLY === "1") {
  // API self-checks do not need Vite or static assets.
} else if (process.env.NODE_ENV === "production" && fs.existsSync(path.join(ROOT_DIR, "dist", "web"))) {
  app.use(express.static(path.join(ROOT_DIR, "dist", "web")));
  app.get("*", (_req, res) => res.sendFile(path.join(ROOT_DIR, "dist", "web", "index.html")));
} else {
  const vite = await createViteServer({
    configFile: path.join(ROOT_DIR, "vite.config.ts"),
    server: {
      middlewareMode: true,
      fs: {
        allow: [path.join(ROOT_DIR, "apps")],
        // Setting deny replaces Vite's defaults, so preserve them before adding SQLite.
        deny: [".env", ".env.*", "*.{crt,pem}", "**/.git/**", "**/qa.sqlite*"]
      }
    },
    appType: "spa"
  });
  app.use(vite.middlewares);
}

app.listen(PORT, HOST, () => {
  console.log(`Agent QA listening at http://${HOST}:${PORT}`);
  console.log(`Ingestion API: http://${HOST}:${PORT}/api`);
});
