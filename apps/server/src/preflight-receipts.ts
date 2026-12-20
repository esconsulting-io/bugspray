import {
  preflightConfigSchema, preflightKeySchema, preflightReceiptSchema, preflightSubmissionSchema,
  type PreflightConfig, type PreflightReceipt, type PreflightSubmission
} from "../../shared/preflight.js";
import { REGISTRY_MAX_BYTES, registryScopeSchema } from "../../shared/suite-registry.js";
import type { McpOAuthIdentity } from "./mcp-oauth.js";
import type { getPreflightWriter } from "./github-app.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

export type PreflightAccess = {
  config: unknown;
  writer(githubUserId: number, pullRequestNumber?: number): ReturnType<typeof getPreflightWriter>;
};

function missingCheck(config: PreflightConfig, submission: PreflightSubmission) {
  const passed = new Set(submission.checks.filter(c => c.exitCode === 0).map(c => c.name));
  return config.eligibleChecks.find(name => !passed.has(name));
}

// D1 limits the size of a single row. Keep coverage out of the indexed metadata and
// split on character boundaries so a multi-byte code point always round-trips.
function coverageChunks(text: string) {
  const chunks: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + 384 * 1024);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

// The server supplies the tenant, installation access and authenticated MCP actor.
// A submission cannot select its own policy, identity or timestamp.
export function createPreflightReceipts(context: {
  workspaceId: string;
  store: SuiteRegistryStore;
  access(repository: string): Promise<PreflightAccess | null>;
  now?: () => number;
}) {
  const workspace = registryScopeSchema.shape.workspaceId.parse(context.workspaceId);
  const { store, now = Date.now } = context;

  async function requirePolicy(repository: string) {
    const access = await context.access(repository);
    if (!access) throw new Error("preflight_repository_not_installed");
    if (!access.config) throw new Error("preflight_disabled");
    const config = preflightConfigSchema.parse(access.config);
    if (!config.enabled) throw new Error("preflight_disabled");
    return { access, config };
  }

  async function reusableChecks(repository: string, checks: string[]) {
    const rows = await store.all(`SELECT check_name FROM preflight_drift
      WHERE workspace_id=? AND repository=? AND cleared_at IS NULL
      GROUP BY check_name HAVING COUNT(*) >= 2`, [workspace, repository]);
    const paused = new Set(rows.map(row => row.check_name));
    return checks.filter(name => !paused.has(name));
  }

  async function recordWithChecks(actor: McpOAuthIdentity, input: unknown) {
    const submission = preflightSubmissionSchema.parse(input);
    const { repository, headRepository, pullRequestNumber, checks } = submission;
    if (headRepository !== repository) throw new Error("preflight_fork");
    if (checks.some(c => c.exitCode !== 0)) throw new Error("preflight_check_failed");
    const [member] = await store.all(
      `SELECT github_user_id FROM preflight_members JOIN tenant_memberships USING (email)
       WHERE workspace_id = ? AND email = ?`, [workspace, actor.email]);
    if (!actor.email || !member) throw new Error("preflight_unlinked_user");
    const githubUserId = Number(member.github_user_id);
    const { access, config } = await requirePolicy(repository);
    if (config.manifestPath !== submission.manifestPath) throw new Error("preflight_wrong_manifest");
    const missing = missingCheck(config, submission);
    if (missing) throw new Error(`preflight_missing_check: ${missing}`);
    const writer = await access.writer(githubUserId, pullRequestNumber);
    if (writer.status === "fork") throw new Error("preflight_fork");
    if (writer.status !== "writer") throw new Error("preflight_not_writer");

    const coveredChecks = await reusableChecks(repository, config.eligibleChecks);
    const recordedAt = now();
    const receipt = preflightReceiptSchema.parse({ ...submission, id: crypto.randomUUID(),
      actorId: actor.id, actorEmail: actor.email, githubUserId, githubLogin: writer.login,
      recordedAt: new Date(recordedAt).toISOString() });
    const { lcov, ...metadata } = receipt;
    const json = JSON.stringify(metadata);
    if (new TextEncoder().encode(json).length > REGISTRY_MAX_BYTES) throw new Error("preflight_metadata_too_large");
    const chunks = lcov === undefined ? [] : coverageChunks(lcov);
    // Recheck the mapping in the atomic insert. A concurrent unlink or reassignment
    // leaves the required user ID null and rolls back the whole batch.
    await store.batch([{
      sql: `INSERT INTO preflight_receipts
        (id, workspace_id, repository, merged_tree_sha, manifest_digest, recorded_at, github_user_id, metadata, coverage_chunks)
        VALUES (?, ?, ?, ?, ?, ?, (SELECT github_user_id FROM preflight_members
          WHERE workspace_id = ? AND email = ? AND github_user_id = ?), ?, ?)`,
      values: [receipt.id, workspace, repository, receipt.mergedTreeSha, receipt.manifestDigest,
        recordedAt, workspace, actor.email, githubUserId, json, lcov === undefined ? null : chunks.length]
    }, ...chunks.map((chunk, index) => ({
      sql: "INSERT INTO preflight_coverage (receipt_id, position, content) VALUES (?, ?, ?)",
      values: [receipt.id, index, chunk]
    }))]);
    return { receipt, coveredChecks };
  }

  async function record(actor: McpOAuthIdentity, input: unknown): Promise<PreflightReceipt> {
    return (await recordWithChecks(actor, input)).receipt;
  }

  async function lookup(repositoryName: string, key: { mergedTreeSha: string; manifestDigest: string }, checks?: string[]): Promise<PreflightReceipt | null> {
    const repository = registryScopeSchema.shape.repository.parse(repositoryName);
    const { mergedTreeSha, manifestDigest } = preflightKeySchema.parse(key);
    const access = await context.access(repository);
    const policy = preflightConfigSchema.safeParse(access?.config);
    if (!policy.success || !policy.data.enabled) return null;
    const requested = checks ?? policy.data.eligibleChecks;
    if ((await reusableChecks(repository, requested)).length !== requested.length) return null;
    const time = now();
    const [row] = await store.all(
      `SELECT id, metadata, coverage_chunks, recorded_at FROM preflight_receipts
       WHERE workspace_id = ? AND repository = ? AND merged_tree_sha = ? AND manifest_digest = ?
         AND recorded_at BETWEEN ? AND ?
       ORDER BY recorded_at DESC, rowid DESC LIMIT 1`,
      [workspace, repository, mergedTreeSha, manifestDigest, time - policy.data.maxAgeHours * 3600000, time]);
    if (!row) return null;
    const data = JSON.parse(String(row.metadata));
    if (row.coverage_chunks !== null) {
      const chunks = await store.all(
        "SELECT position, content FROM preflight_coverage WHERE receipt_id = ? ORDER BY position", [String(row.id)]);
      if (chunks.length !== row.coverage_chunks || chunks.some((c, i) => c.position !== i)) throw new Error("preflight_incomplete_coverage");
      data.lcov = chunks.map(c => c.content).join("");
    }
    const receipt = preflightReceiptSchema.parse(data);
    if (receipt.id !== row.id || Date.parse(receipt.recordedAt) !== row.recorded_at ||
      receipt.repository !== repository || receipt.mergedTreeSha !== mergedTreeSha ||
      receipt.manifestDigest !== manifestDigest || policyMismatch(receipt, policy.data)) return null;
    return receipt;
  }

  // Before push, a caller may only know the tree. Keep this diagnostic read
  // separate from lookup, which always requires an exact manifest digest.
  async function inspect(repository: string, mergedTreeSha: string, manifestDigest?: string) {
    const { config } = await requirePolicy(repository);
    const time = now();
    const [row, previous] = await store.all(
      `SELECT id, metadata, recorded_at, coverage_chunks, manifest_digest FROM preflight_receipts
       WHERE workspace_id = ? AND repository = ? AND merged_tree_sha = ?
         ${manifestDigest ? "AND manifest_digest = ?" : ""} AND recorded_at <= ?
       ORDER BY recorded_at DESC, rowid DESC LIMIT 2`,
      [workspace, repository, mergedTreeSha, ...(manifestDigest ? [manifestDigest] : []), time]);
    const [other] = await store.all(
      `SELECT EXISTS(SELECT 1 FROM preflight_receipts
                     WHERE workspace_id = ? AND repository = ? AND merged_tree_sha <> ?) AS other_tree,
              EXISTS(SELECT 1 FROM preflight_receipts
                     WHERE workspace_id = ? AND repository = ? AND merged_tree_sha = ? AND manifest_digest <> ?) AS other_digest`,
      [workspace, repository, mergedTreeSha, workspace, repository, mergedTreeSha, manifestDigest ?? null]);
    const reasons: string[] = [];
    if (other.other_tree) reasons.push("Other receipts belong to a different merged tree.");
    if (other.other_digest) reasons.push("Other receipts for this tree have a different manifest digest.");
    if (!row) return { receipt: null, reasons: reasons.length ? reasons : ["No receipts recorded for this repository."] };
    if (Number(row.recorded_at) < time - config.maxAgeHours * 3600000) {
      return { receipt: null, reasons: ["The latest matching receipt has expired.", ...reasons] };
    }
    const receipt = preflightReceiptSchema.parse(JSON.parse(String(row.metadata)));
    if (receipt.id !== row.id || Date.parse(receipt.recordedAt) !== row.recorded_at ||
      receipt.repository !== repository || receipt.mergedTreeSha !== mergedTreeSha ||
      receipt.manifestDigest !== row.manifest_digest) throw new Error("preflight_invalid_receipt");
    const mismatch = policyMismatch(receipt, config);
    if (mismatch) return { receipt: null, reasons: [mismatch, ...reasons] };
    if (previous) reasons.push("A newer receipt supersedes earlier runs.");
    const coveredChecks = await reusableChecks(repository, config.eligibleChecks);
    if (coveredChecks.length < config.eligibleChecks.length) reasons.push("Checks paused for receipt drift require normal CI.");
    const { actorEmail, actorId, ...details } = receipt;
    return { receipt: { ...details, hasCoverage: row.coverage_chunks !== null }, coveredChecks, reasons };
  }
  // Historical evidence remains relevant after the receipt expires or policy changes.
  async function historical(repository: string, id: string) {
    const [row] = await store.all("SELECT metadata FROM preflight_receipts WHERE workspace_id=? AND repository=? AND id=?",
      [workspace, repository, id]);
    if (!row) throw new Error("Missing preflight receipt for recorded usage");
    const receipt = preflightReceiptSchema.parse(JSON.parse(String(row.metadata)));
    if (receipt.id !== id || receipt.repository !== repository) throw new Error("Inconsistent preflight evidence");
    return receipt;
  }
  return { record, recordWithChecks, lookup, inspect, historical };
}

function policyMismatch(receipt: PreflightReceipt, policy: PreflightConfig) {
  if (receipt.headRepository !== receipt.repository) return "The receipt is from a fork.";
  if (receipt.manifestPath !== policy.manifestPath) return "The configured manifest path has changed.";
  if (receipt.checks.some(c => c.exitCode !== 0)) return "A recorded check failed.";
  const missing = missingCheck(policy, receipt);
  if (missing) return `The receipt is missing a required check: ${missing}.`;
}
