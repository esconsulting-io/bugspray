import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { PrSuiteReport } from "../../shared/pr-suite-report.js";
import type { SuitePlan } from "../../shared/suite-planning.js";
import { api } from "./api";
import { Badge, Card, CardContent, CardHeader, CardTitle, Skeleton } from "./components/ui";

export function PrSuiteValidation({ runId }: { runId: string }) {
  const [report, setReport] = useState<PrSuiteReport | null>(null), [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController(); setReport(null); setError("");
    void api<PrSuiteReport>(`/api/pr-runs/${encodeURIComponent(runId)}/suite-validation`, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setReport(value); })
      .catch(() => { if (!controller.signal.aborted) setError("Suite validation evidence is unavailable. No suite pass can be established."); });
    return () => controller.abort();
  }, [runId]);
  return <Card data-testid="pr-suite-validation"><CardHeader><CardTitle>Automated suite validation</CardTitle></CardHeader><CardContent className="space-y-4 text-sm">
    {error ? <p role="alert">{error}</p> : report ? <SuiteValidationReport report={report} /> : <Skeleton aria-label="Loading suite validation" className="h-24" />}
  </CardContent></Card>;
}
const labels: Record<string, string> = { passed: "Passed", failed: "Failed", blocked: "Blocked", not_run: "Not run", superseded: "Superseded", invalidated: "Invalidated", cancelled: "Cancelled", partial: "Incomplete" };
export function SuiteOutcome({ status }: { status: string }) {
  return <Badge className={status === "passed" ? "border-emerald-200 bg-emerald-50 text-emerald-800" : status === "failed" ? "border-red-200 bg-red-50 text-red-800" : "border-slate-200 bg-slate-50 text-slate-700"}>{labels[status] || status.replaceAll("_", " ")}</Badge>;
}
function Details({ title, children }: { title: string; children: ReactNode }) {
  return <details className="rounded-md border border-slate-200 p-3"><summary className="cursor-pointer font-medium text-slate-700">{title}</summary><div className="mt-3 space-y-3 break-words">{children}</div></details>;
}
function Identity({ value }: { value: unknown }) {
  return <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all rounded bg-slate-50 p-3 text-xs">{JSON.stringify(value, null, 2)}</pre>;
}
function Messages({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null;
  return <div><h4 className="font-medium text-slate-700">{title}</h4><ul className="mt-1 list-disc space-y-1 pl-5 text-slate-600">{items.map((item, i) => <li key={i}>{item}</li>)}</ul></div>;
}
const reasonLabels = { trusted_mandatory_smoke: "Mandatory smoke", trusted_explicit_dependency: "Dependency rule", trusted_conservative_fallback: "Conservative fallback", registered_change_match: "Registered change path", planner: "Agent addition" };
function PlanDetails({ plan }: { plan: SuitePlan }) {
  return <div className="space-y-3">
    <p>Proposed subset: {plan.selectedSuites.length} suites. Full observation inventory: {plan.observationSuiteIds.length} suites. Execution evidence: <strong>Not run</strong>.</p>
    <ul className="space-y-2">{plan.selectedSuites.map(s => <li className="rounded border border-slate-200 p-3" key={s.suiteId}>
      <strong>{s.suiteId}</strong> <span className="text-slate-500">· Selected, execution reported separately</span>
      <ul className="mt-2 space-y-1">{s.reasons.map((r, i) => <li key={i}><span className="font-medium">{reasonLabels[r.source]}</span>: {r.detail}{r.evidenceIds.length > 0 && <span className="block text-xs text-slate-500">Evidence: {r.evidenceIds.join(", ")}</span>}</li>)}</ul>
    </li>)}</ul>
    <Messages title="Planning blockers" items={plan.blockers} /><Messages title="Broadening and fallback" items={[...(plan.fallback ? ["Conservative fallback applied"] : []), ...plan.decisions]} />
    <Messages title="Coverage and provider gaps" items={[...plan.gaps, ...(plan.input.providerSources?.gaps || [])]} /><Messages title="Planner diagnostics" items={plan.plannerIssues} />
    <Details title="Plan identity, evidence and budgets"><Identity value={{ id: plan.id, identity: plan.identity, policy: plan.policy, modelVersion: plan.modelVersion, promptVersion: plan.promptVersion, budgets: plan.budgets, observationSuiteIds: plan.observationSuiteIds, evidence: plan.input.evidence, providerSources: plan.input.providerSources }} /></Details>
    <Details title="Exact historical workflow definitions">
      <p>Workflow links describe intended coverage. They do not establish exhaustive verification. Saved expectations below belong to this plan; later catalog edits do not replace them.</p>
      {plan.exactDefinitions.length === 0 && <p>No exact definitions were resolved.</p>}
      {plan.exactDefinitions.map(ref => {
        const saved = plan.input.catalog?.items.find(i => i.workflowId === ref.workflowId && i.definitionId === ref.definitionId);
        return <div key={`${ref.workflowId}:${ref.definitionId}`}>
        <Link className="text-blue-700 hover:underline" to={`/products/${plan.identity.scope.productId}/workflows/${ref.workflowId}?definitionId=${ref.definitionId}`}>Workflow {ref.workflowId}</Link>
        <p className="break-all text-xs">Definition {ref.definitionId}</p>
        {saved?.definition ? <div className="mt-2 space-y-2 rounded bg-slate-50 p-3">
          <h5 className="font-medium">{saved.definition.name} · Saved version {saved.definition.sequence}</h5>
          <p><strong>Behavior:</strong> {saved.definition.behavior}</p><p><strong>Expected result:</strong> {saved.definition.expectedResult}</p>
          {saved.definition.prerequisites && <p><strong>Prerequisites:</strong> {saved.definition.prerequisites}</p>}
          <ol className="list-decimal space-y-1 pl-5">{saved.definition.steps.map((step, index) => <li key={index}>{step}</li>)}</ol>
        </div> : <p>Saved definition content unavailable.</p>}
      </div>; })}
      <Identity value={{ catalogStatus: plan.input.catalog?.status || "unavailable", omittedWorkflows: plan.input.catalog?.omittedWorkflowCount, unresolved: plan.input.catalog?.items.filter(i => i.status !== "resolved") }} />
    </Details>
    <Details title="Proposed acceptance scenarios without registered automation"><p>Advisory suggestions only. These are not executed tests or browser observations.</p><Messages title="Scenarios" items={plan.advisoryScenarios.map(s => `${s.description} (evidence: ${s.evidenceIds.join(", ")})`)} />{!plan.advisoryScenarios.length && <p>No additional scenarios proposed.</p>}</Details>
  </div>;
}
export function ciEvidenceLink(repository: string, url: string, runId: string): string | null {
  try { const parsed = new URL(url); return parsed.origin === "https://github.com" && !parsed.username && !parsed.password && parsed.pathname.startsWith(`/${repository}/actions/runs/${runId}`) && /^\/(?:attempts\/[1-3]\/?)?$|^$/.test(parsed.pathname.slice(`/${repository}/actions/runs/${runId}`.length)) ? url : null; } catch { return null; }
}
export function SuiteValidationReport({ report }: { report: PrSuiteReport }) {
  return <>
    <div className="rounded-md border border-blue-100 bg-blue-50 p-3 text-blue-950"><strong>Observation mode</strong><p>Observation requires full established suite execution while the proposed subset is evaluated. Selection does not mean execution or success. CI retains merge-policy enforcement; this report cannot skip tests or authorize a merge.</p></div>
    <p className="break-all text-xs text-slate-500">{report.repository} #{report.pullRequestNumber} · Candidate {report.candidate}</p>
    <Messages title="Validation unavailable or incomplete" items={report.blockers} />
    <h3 className="font-semibold text-slate-800">Suite selection</h3>
    {!report.plans.length && <p>No exact persisted plan is available. Selected suites and historical definitions are unverified.</p>}
    {report.plans.map(entry => <Details key={entry.plan.id} title={`Plan ${entry.plan.id.slice(0, 12)} · ${entry.freshness} · ${entry.plan.status}`}><Messages title="Freshness" items={entry.reasons} /><PlanDetails plan={entry.plan} /></Details>)}
    <h3 className="font-semibold text-slate-800">Actual CI execution</h3>
    {!report.ci.attempts.length && <p>No CI execution evidence is available. Suites are not run or remain unverified; no pass is established.</p>}
    {report.ci.attempts.map(attempt => <section key={attempt.request.requestId} className="space-y-3 rounded-lg border border-slate-200 p-3">
      <div className="flex flex-wrap items-center gap-2"><h4 className="font-medium">Attempt {attempt.request.attempt} · Plan {attempt.request.planId.slice(0, 12)}</h4><SuiteOutcome status={attempt.status} /></div>
      <p className="text-xs text-slate-600">Delivery: {attempt.deliveryStatus.replaceAll("_", " ")} · Candidate <code className="break-all">{attempt.request.identity.candidate.headCommit}</code></p>
      <Messages title="Execution blockers" items={attempt.blockers} />
      <div className="overflow-x-auto" tabIndex={0} role="region" aria-label={`Suite outcomes for attempt ${attempt.request.attempt}`}><table className="w-full min-w-[40rem] text-left text-xs"><caption className="sr-only">Actual per-suite outcomes for attempt {attempt.request.attempt}</caption><thead><tr><th className="p-2">Suite</th><th className="p-2">Selection</th><th className="p-2">Current evidence</th><th className="p-2">CI reported historically</th></tr></thead><tbody>{attempt.suites.map(s => {
        const historical = attempt.receipt?.suites.find(h => h.suiteId === s.suiteId);
        return <tr key={s.suiteId} className="border-t border-slate-100"><th scope="row" className="p-2 font-medium">{s.suiteId}</th><td className="p-2">{attempt.request.selectedSuiteIds.includes(s.suiteId) ? "Proposed subset" : "Full-suite observation"}</td><td className="p-2"><SuiteOutcome status={s.status} /></td><td className="p-2">{historical ? `${labels[historical.reportedStatus] || historical.reportedStatus} · ${historical.tests} tests · ${historical.skipped} skipped · ${historical.durationMs} ms` : "No receipt"}</td></tr>;
      })}</tbody></table></div>
      {attempt.receipt && <p className="text-xs">CI run {attempt.receipt.runId} · CI run attempt {attempt.receipt.runAttempt} · {ciEvidenceLink(report.repository, attempt.receipt.artifactUrl, attempt.receipt.runId) ? <a className="text-blue-700 hover:underline" href={ciEvidenceLink(report.repository, attempt.receipt.artifactUrl, attempt.receipt.runId)!} target="_blank" rel="noreferrer">CI logs, traces and artifacts</a> : "Evidence link unavailable or invalid"}</p>}
      <Details title="Request, preview, services and evidence identity"><Identity value={{ requestId: attempt.request.requestId, planId: attempt.request.planId, identity: attempt.request.identity, adapterRevision: attempt.request.trustedAdapterRevision, environment: attempt.request.environment, evidenceDigest: attempt.evidenceDigest, receiptStatus: attempt.receipt?.status, receiptReason: attempt.receipt?.reason }} /></Details>
    </section>)}
    {report.ci.hasMore && <p>Attempt history is limited to 30 entries. Additional evidence remains in CI artifacts.</p>}
    <p className="text-xs text-slate-500">Cancellation is shown only when reported by the CI provider. The current CI receipt contract does not supply cancellation outcomes; missing receipts remain not run or unverified.</p>
  </>;
}
