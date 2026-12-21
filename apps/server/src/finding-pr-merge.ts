import type express from "express";
import type { LinkedPullRequestReadiness } from "../../shared/types.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import { HttpError } from "./validation.js";

/** Read-only PR metadata stays available without a personal GitHub session. */
export function registerFindingPrMergeRoute(app: express.Express, options: {
  store: SuiteRegistryStore;
  readiness: (installationId: number, url: string, sha: string) => Promise<LinkedPullRequestReadiness>;
}) {
  app.get("/api/repro-runs/:id/pull-request-readiness", async (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const [run] = await options.store.all(`SELECT r.verification_pull_request_url, r.verification_commit_sha
        FROM repro_runs r JOIN findings f ON f.id = r.finding_id
        WHERE r.id = ? AND f.archived_at IS NULL`, [String(req.params.id)]);
      if (!run) throw new HttpError(404, "Fix verification not found.");
      const url = String(run.verification_pull_request_url || "");
      const sha = String(run.verification_commit_sha || "");
      if (!url) throw new HttpError(409, "Link a fix PR before continuing.");
      const [settings] = await options.store.all("SELECT github_installation_id FROM settings WHERE id = 1", []);
      const installationId = Number(settings?.github_installation_id);
      if (!Number.isSafeInteger(installationId) || installationId < 1) throw new HttpError(409, "Connect GitHub in Settings before continuing.");
      res.json(await options.readiness(installationId, url, sha));
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (code === "auto_merge_permission_missing") return next(new HttpError(403, "GitHub denied access to PR readiness."));
      if (["manual_merge_invalid_link", "manual_merge_pr_mismatch", "manual_pr_readiness_unavailable", "auto_merge_head_moved"].includes(code))
        return next(new HttpError(409, "Could not verify the linked PR and current commit. Refresh before continuing."));
      next(error);
    }
  });
}
