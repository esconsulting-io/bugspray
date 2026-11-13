import { RECORDS_WORKFLOW_NAME, RECORDS_WORKFLOW_URL, recordsRunTitle, recordsRunUrl, type AutomaticCheck, type AutomaticCheckRequest } from "../../shared/automatic-check.js";
import type { SuiteCiReport } from "../../shared/suite-ci-delivery.js";
import type { RegistryScope } from "../../shared/suite-registry.js";
import { failureCode } from "./automatic-pr-evidence.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";

export type RecordsRunLookup = (requestIds: string[]) => Promise<Map<string, NonNullable<AutomaticCheckRequest["run"]>>>;
/** Which workflow carries the evidence and which run links may be shown. Defaults to the Syncly Records pilot. */
export type AutomaticCheckDisplay = { runTitle(requestId: string): string; runUrl(url: string | null | undefined): string | null; workflowUrl: string; workflowName: string };
const recordsDisplay: AutomaticCheckDisplay = { runTitle: recordsRunTitle, runUrl: recordsRunUrl, workflowUrl: RECORDS_WORKFLOW_URL, workflowName: RECORDS_WORKFLOW_NAME };

/**
 * One PR commit's check for the report page. The stored work row is read first, so the verdict
 * survives GitHub outages; the CI report and run links are best-effort enrichment.
 */
export async function readAutomaticCheck(context: { store: SuiteRegistryStore; scope: RegistryScope; pr: number; candidate: string;
  report?: () => Promise<SuiteCiReport | null>; runs?: RecordsRunLookup; display?: AutomaticCheckDisplay }): Promise<AutomaticCheck | null> {
  const { store, scope, pr } = context, display = context.display ?? recordsDisplay, key = [scope.workspaceId, scope.repository, scope.productId, pr];
  const where = "workspace_id=? AND repository=? AND product_id=? AND pull_request_number=?";
  const work = await store.all(`SELECT candidate_commit,state,reason,request_id,created_at,updated_at FROM automatic_pr_work WHERE ${where} ORDER BY updated_at DESC LIMIT 20`, key);
  const row = work.find(w => w.candidate_commit === context.candidate); if (!row) return null;
  const requests: AutomaticCheckRequest[] = (await store.all(`SELECT candidate_commit,request_id,created_at FROM automatic_pr_requests WHERE ${where} ORDER BY created_at DESC LIMIT 30`, key))
    .map(r => ({ requestId: String(r.request_id), candidate: String(r.candidate_commit), createdAt: String(r.created_at), runTitle: display.runTitle(String(r.request_id)), blockers: [], suites: [] }));
  const requestId = row.request_id == null ? null : String(row.request_id), unavailable: string[] = [];
  let attempt: AutomaticCheck["attempt"] = null, attemptError: string | null = null;
  if (context.report && requests.length) {
    try {
      for (const found of (await context.report())?.attempts ?? []) {
        const request = requests.find(r => r.requestId === found.request.requestId); if (!request) continue;
        const suites = found.suites.map(s => ({ suiteId: s.suiteId, status: s.status })), url = display.runUrl(found.receipt?.artifactUrl);
        Object.assign(request, { status: found.status, deliveryStatus: found.deliveryStatus, blockers: found.blockers, suites });
        if (found.receipt && url) request.run = { runId: Number(found.receipt.runId), status: "completed", conclusion: found.receipt.status, url };
        if (found.request.requestId === requestId) attempt = { status: found.status, blockers: found.blockers, suites, runUrl: url, deliveryStatus: found.deliveryStatus };
      }
    } catch (error) { attemptError = failureCode(error); unavailable.push(`ci_report:${attemptError}`); }
  }
  // A run that failed before uploading a result has no receipt; find it by its dispatch title.
  const missing = requests.filter(r => !r.run).map(r => r.requestId);
  if (context.runs && missing.length) {
    try { const found = await context.runs(missing); for (const r of requests) if (!r.run && found.has(r.requestId)) r.run = found.get(r.requestId); }
    catch (error) { unavailable.push(`records_runs:${failureCode(error)}`); }
  }
  if (attempt && !attempt.runUrl) attempt.runUrl = requests.find(r => r.requestId === requestId)?.run?.url ?? null;
  return { pullRequestNumber: pr, candidate: context.candidate, repository: scope.repository, state: String(row.state), reason: row.reason == null ? null : String(row.reason),
    createdAt: String(row.created_at), updatedAt: String(row.updated_at), requestId, attempt, attemptError,
    history: { requests, workflowUrl: display.workflowUrl, workflowName: display.workflowName, unavailable,
      commits: work.filter((w, i) => w.candidate_commit !== context.candidate && work.findIndex(o => o.candidate_commit === w.candidate_commit) === i).map(w => ({ candidate: String(w.candidate_commit), state: String(w.state), reason: w.reason == null ? null : String(w.reason), updatedAt: String(w.updated_at) })) } };
}
