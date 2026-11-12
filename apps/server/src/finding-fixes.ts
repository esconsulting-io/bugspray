import { randomUUID } from "node:crypto";
import type express from "express";
import type { Finding, FindingActivityActor, FindingFixState, FindingStatus } from "../../shared/types.js";
import { findingPath } from "../../shared/findings.js";
import type { CatalogStore } from "./catalog-store.js";
import { findingActivityActor } from "./finding-activity.js";
import { launchCursorFix, type FixAgentConfig } from "./fix-agent.js";
import { HttpError } from "./validation.js";

export type FindingFixDependencies = {
  store: CatalogStore;
  publicUrl: string;
  fixAgent: FixAgentConfig | null;
  getFinding: (id: string) => Finding | null | Promise<Finding | null>;
  updateFinding: (id: string, body: Record<string, unknown>, actor: FindingActivityActor, expectedStatus?: FindingStatus) => Promise<Finding>;
};

/** Web and Slack requests share the database claim, including uncertain provider outcomes. */
export function createFindingFixes(deps: FindingFixDependencies) {
  async function requireFinding(id: string) {
    const finding = await deps.getFinding(id);
    if (!finding || finding.archivedAt) throw new HttpError(404, "Finding unavailable.");
    return finding;
  }

  async function state(id: string): Promise<FindingFixState> {
    const finding = await requireFinding(id);
    const [run] = await deps.store.all("SELECT status, agent_url, pr_url FROM finding_fix_runs WHERE finding_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1", [finding.id]);
    return {
      available: Boolean(deps.fixAgent),
      eligible: ["open", "needs_review", "in_progress"].includes(finding.status),
      run: run ? { status: run.status as NonNullable<FindingFixState["run"]>["status"],
        agentUrl: run.agent_url ? String(run.agent_url) : null, pullRequestUrl: run.pr_url ? String(run.pr_url) : null } : null
    };
  }

  async function start(id: string, actor: FindingActivityActor, requestId: string = randomUUID()): Promise<{ started: boolean; state: FindingFixState }> {
    const finding = await requireFinding(id);
    if (!deps.fixAgent) throw new HttpError(409, "A workspace admin must configure the fix agent and repository before using Fix.");
    if (!["open", "needs_review", "in_progress"].includes(finding.status)) throw new HttpError(409, "This finding is already closed.");
    const inserted = await deps.store.all(`INSERT OR IGNORE INTO finding_fix_runs (id, finding_id, requested_by, status, created_at)
      SELECT ?, id, ?, 'starting', ? FROM findings WHERE id=? AND archived_at IS NULL
      AND status IN ('open','needs_review','in_progress') RETURNING id`, [requestId, actor.id, new Date().toISOString(), finding.id]);
    if (!inserted.length) return { started: false, state: await state(finding.id) };
    let launched;
    try {
      launched = await launchCursorFix(deps.fixAgent, finding, deps.publicUrl + findingPath(finding.publicNumber));
    } catch (error) {
      // A lost response may have started a paid agent; keep the durable lock until reconciled.
      await deps.store.batch([{ sql: "UPDATE finding_fix_runs SET status=? WHERE id=?",
        values: [error instanceof HttpError && error.status === 422 ? "failed" : "unknown", requestId] }]);
      throw error;
    }
    await deps.store.batch([{ sql: "UPDATE finding_fix_runs SET status='running', agent_id=?, run_id=?, agent_url=? WHERE id=?",
      values: [launched.agentId, launched.runId, launched.agentUrl, requestId] }]);
    if (["open", "needs_review"].includes(finding.status)) {
      try { await deps.updateFinding(finding.id, { status: "in_progress" }, actor, finding.status); }
      catch (error) {
        // Preserve a teammate's status change while the provider was starting.
        if (!(error instanceof HttpError) || error.status !== 409) throw error;
      }
    }
    return { started: true, state: await state(finding.id) };
  }
  return { state, start, requireFinding };
}

/** Register after API authentication; tenant authorization enforces reviewer access to launches. */
export function registerFindingFixRoutes(app: express.Express, fixes: ReturnType<typeof createFindingFixes>) {
  app.get("/api/findings/:id/fix", async (req, res) => {
    res.json(await fixes.state(String(req.params.id)));
  });
  app.post("/api/findings/:id/fix", async (req, res) => {
    const result = await fixes.start(String(req.params.id), findingActivityActor(res.locals));
    res.status(result.started ? 201 : 200).json(result.state);
  });
}
