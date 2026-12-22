import { boundedBytes, ResponseReadLimitError } from "./github-actions-artifact.js";
import { suiteEvidenceSchema, type SuiteEvidence } from "../../shared/suite-planning-evidence.js";
import { registryDigest } from "./suite-registry.js";
import { REGISTRY_MAX_BYTES, registryBindingSchema, registryPath } from "../../shared/suite-registry.js";
import type {
  FindingStatus,
  GitHubCheckRun,
  GitHubCheckRunConclusion,
  GitHubCheckRunStatus,
  GitHubPullRequestStatus,
  GitHubIssueLink
} from "../../shared/types.js";
import { findingSeverityLevel } from "../../shared/severity.js";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import { badRequest } from "./validation.js";
import { GITHUB_USER_LOGIN } from "./merge-risk-marker.js";

const GITHUB_API_VERSION = "2026-03-10";
// GitHub rejects any REST request without a User-Agent, with a 403 and an HTML
// body rather than the usual JSON error. Node and curl set one automatically, so
// this only bites in the Workers runtime, where fetch sends none -- which is why
// the same call succeeds from a laptop and fails from the broker.
// https://docs.github.com/en/rest/overview/resources-in-the-rest-api#user-agent-required
const GITHUB_USER_AGENT = "bugspray";
const COMMIT_SHA_PATTERN = /^[0-9a-f]{7,64}$/;
// GitHub truncates longer check run output; trimming here keeps the request body predictable.
const CHECK_RUN_TITLE_MAX_LENGTH = 255;
const CHECK_RUN_SUMMARY_MAX_LENGTH = 65_535;
const CHECK_RUN_TEXT_MAX_LENGTH = 65_535;
const COMMENT_BODY_MAX_LENGTH = 65_536;
// A gate comment sits near the top of a thread; a pull request with more than this many comments
// is well past the point where scanning further would find it.
const COMMENT_PAGE_LIMIT = 10;
// GitHub's own ceiling for the changed-file listing is 3000 files, which 30 pages of 100 reaches
// exactly. Stopping there is a real limit rather than an arbitrary one, and it is reported to the
// caller instead of being hidden: a silently short changed-file list would make the pull request
// gate analyze the wrong diff and pass a change it never looked at.
const PULL_REQUEST_FILE_PAGE_LIMIT = 30;
// Guards the wait for the archive's response headers and nothing after them. An archive of a large
// repository can legitimately take minutes to stream, so a timeout that covered the download would
// fail healthy transfers for being big; a stalled connection still fails fast.
const ARCHIVE_HEADERS_TIMEOUT_MS = 30_000;

export type GitHubCheckRunOutput = {
  title: string;
  summary: string;
  text?: string;
};

/** The identity every scoped installation token needs: the numeric id to scope to, and the path to call. */
export type GitHubRepositoryRef = {
  id: number;
  fullName: string;
};

/** Resolves the selected repository from the settings row shared by Node and Worker deployments. */
export function githubRepositoryTarget(settings: Record<string, unknown>) {
  const installationId = Number(settings.github_installation_id);
  const repository = {
    id: Number(settings.github_repository_id),
    fullName: String(settings.github_repository || "").trim()
  };
  return Number.isSafeInteger(installationId) && installationId > 0 &&
    Number.isSafeInteger(repository.id) && repository.id > 0 && repository.fullName
    ? { installationId, repository }
    : null;
}

/** Returns the linked issue identity already stored on a finding. */
export function linkedGitHubIssue(finding: {
  githubIssueNumber: number | null;
  githubIssueUrl: string | null;
}): GitHubIssueLink {
  return { number: finding.githubIssueNumber || 0, url: finding.githubIssueUrl || "" };
}

export type GitHubAppConfig = {
  appId: string;
  slug: string;
  privateKey: string;
  apiUrl: string;
  /** Empty when the deployment has not enabled inbound webhooks. */
  webhookSecret: string;
};

const WEBHOOK_SECRET_MIN_LENGTH = 16;

export type GitHubRepository = {
  id: number;
  fullName: string;
  private: boolean;
  defaultBranch?: string;
};

export function readGitHubAppConfig(values: {
  appId?: string;
  slug?: string;
  privateKey?: string;
  apiUrl?: string;
  webhookSecret?: string;
}): GitHubAppConfig | null {
  const appId = values.appId?.trim() || "";
  const slug = values.slug?.trim() || "";
  const privateKey = values.privateKey?.trim().replaceAll("\\n", "\n") || "";
  if (!appId && !slug && !privateKey) return null;
  const webhookSecret = readGitHubWebhookSecret(values.webhookSecret);
  if (!/^\d+$/.test(appId)) throw new Error("BUGSPRAY_GITHUB_APP_ID must be a numeric GitHub App ID.");
  if (!/^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/.test(slug)) {
    throw new Error("BUGSPRAY_GITHUB_APP_SLUG must be the GitHub App URL slug.");
  }
  if (!privateKey.includes("-----BEGIN PRIVATE KEY-----") || !privateKey.includes("-----END PRIVATE KEY-----")) {
    throw new Error("BUGSPRAY_GITHUB_APP_PRIVATE_KEY must be a PKCS#8 PEM private key.");
  }
  return {
    appId,
    slug,
    privateKey,
    apiUrl: (values.apiUrl?.trim() || "https://api.github.com").replace(/\/$/, ""),
    webhookSecret
  };
}

/** Reads the deployment's GitHub App config from its bindings. */
export function githubAppConfig(env: BugsprayBindings) {
  return readGitHubAppConfig({
    appId: env.BUGSPRAY_GITHUB_APP_ID,
    slug: env.BUGSPRAY_GITHUB_APP_SLUG,
    privateKey: env.BUGSPRAY_GITHUB_APP_PRIVATE_KEY,
    apiUrl: env.GITHUB_API_URL,
    webhookSecret: env.BUGSPRAY_GITHUB_WEBHOOK_SECRET
  });
}

/**
 * The shared secret GitHub signs webhook deliveries with, read on its own.
 *
 * Verifying a delivery needs this secret and nothing else -- not the App id, and not the private
 * key. A brokered tenant holds neither of those by design, because the App's key lives only on the
 * integration broker, so reading the secret through the App config would leave every hosted tenant
 * unable to verify a delivery it is correctly configured to receive.
 */
export function readGitHubWebhookSecret(value?: string) {
  const webhookSecret = value?.trim() || "";
  if (webhookSecret && webhookSecret.length < WEBHOOK_SECRET_MIN_LENGTH) {
    throw new Error(`BUGSPRAY_GITHUB_WEBHOOK_SECRET must contain at least ${WEBHOOK_SECRET_MIN_LENGTH} characters.`);
  }
  return webhookSecret;
}

export function githubInstallationUrl(config: GitHubAppConfig, state: string) {
  return `https://github.com/apps/${config.slug}/installations/new?state=${encodeURIComponent(state)}`;
}

export async function hashGitHubState(state: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(state));
  return base64Url(new Uint8Array(digest));
}

export async function getGitHubInstallation(config: GitHubAppConfig, installationId: number) {
  const response = await githubFetch(config, `/app/installations/${installationId}`, {
    headers: { Authorization: `Bearer ${await createGitHubAppJwt(config)}` }
  });
  const body = await response.json() as { id?: number; account?: { login?: string }; app_id?: number; suspended_at?: string | null };
  if (body.id !== installationId || String(body.app_id) !== config.appId || !body.account?.login) {
    throw new GitHubApiError("GitHub did not return the expected app installation.");
  }
  return { id: installationId, account: body.account.login, suspended: Boolean(body.suspended_at) };
}

export async function listGitHubRepositories(config: GitHubAppConfig, installationId: number) {
  const token = await createInstallationToken(config, installationId);
  const repositories: GitHubRepository[] = [];
  let page = 1;
  while (true) {
    const response = await githubFetch(config, `/installation/repositories?per_page=100&page=${page}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const body = await response.json() as {
      repositories?: Array<{ id?: number; full_name?: string; private?: boolean; default_branch?: string }>;
    };
    const rows = body.repositories || [];
    for (const repository of rows) {
      if (Number.isSafeInteger(repository.id) && repository.full_name) {
        repositories.push({
          id: repository.id!,
          fullName: repository.full_name,
          private: Boolean(repository.private),
          ...(repository.default_branch ? { defaultBranch: repository.default_branch } : {})
        });
      }
    }
    if (rows.length < 100) return repositories;
    page += 1;
  }
}

/** Creates an issue, reporting disabled repository Issues as an actionable configuration error. */
export async function createGitHubAppIssue(
  config: GitHubAppConfig,
  installationId: number,
  repository: GitHubRepository,
  title: string,
  body: string
) {
  const token = await githubIssueWriteToken(config, installationId, repository.id);
  const response = await githubFetch(config, `${repositoryPath(repository.fullName)}/issues`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ title, body })
  }).catch((error: unknown) => {
    if (error instanceof GitHubApiError && error.httpStatus === 410) {
      throw badRequest(`GitHub Issues are disabled for ${repository.fullName}. Choose a repository with Issues enabled in Bugspray Settings.`);
    }
    throw error;
  });
  const result = await response.json() as { number?: number; html_url?: string };
  if (!Number.isInteger(result.number) || !result.html_url) {
    throw new GitHubApiError("GitHub did not return a created issue.");
  }
  return { number: result.number!, url: result.html_url };
}

const GITHUB_PRIORITY_LABELS = {
  Negligible: { name: "priority: negligible", color: "c5def5" },
  Low: { name: "priority: low", color: "0e8a16" },
  Medium: { name: "priority: medium", color: "fbca04" },
  High: { name: "priority: high", color: "d93f0b" },
  Critical: { name: "priority: critical", color: "b60205" }
} as const;

export function githubPriorityLabel(severity: number) {
  return GITHUB_PRIORITY_LABELS[findingSeverityLevel(severity)].name;
}

export function githubIssueState(status: FindingStatus) {
  if (status === "needs_review") return null;
  if (status === "open" || status === "in_progress") {
    return { state: "open" as const, state_reason: "reopened" as const };
  }
  return {
    state: "closed" as const,
    state_reason: status === "fixed" ? "completed" as const : "not_planned" as const
  };
}

export async function convergeGitHubFindingIssue<T extends {
  githubIssueNumber: number | null;
  severity: number;
  status: FindingStatus;
}>(load: () => Promise<T> | T, sync: (finding: T) => Promise<void>) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const target = await load();
    await sync(target);
    const current = await load();
    if (current.githubIssueNumber === target.githubIssueNumber &&
      current.severity === target.severity && current.status === target.status) return true;
  }
  return false;
}

/** Reconciles a linked GitHub issue's state and Bugspray-managed priority label. */
export async function updateGitHubFindingIssue(
  config: GitHubAppConfig,
  installationId: number,
  repository: GitHubRepositoryRef,
  finding: { issueNumber: number; severity: number; status: FindingStatus }
) {
  const token = await githubIssueWriteToken(config, installationId, repository.id);
  const repositoryUrl = repositoryPath(repository.fullName);
  const issueUrl = `${repositoryUrl}/issues/${finding.issueNumber}`;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const issue = await githubFetch(config, issueUrl, { headers });
  const current = await issue.json() as { labels?: Array<string | { name?: string }> };
  const label = GITHUB_PRIORITY_LABELS[findingSeverityLevel(finding.severity)];
  await ensureGitHubLabel(config, repositoryUrl, headers, label);
  const labels = (current.labels || [])
    .map((candidate) => typeof candidate === "string" ? candidate : candidate.name || "")
    .filter((name) => name && !Object.values(GITHUB_PRIORITY_LABELS).some((priority) => priority.name === name));
  await githubFetch(config, issueUrl, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ ...githubIssueState(finding.status), labels: [...labels, label.name] })
  });
}

/** Updates a linked GitHub issue directly from the finding fields used by both runtimes. */
export async function updateGitHubIssueFromFinding(
  config: GitHubAppConfig,
  installationId: number,
  repository: GitHubRepositoryRef,
  finding: { githubIssueNumber: number | null; severity: number; status: FindingStatus }
) {
  if (!finding.githubIssueNumber) return;
  await updateGitHubFindingIssue(config, installationId, repository, {
    issueNumber: finding.githubIssueNumber,
    severity: finding.severity,
    status: finding.status
  });
}

function githubIssueWriteToken(config: GitHubAppConfig, installationId: number, repositoryId: number) {
  return createInstallationToken(config, installationId, {
    repositoryId,
    permissions: { issues: "write" }
  });
}

async function ensureGitHubLabel(
  config: GitHubAppConfig,
  repositoryUrl: string,
  headers: Record<string, string>,
  label: { name: string; color: string }
) {
  const existing = await githubFetch(
    config,
    `${repositoryUrl}/labels/${encodeURIComponent(label.name)}`,
    { headers },
    true
  );
  if (existing.ok) return;
  await githubFetch(config, `${repositoryUrl}/labels`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      ...label,
      description: "Managed by Bugspray from finding severity."
    })
  });
}

export async function getGitHubPullRequestStatus(
  config: GitHubAppConfig,
  installationId: number,
  pullRequestUrl: string
): Promise<GitHubPullRequestStatus | null> {
  const url = new URL(pullRequestUrl);
  const match = url.hostname === "github.com"
    ? url.pathname.match(/^\/([A-Za-z0-9.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)(?:\/|$)/)
    : null;
  if (!match) return null;
  const response = await githubFetch(
    config,
    `/repos/${encodeURIComponent(match[1]!)}/${encodeURIComponent(match[2]!)}/pulls/${match[3]}`,
    { headers: { Authorization: `Bearer ${await createInstallationToken(config, installationId)}` } }
  );
  const result = await response.json() as { state?: "open" | "closed"; draft?: boolean; merged_at?: string | null };
  if (result.merged_at) return "merged";
  if (result.state === "closed") return "closed";
  if (result.state === "open") return result.draft ? "draft" : "open";
  throw new GitHubApiError("GitHub did not return the expected pull request status.");
}

function pullRequestReadToken(config: GitHubAppConfig, installationId: number, repositoryId: number, pullRequestNumber: number) {
  if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1) throw new GitHubApiError("The pull request number is invalid.");
  return createInstallationToken(config, installationId, { repositoryId, permissions: { pull_requests: "read" } });
}

/**
 * Reads the head commit of a pull request. Comment triggers carry no commit SHA, so the gate
 * resolves the head it is about to check rather than guessing from the comment payload. The token
 * is scoped to `pull_requests: read` on this repository alone: a comment is the cheapest way to
 * reach this call, so it must never carry the rest of the installation's permissions.
 */
export async function getGitHubPullRequestHead(
  config: GitHubAppConfig,
  installationId: number,
  repository: GitHubRepositoryRef,
  pullRequestNumber: number
) {
  const token = await pullRequestReadToken(config, installationId, repository.id, pullRequestNumber);
  const response = await githubFetch(config, `${repositoryPath(repository.fullName)}/pulls/${pullRequestNumber}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  const result = JSON.parse(await boundedGitHubText(response, 1024 * 1024)) as {
    head?: { sha?: string; repo?: { id: number } }; base?: { repo?: { id: number } }; html_url?: string
  };
  const headSha = result.head?.sha || "";
  if (!COMMIT_SHA_PATTERN.test(headSha) || !result.html_url) {
    throw new GitHubApiError("GitHub did not return the expected pull request head commit.");
  }
  return { headSha, url: result.html_url, headRepositoryId: result.head?.repo?.id, baseRepositoryId: result.base?.repo?.id };
}

/**
 * Lists the paths a pull request changes. The gate computes route impact from this diff, so a list
 * that is short without saying so is worse than no list at all -- it would report a clean verdict
 * for files it never looked at. Paging stops at the same 3000 files GitHub itself stops listing at
 * and reports `truncated` rather than pretending the tail does not exist.
 *
 * The token is scoped to `pull_requests: read` on this repository alone, matching the head lookup.
 */
export async function listGitHubPullRequestFiles(
  config: GitHubAppConfig,
  installationId: number,
  repository: GitHubRepositoryRef,
  pullRequestNumber: number
): Promise<{ files: string[]; truncated: boolean }> {
  const token = await pullRequestReadToken(config, installationId, repository.id, pullRequestNumber);
  const files: string[] = [];
  let page = 1;
  while (page <= PULL_REQUEST_FILE_PAGE_LIMIT) {
    const response = await githubFetch(
      config,
      `${repositoryPath(repository.fullName)}/pulls/${pullRequestNumber}/files?per_page=100&page=${page}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const rows = await response.json() as Array<{ filename?: string }>;
    if (!Array.isArray(rows)) throw new GitHubApiError("GitHub did not return the expected changed file list.");
    for (const row of rows) {
      if (typeof row.filename === "string" && row.filename) files.push(row.filename);
    }
    if (rows.length < 100) return { files, truncated: false };
    page += 1;
  }
  return { files, truncated: true };
}

/** Bounded planner-only evidence. Does not change authoritative route-impact collection. */
const FILE_PAGE_SIZE = 100, FILE_PAGES = 10, FILE_PAGE_BYTES = 4 * 1024 * 1024;
// Per-file patch gaps stop here so the summary and the list-level gaps always fit the 200-gap schema limit.
const PATCH_GAP_LIMIT = 190;
export async function getGitHubSuiteEvidence(config: GitHubAppConfig, installationId: number,
  repository: GitHubRepositoryRef, pullRequestNumber: number, candidate: string): Promise<SuiteEvidence> {
  registryBindingSchema.shape.candidateCommit.parse(candidate);
  const token = await pullRequestReadToken(config, installationId, repository.id, pullRequestNumber);
  const signal = AbortSignal.timeout(15_000);
  const base = `${repositoryPath(repository.fullName)}/pulls/${pullRequestNumber}`;
  const read = async (path: string, limit = 256 * 1024) => JSON.parse(await boundedGitHubText(await githubFetch(config, path,
    { headers: { Authorization: `Bearer ${token}` }, signal }), limit));
  const metadata = async () => {
    const raw = await read(base) as { base?: { sha?: string; repo?: { id?: number; full_name?: string } }; head?: { sha?: string }; title?: string; body?: string | null; state?: string };
    const baseCommit = registryBindingSchema.shape.candidateCommit.parse(raw.base?.sha);
    if (raw.head?.sha !== candidate || raw.state !== "open") throw new Error("stale_or_closed_candidate");
    if (raw.base?.repo?.id !== repository.id || raw.base.repo.full_name?.toLowerCase() !== repository.fullName.toLowerCase()) throw new Error("repository_scope_mismatch");
    if (typeof raw.title !== "string" || (raw.body != null && typeof raw.body !== "string")) throw new Error("invalid_acceptance_source");
    return { candidate: { baseCommit, headCommit: candidate }, title: raw.title, body: raw.body ?? "" };
  };
  const before = await metadata();
  const result: SuiteEvidence = { candidate: before.candidate, changes: [], patches: [], acceptanceSources: [], gaps: [], complete: true };
  const rawPages: unknown[] = [];
  // Read the whole changed-file list (up to the planning input's 1,000 paths): a cut-off list is the one retrieval
  // gap that runs the full fallback, so large PRs must not hit it. Patch text stays bounded and only gets noted.
  let patchGapsOmitted = 0;
  const patchGap = (gap: string) => {
    if (result.gaps!.length < PATCH_GAP_LIMIT) result.gaps!.push(gap.slice(0, 400)); else patchGapsOmitted++;
  };
  for (let page = 1; page <= FILE_PAGES; page++) {
    let rows: { filename?: string; previous_filename?: string; status?: string; patch?: string; additions?: number; deletions?: number }[];
    try { rows = await read(`${base}/files?per_page=${FILE_PAGE_SIZE}&page=${page}`, FILE_PAGE_BYTES); }
    catch (error) {
      if (!(error instanceof ResponseReadLimitError)) throw error;
      result.complete = false; result.gaps!.push("changed_file_response_budget_exhausted");
      rawPages.push({ page, gap: "changed_file_response_budget_exhausted" });
      break;
    }
    if (!Array.isArray(rows) || rows.length > FILE_PAGE_SIZE) throw new Error("invalid_file_page");
    rawPages.push(rows);
    for (const row of rows) {
      const status = row.status === "removed" ? "deleted" : row.status === "copied" ? "added" : row.status;
      if (!["added", "modified", "renamed", "deleted"].includes(status ?? "")) throw new Error("unknown_file_status");
      result.changes.push({ status: status as SuiteEvidence["changes"][number]["status"], path: row.filename!, ...(status === "renamed" ? { oldPath: row.previous_filename } : {}) });
      if (typeof row.patch === "string" && row.patch.length <= 3500 && result.patches.length < 100) {
        result.patches.push({ path: row.filename!, patch: row.patch });
        const lines = row.patch.split("\n");
        if (lines.filter(line => line.startsWith("+") && !line.startsWith("+++" )).length !== row.additions ||
          lines.filter(line => line.startsWith("-") && !line.startsWith("---")).length !== row.deletions) {
          result.complete = false; patchGap(`patch_completeness_unverified:${row.filename}`);
        }
      }
      else { result.complete = false; patchGap(`patch_unavailable_or_oversized:${row.filename}`); }
    }
    if (rows.length < FILE_PAGE_SIZE) break;
    if (page === FILE_PAGES) { result.complete = false; result.gaps!.push("changed_file_budget_exhausted"); }
  }
  if (patchGapsOmitted) result.gaps!.push(`patch_gaps_omitted:${patchGapsOmitted}`);
  const after = await metadata();
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("candidate_or_acceptance_changed_during_collection");
  for (const [name, text] of [["title", before.title], ["body", before.body]]) {
    if (!text.trim()) continue;
    if (text.length <= 3500) result.acceptanceSources.push({ source: `github:${repository.fullName}:pr:${pullRequestNumber}:${name}`, text });
    else { result.complete = false; result.gaps!.push(`acceptance_${name}_budget_exhausted`); }
  }
  result.sourceDigest = await registryDigest(JSON.stringify({ metadata: before, pages: rawPages }));
  // Preserve statuses/paths; discard oversized aggregate text explicitly, never silently shorten it.
  if (new TextEncoder().encode(JSON.stringify(result)).length > 60 * 1024) {
    result.patches = []; result.complete = false; result.gaps!.push("aggregate_patch_budget_exhausted");
  }
  return suiteEvidenceSchema.parse(result);
}

/** `blobSha` is the Git blob identity of a found file (absent from brokers that predate it). */
export type GitHubManifestBlob = { status: "found"; text: string; blobSha?: string } | { status: "missing" | "invalid"; reason: string };

/** Read ordinary Git blobs only; never follow symlinks, download URLs or mutable refs. */
export async function getGitHubManifestBlob(config: GitHubAppConfig, installationId: number,
  repository: GitHubRepositoryRef, candidate: string, path: string): Promise<GitHubManifestBlob> {
  if (!registryBindingSchema.shape.candidateCommit.safeParse(candidate).success || !registryPath.safeParse(path).success) throw badRequest("Manifest reads require a full candidate SHA and safe relative path.");
  const parts = path.split("/");
  if (parts.length > 20) return { status: "invalid", reason: "Manifest path exceeds 20 segments." };
  const { headers, base } = await contentsReader(config, installationId, repository);
  let tree = candidate;
  for (let index = 0; index < parts.length; index++) {
    const response = await githubFetch(config, `${base}/git/trees/${tree}`, { headers });
    const data = JSON.parse(await boundedGitHubText(response, 2 * 1024 * 1024)) as {
      truncated?: boolean; tree?: { path: string; type: string; mode: string; sha: string; size?: number }[]
    };
    if (data.truncated || !Array.isArray(data.tree)) throw new GitHubApiError("GitHub tree listing is incomplete.");
    const entry = data.tree.find(row => row.path === parts[index]);
    if (!entry) return { status: "missing", reason: "Configured manifest path is absent at this candidate." };
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(entry.sha)) throw new GitHubApiError("GitHub returned an invalid object identity.");
    if (index < parts.length - 1) {
      if (entry.type !== "tree" || entry.mode !== "040000") return { status: "invalid", reason: "Manifest parents must be Git directories." };
      tree = entry.sha;
      continue;
    }
    if (entry.type !== "blob" || !["100644", "100755"].includes(entry.mode)) return { status: "invalid", reason: "Manifest must be an ordinary Git file, not a symlink or submodule." };
    if (!Number.isSafeInteger(entry.size) || entry.size! < 0 || entry.size! > REGISTRY_MAX_BYTES) return { status: "invalid", reason: "Manifest exceeds 256 KiB or has no size." };
    const blob = await githubFetch(config, `${base}/git/blobs/${entry.sha}`, { headers: { ...headers, Accept: "application/vnd.github.raw+json" } });
    try {
      const text = await boundedGitHubText(blob, REGISTRY_MAX_BYTES);
      if (new TextEncoder().encode(text).byteLength !== entry.size) throw new GitHubApiError("GitHub returned an incomplete manifest blob.");
      return { status: "found", text, blobSha: entry.sha };
    }
    catch (error) { if (error instanceof GitHubTextEncodingError || error instanceof RangeError) return { status: "invalid", reason: "Manifest must be UTF-8 and at most 256 KiB." }; throw error; }
  }
  throw new GitHubApiError("No manifest path supplied.");
}

class GitHubTextEncodingError extends Error {}

/** A `contents: read` token pinned to this one repository, as request headers plus the repository API path. */
async function contentsReader(config: GitHubAppConfig, installationId: number, repository: GitHubRepositoryRef) {
  const token = await createInstallationToken(config, installationId, { repositoryId: repository.id, permissions: { contents: "read" } });
  return { headers: { Authorization: `Bearer ${token}` }, base: repositoryPath(repository.fullName) };
}

// Look up the stable account ID first. A renamed or recycled handle must never grant another user access.
export async function getPreflightWriter(config: GitHubAppConfig, installationId: number,
  repository: GitHubRepositoryRef, githubUserId: number, pullRequestNumber?: number) {
  const token = await createInstallationToken(config, installationId, {
    repositoryId: repository.id,
    permissions: {
      administration: "read",
      metadata: "read",
      ...(pullRequestNumber ? { pull_requests: "read" } : {})
    }
  });
  const read = async (path: string) => {
    const response = await githubFetch(config, path, { headers: { Authorization: `Bearer ${token}` }, redirect: "error" }, true);
    if (response.status === 404) return null;
    return JSON.parse(await boundedGitHubText(response, 1024 * 1024));
  };
  const base = repositoryPath(repository.fullName);
  if (pullRequestNumber) {
    const pr = await read(`${base}/pulls/${pullRequestNumber}`);
    if (pr?.base?.repo?.id !== repository.id || pr?.head?.repo?.id !== repository.id) return { status: "fork" } as const;
  }
  const user = await read(`/user/${githubUserId}`);
  if (user?.type === "User" && user.id === githubUserId && typeof user.login === "string" && GITHUB_USER_LOGIN.test(user.login)) {
    const result = await read(`${base}/collaborators/${user.login}/permission`);
    if (result?.user?.id === githubUserId && result.user.login === user.login &&
      ["write", "maintain", "admin"].includes(result.permission)) {
      return { status: "writer", login: user.login as string } as const;
    }
  }
  return { status: "not_writer" } as const;
}

/** Finds a repository the installation can reach by owner/name (case-insensitive), with its default branch. */
export async function lookupGitHubRepository(config: GitHubAppConfig, installationId: number, fullName: string) {
  const wanted = fullName.trim().toLowerCase();
  const found = (await listGitHubRepositories(config, installationId)).find(repository => repository.fullName.toLowerCase() === wanted);
  if (!found) throw Object.assign(new Error(`${fullName} is not available to the connected GitHub App installation. Add it to the installation first.`), { status: 404 });
  return { id: found.id, fullName: found.fullName, defaultBranch: found.defaultBranch || "main" };
}

/**
 * Resolves a branch (the default branch when omitted) to its full head commit SHA. The token is scoped to
 * `contents: read` on this repository alone, like the manifest read that usually follows.
 */
export async function getGitHubBranchHead(config: GitHubAppConfig, installationId: number, repository: GitHubRepositoryRef, branch?: string) {
  if (branch !== undefined && !SAFE_BRANCH_PATTERN.test(branch)) throw badRequest("The branch name is invalid.");
  const { headers, base } = await contentsReader(config, installationId, repository);
  let name = branch;
  if (!name) {
    const metadata = await (await githubFetch(config, base, { headers })).json() as { id?: number; default_branch?: string };
    if (metadata.id !== repository.id || !metadata.default_branch) throw new GitHubApiError("GitHub did not return the expected repository.");
    name = metadata.default_branch;
  }
  const response = await githubFetch(config, `${base}/git/ref/heads/${branchPath(name)}`, { headers }, true);
  if (response.status === 404) throw Object.assign(new Error(`Branch ${name} does not exist in ${repository.fullName}.`), { status: 404 });
  const ref = await response.json() as { object?: { sha?: string; type?: string } };
  if (ref.object?.type !== "commit" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(ref.object.sha || "")) throw new GitHubApiError("GitHub did not return a branch head commit.");
  return { commit: ref.object.sha!, branch: name };
}

export type GitHubFileWrite = { branch: string; path: string; content: string; message: string; expectedBlobSha: string | null };

/**
 * Creates or replaces one .json file on a branch with the Contents API and returns the new commit and blob.
 * The `contents: write` token is minted for this call alone and pinned to this repository, whose identity is
 * re-read with it before the write. GitHub refusals come back as 403 (the App may not write) or 409 (branch
 * protection, rulesets, or a file that changed since `expectedBlobSha`), naming the branch. Never opens a
 * pull request.
 */
export async function writeGitHubRepositoryFile(config: GitHubAppConfig, installationId: number, repository: GitHubRepositoryRef, file: GitHubFileWrite) {
  if (!SAFE_BRANCH_PATTERN.test(file.branch)) throw badRequest("The branch name is invalid.");
  if (!/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.json$/.test(file.path) || file.path.split("/").some(part => part === "." || part === "..")) throw badRequest("Only a repository-relative .json file can be written.");
  if (file.expectedBlobSha !== null && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(file.expectedBlobSha)) throw badRequest("expectedBlobSha must be a Git blob SHA or null.");
  const where = `branch ${file.branch} of ${repository.fullName}`;
  let token: string;
  try { token = await createInstallationToken(config, installationId, { repositoryId: repository.id, permissions: { contents: "write" } }); }
  catch (error) {
    if (error instanceof GitHubApiError && error.httpStatus === 422) throw Object.assign(new Error(`The GitHub App installation does not grant contents: write on ${repository.fullName}, so Bugspray cannot write to ${where}.`), { status: 403, code: "github_permission_missing" });
    throw error;
  }
  const headers = { Authorization: `Bearer ${token}` };
  const base = repositoryPath(repository.fullName);
  const metadata = await (await githubFetch(config, base, { headers })).json() as { id?: number; full_name?: string };
  if (metadata.id !== repository.id || metadata.full_name?.toLowerCase() !== repository.fullName.toLowerCase()) {
    throw Object.assign(new Error(`${repository.fullName} does not match repository ${repository.id} in the connected installation.`), { status: 403, code: "repository_scope_mismatch" });
  }
  try {
    const response = await githubFetch(config, `${base}/contents/${file.path.split("/").map(encodeURIComponent).join("/")}`, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ message: file.message, content: base64Utf8(file.content), branch: file.branch, ...(file.expectedBlobSha ? { sha: file.expectedBlobSha } : {}) })
    });
    const body = await response.json() as { content?: { sha?: string }; commit?: { sha?: string } };
    if (!body.commit?.sha || !body.content?.sha) throw new GitHubApiError("GitHub did not return the written commit.");
    return { commit: body.commit.sha, blobSha: body.content.sha };
  } catch (error) {
    if (!(error instanceof GitHubApiError) || !error.httpStatus) throw error;
    const detail = error.message.replace(/^GitHub rejected the request:?\s*/, "").replace(/\.$/, "");
    if ([403, 404].includes(error.httpStatus)) throw Object.assign(new Error(`GitHub refused the write to ${where} (${detail}). Grant the App contents: write and allow it to push to this branch.`), { status: 403, code: "github_write_forbidden" });
    if ([409, 422].includes(error.httpStatus)) throw Object.assign(new Error(`GitHub rejected the write to ${where} (${detail}). Branch protection or a ruleset may require a pull request, or the file changed since it was read.`), { status: 409, code: "github_write_rejected" });
    throw error;
  }
}

const SAFE_BRANCH_PATTERN = /^(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._/-]{1,200}$/;
function branchPath(branch: string) { return branch.split("/").map(encodeURIComponent).join("/"); }
function base64Utf8(text: string) {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function boundedGitHubText(response: Response, limit: number) {
  const bytes = await boundedBytes(response, limit);
  // Preserve BOM bytes in the digest/text; JSON parsing rejects a BOM rather than losing bytes.
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new GitHubTextEncodingError("GitHub text is not valid UTF-8."); }
}

/**
 * Opens the repository archive at a commit, as a response whose body is still unread so the caller
 * can stream it. The gate reads the tree at the head SHA to work out which routes a change reaches,
 * which is why it needs `contents: read` at all; the token is pinned to this one repository like
 * every other call here.
 *
 * The archive is never buffered. Returning the `Response` rather than its bytes is the whole point:
 * a repository tarball is arbitrarily large and both the worker and the broker hand the body on as
 * a stream at constant memory.
 */
export async function getGitHubRepositoryTarball(
  config: GitHubAppConfig,
  installationId: number,
  repository: GitHubRepositoryRef,
  ref: string
): Promise<Response> {
  if (!COMMIT_SHA_PATTERN.test(ref)) throw new GitHubApiError("The repository archive ref must be a commit SHA.");
  const token = await createInstallationToken(config, installationId, {
    repositoryId: repository.id,
    permissions: { contents: "read" }
  });
  // The timer only ever guards the wait for headers. It is cleared as soon as a response is in
  // hand, so the body that is returned streams for as long as it needs to.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ARCHIVE_HEADERS_TIMEOUT_MS);
  try {
    // GitHub answers this endpoint with a 302 to a short-lived, pre-signed codeload URL, and fetch
    // would follow it automatically. We follow it by hand instead, and deliberately do not carry
    // the Authorization header across: the redirect target authenticates with the signed token in
    // its own URL, so the installation token buys nothing there. Whether a runtime strips
    // Authorization on a cross-origin redirect is a Fetch-spec detail each implementation has to
    // get right, and `apiUrl` is deployment-configurable -- an installation token is not something
    // to hand to whatever host a redirect names on the strength of that.
    const response = await githubFetch(config, `${repositoryPath(repository.fullName)}/tarball/${ref}`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "manual",
      signal: controller.signal
    });
    const location = response.status >= 300 && response.status < 400
      ? response.headers.get("location") || ""
      : "";
    // A 2xx means the archive came back inline rather than by redirect, which a GitHub Enterprise
    // host or a proxy may do. Its body is already the stream we want.
    if (!location) {
      if (response.ok) return response;
      throw new GitHubApiError("GitHub did not return a repository archive location.");
    }
    const archiveUrl = new URL(location, `${config.apiUrl}/`);
    if (archiveUrl.protocol !== "https:") {
      throw new GitHubApiError("The repository archive location is not an HTTPS URL.");
    }
    const archive = await fetch(archiveUrl, {
      headers: { "User-Agent": GITHUB_USER_AGENT },
      signal: controller.signal
    });
    if (!archive.ok) throw await githubApiError(archive, archiveUrl.pathname);
    return archive;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Finds a check run bugspray already opened for this run, matched on the external id it stamps on
 * every check run it creates. Creating the check run and persisting its id are two steps, so
 * without this a failure between them would strand the created check run as queued on the pull
 * request forever and mint a second one on the next attempt.
 */
export async function findGitHubCheckRun(
  config: GitHubAppConfig,
  installationId: number,
  repository: GitHubRepositoryRef,
  input: { name: string; headSha: string; externalId: string }
): Promise<GitHubCheckRun | null> {
  if (!COMMIT_SHA_PATTERN.test(input.headSha)) throw new GitHubApiError("The check run head commit is invalid.");
  const query = new URLSearchParams({ check_name: input.name, per_page: "100" });
  const response = await githubFetch(
    config,
    `${repositoryPath(repository.fullName)}/commits/${input.headSha}/check-runs?${query}`,
    { headers: { Authorization: `Bearer ${await checksToken(config, installationId, repository)}` } }
  );
  const body = await response.json() as { check_runs?: Array<{ external_id?: string }> };
  const match = (body.check_runs || []).find((checkRun) => checkRun.external_id === input.externalId);
  return match ? asCheckRun(match) : null;
}

/**
 * Opens the gate's check run on the head commit. The token is scoped to `checks: write` on this
 * repository alone so the gate cannot reuse the issue-creation path's permissions.
 */
export async function createGitHubCheckRun(
  config: GitHubAppConfig,
  installationId: number,
  repository: GitHubRepositoryRef,
  input: {
    name: string;
    headSha: string;
    status: GitHubCheckRunStatus;
    detailsUrl?: string;
    externalId?: string;
    output?: GitHubCheckRunOutput;
  }
): Promise<GitHubCheckRun> {
  if (!COMMIT_SHA_PATTERN.test(input.headSha)) throw new GitHubApiError("The check run head commit is invalid.");
  const response = await githubFetch(config, `${repositoryPath(repository.fullName)}/check-runs`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${await checksToken(config, installationId, repository)}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      name: input.name,
      head_sha: input.headSha,
      status: input.status,
      ...(input.detailsUrl ? { details_url: input.detailsUrl } : {}),
      ...(input.externalId ? { external_id: input.externalId } : {}),
      ...(input.output ? { output: checkRunOutput(input.output) } : {})
    })
  });
  return asCheckRun(await response.json());
}

/** Advances an existing check run to in_progress, or completes it with a conclusion and summary. */
export async function updateGitHubCheckRun(
  config: GitHubAppConfig,
  installationId: number,
  repository: GitHubRepositoryRef,
  checkRunId: number,
  input: {
    status: GitHubCheckRunStatus;
    conclusion?: GitHubCheckRunConclusion;
    detailsUrl?: string;
    output?: GitHubCheckRunOutput;
  }
): Promise<GitHubCheckRun> {
  if (!Number.isSafeInteger(checkRunId) || checkRunId < 1) throw new GitHubApiError("The check run id is invalid.");
  if (input.status === "completed" && !input.conclusion) {
    throw new GitHubApiError("A completed check run requires a conclusion.");
  }
  const response = await githubFetch(config, `${repositoryPath(repository.fullName)}/check-runs/${checkRunId}`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${await checksToken(config, installationId, repository)}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      status: input.status,
      ...(input.conclusion ? { conclusion: input.conclusion } : {}),
      ...(input.detailsUrl ? { details_url: input.detailsUrl } : {}),
      ...(input.output ? { output: checkRunOutput(input.output) } : {})
    })
  });
  return asCheckRun(await response.json());
}

function checksToken(config: GitHubAppConfig, installationId: number, repository: GitHubRepositoryRef) {
  return createInstallationToken(config, installationId, {
    repositoryId: repository.id,
    permissions: { checks: "write" }
  });
}

export type GitHubComment = {
  id: number;
  url: string;
  body: string;
};

/**
 * Reads the pull request's conversation comments. The gate keeps exactly one comment per pull
 * request, and re-triggering opens a new run, so the existing comment is recovered from the
 * thread rather than assumed to be recorded locally.
 */
export async function listGitHubPullRequestComments(
  config: GitHubAppConfig,
  installationId: number,
  repository: GitHubRepositoryRef,
  pullRequestNumber: number
): Promise<GitHubComment[]> {
  const token = await pullRequestsToken(config, installationId, repository);
  const comments: GitHubComment[] = [];
  let page = 1;
  while (page <= COMMENT_PAGE_LIMIT) {
    const response = await githubFetch(
      config,
      `${repositoryPath(repository.fullName)}/issues/${pullRequestNumber}/comments?per_page=100&page=${page}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const rows = await response.json() as Array<{ id?: number; html_url?: string; body?: string | null }>;
    if (!Array.isArray(rows)) throw new GitHubApiError("GitHub did not return the expected comment list.");
    for (const row of rows) {
      if (Number.isSafeInteger(row.id) && row.html_url) {
        comments.push({ id: row.id!, url: row.html_url, body: row.body || "" });
      }
    }
    if (rows.length < 100) return comments;
    page += 1;
  }
  return comments;
}

export async function createGitHubPullRequestComment(
  config: GitHubAppConfig,
  installationId: number,
  repository: GitHubRepositoryRef,
  pullRequestNumber: number,
  body: string
): Promise<GitHubComment> {
  const response = await githubFetch(
    config,
    `${repositoryPath(repository.fullName)}/issues/${pullRequestNumber}/comments`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await pullRequestsToken(config, installationId, repository)}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ body: body.slice(0, COMMENT_BODY_MAX_LENGTH) })
    }
  );
  return asComment(await response.json());
}

/** Rewrites the gate's existing comment. Returns null when it no longer exists. */
export async function updateGitHubPullRequestComment(
  config: GitHubAppConfig,
  installationId: number,
  repository: GitHubRepositoryRef,
  commentId: number,
  body: string
): Promise<GitHubComment | null> {
  if (!Number.isSafeInteger(commentId) || commentId < 1) throw new GitHubApiError("The comment id is invalid.");
  try {
    const response = await githubFetch(
      config,
      `${repositoryPath(repository.fullName)}/issues/comments/${commentId}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${await pullRequestsToken(config, installationId, repository)}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ body: body.slice(0, COMMENT_BODY_MAX_LENGTH) })
      }
    );
    return asComment(await response.json());
  } catch (error) {
    if (error instanceof GitHubApiError && error.notFound) return null;
    throw error;
  }
}

/**
 * The gate only ever comments on pull requests, so the token asks for pull request write rather
 * than the broader issue write the finding-to-issue path uses.
 */
function pullRequestsToken(config: GitHubAppConfig, installationId: number, repository: GitHubRepositoryRef) {
  return createInstallationToken(config, installationId, {
    repositoryId: repository.id,
    permissions: { pull_requests: "write" }
  });
}

function asComment(body: unknown): GitHubComment {
  const result = body as { id?: number; html_url?: string; body?: string | null };
  if (!Number.isSafeInteger(result.id) || !result.id || !result.html_url) {
    throw new GitHubApiError("GitHub did not return the expected comment.");
  }
  return { id: result.id, url: result.html_url, body: result.body || "" };
}

function checkRunOutput(output: GitHubCheckRunOutput) {
  return {
    title: output.title.slice(0, CHECK_RUN_TITLE_MAX_LENGTH),
    summary: output.summary.slice(0, CHECK_RUN_SUMMARY_MAX_LENGTH),
    ...(output.text ? { text: output.text.slice(0, CHECK_RUN_TEXT_MAX_LENGTH) } : {})
  };
}

function asCheckRun(body: unknown): GitHubCheckRun {
  const result = body as { id?: number; html_url?: string };
  if (!Number.isSafeInteger(result.id) || !result.id || !result.html_url) {
    throw new GitHubApiError("GitHub did not return the expected check run.");
  }
  return { id: result.id, url: result.html_url };
}

/**
 * Mints an installation token. A scope narrows the token to one repository and the permissions
 * that call needs, so the check run path never carries issue write access and the issue path
 * never carries check write access.
 */
export async function createInstallationToken(
  config: GitHubAppConfig,
  installationId: number,
  scope?: { repositoryId: number; permissions: Record<string, "read" | "write"> }
) {
  const response = await githubFetch(config, `/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${await createGitHubAppJwt(config)}`,
      "Content-Type": "application/json"
    },
    body: scope === undefined
      ? undefined
      : JSON.stringify({ repository_ids: [scope.repositoryId], permissions: scope.permissions })
  });
  const body = await response.json() as { token?: string };
  if (!body.token) throw new GitHubApiError("GitHub did not return an installation access token.");
  return body.token;
}

async function createGitHubAppJwt(config: GitHubAppConfig) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const payload = base64Url(new TextEncoder().encode(JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: config.appId })));
  const input = `${header}.${payload}`;
  const keyBytes = pemBytes(config.privateKey);
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      "pkcs8",
      keyBytes,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"]
    );
  } catch {
    throw new Error("BUGSPRAY_GITHUB_APP_PRIVATE_KEY could not be imported as a PKCS#8 RSA key.");
  }
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(input));
  return `${input}.${base64Url(new Uint8Array(signature))}`;
}

async function githubFetch(
  config: GitHubAppConfig,
  pathname: string,
  init: RequestInit,
  allowNotFound = false
) {
  const response = await fetch(`${config.apiUrl}${pathname}`, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": GITHUB_USER_AGENT,
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
      ...init.headers
    },
    // A caller streaming a response body brings its own signal, because this one covers the whole
    // exchange and would cut a healthy download short. Every other call wants the flat 15s.
    signal: init.signal || AbortSignal.timeout(15_000)
  });
  // A caller that opted out of automatic redirects asked for the 3xx itself; handing it the
  // "GitHub rejected the request" path instead would turn a normal redirect into an error.
  if (response.ok || (allowNotFound && response.status === 404) ||
    (init.redirect === "manual" && response.status >= 300 && response.status < 400)) return response;
  throw await githubApiError(response, pathname);
}

/** The one place a failed GitHub response is turned into a diagnosable error. */
async function githubApiError(response: Response, pathname: string) {
  // Read the body as text first. GitHub answers most failures with JSON carrying a
  // `message`, but an edge rejection -- abuse detection, a secondary rate limit, a
  // blocked caller -- answers with HTML and no message at all. Parsing straight to
  // JSON discarded exactly the cases that are hardest to diagnose, leaving only
  // "with HTTP 403" and no way to tell why.
  const text = await response.text().catch(() => "");
  let message = "";
  try {
    message = String((JSON.parse(text) as { message?: string }).message || "");
  } catch {
    message = "";
  }
  // x-github-request-id is what GitHub support needs to identify a blocked request.
  const requestId = response.headers.get("x-github-request-id") || "";
  const detail = message || (text ? `${text.replace(/\s+/g, " ").trim().slice(0, 200)}` : "no response body");
  console.error(
    `GitHub ${response.status} for ${pathname}`,
    JSON.stringify({
      requestId,
      contentType: response.headers.get("content-type"),
      rateLimitRemaining: response.headers.get("x-ratelimit-remaining"),
      retryAfter: response.headers.get("retry-after"),
      detail
    })
  );
  return new GitHubApiError(
    `GitHub rejected the request${message ? `: ${message}` : ` with HTTP ${response.status}`}.`,
    response.status
  );
}

class GitHubApiError extends Error {
  status = 502;
  /** True when GitHub reported the resource gone, which a caller may treat as a recoverable state. */
  notFound: boolean;

  constructor(message: string, readonly httpStatus = 0) {
    super(message);
    this.notFound = httpStatus === 404 || httpStatus === 410;
  }
}

function repositoryPath(fullName: string) {
  const [owner, name, extra] = fullName.split("/");
  if (!owner || !name || extra) throw new GitHubApiError("The selected GitHub repository is invalid.");
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

function pemBytes(value: string) {
  const encoded = value
    .replace("-----BEGIN PRIVATE KEY-----", "")
    .replace("-----END PRIVATE KEY-----", "")
    .replace(/\s/g, "");
  try {
    const binary = atob(encoded);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    throw new Error("BUGSPRAY_GITHUB_APP_PRIVATE_KEY must contain valid base64 PEM data.");
  }
}

function base64Url(value: Uint8Array) {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
