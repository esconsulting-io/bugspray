import { SuiteWorkflowLinks } from "./catalog-suite-links";
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type { CandidateInventoryView, CandidateInventoryList } from "@shared/suite-inventory-import";
import { api, errorMessage } from "./api";
import { Button, Card, CardContent, CardHeader, CardTitle, EmptyState } from "./components/ui";

const labels: Record<string, string> = {
  scope_mismatch: "Repository binding differs",
  ready: "Inventory imported", missing: "Manifest missing", invalid: "Manifest rejected", provider_unavailable: "Repository provider unavailable",
  superseded: "Candidate superseded", not_imported: "Pending inventory", disabled: "Automatic import disabled", configuration_error: "Inventory configuration needs attention"
};
export function InventoryStatus({ data }: { data: CandidateInventoryView }) {
  const inventory = data.inventory;
  const [openSuites, setOpenSuites] = useState<Set<string>>(new Set());
  return <div className="space-y-3 text-sm" data-testid="candidate-inventory-status">
    <p className="font-medium">{labels[data.status] || data.status}</p>
    {data.status === "not_imported" && <p>No import has been recorded for this exact candidate. Await its PR delivery or retry that delivery after configuration is enabled.</p>}
    {data.status === "disabled" && <p>An administrator must configure a product binding to enable repository manifest discovery.</p>}
    {data.reason != null && <p role="alert" className="text-red-700">{String(data.reason)}</p>}
    {data.freshness === "superseded" && <p className="text-amber-800">This commit is no longer the PR head. This inventory is historical and cannot stand in for the new candidate.</p>}
    {data.freshness === "unverified" && <p className="text-amber-800">Current PR head could not be verified. Candidate freshness is unknown.</p>}
    {data.freshness === "current" && <p>Exact candidate matched the PR head when checked.</p>}
    {data.scope && <p>Repository: {data.scope.repository} · Product: <code>{data.scope.productId}</code> · Workspace: {data.scope.workspaceId}</p>}
    <dl className="space-y-1 break-all text-xs text-slate-600">
      {data.candidateCommit && <div><dt className="inline font-medium">Candidate: </dt><dd className="inline font-mono">{data.candidateCommit}</dd></div>}
      {data.manifestPath && <div><dt className="inline font-medium">Repository manifest: </dt><dd className="inline font-mono">{data.manifestPath}</dd></div>}
      {data.manifestDigest != null && <div><dt className="inline font-medium">SHA-256: </dt><dd className="inline font-mono">{String(data.manifestDigest)}</dd></div>}
    </dl>
    {inventory && <>
      <p>Repository-owned declarations only. Registration does not establish that tests ran or passed. Stable workflow references declare current intent; each validation must pin its exact saved definitions.</p>
      {inventory.manifest.suites.length === 0 ? <EmptyState>This manifest declares no suites. An empty inventory is not evidence of adequate validation.</EmptyState> :
        <ul className="space-y-2">{inventory.manifest.suites.map(suite => <li key={suite.id}><details className="rounded-md border border-slate-200 p-3" onToggle={e => { const open = e.currentTarget.open; setOpenSuites(previous => { const next = new Set(previous); if (open) next.add(suite.id); else next.delete(suite.id); return next; }); }}>
          <summary className="cursor-pointer font-medium">{suite.name} <code className="text-xs text-slate-500">{suite.id}</code></summary>
          <div className="mt-3 space-y-2">
            <p>{suite.description}</p>
            <p>Declared CI locator: <code>{suite.runner.workflow}</code> · Job: <code>{suite.runner.job}</code> · Suite: <code>{suite.runner.suite}</code></p>
            <p>Fixtures: {suite.fixtures.length ? suite.fixtures.map(f => `${f.id} (${f.version}): ${f.description}`).join("; ") : "None declared"}</p>
            <p>Environment: {suite.environment.length ? suite.environment.map(e => `${e.service} (${e.revision}): ${e.description}`).join("; ") : "None declared"}</p>
            <p>Declared workflow references: {suite.workflowIds.length ? suite.workflowIds.join(", ") : "None declared"}</p>{openSuites.has(suite.id) && <SuiteWorkflowLinks productId={inventory.productId} workflowIds={suite.workflowIds} />}
            <p className="text-xs text-slate-500">Edit declarations in {data.manifestPath} in {data.scope?.repository}.</p>
          </div>
        </details></li>)}</ul>}
    </>}
  </div>;
}
export function CandidateInventoryCard({ candidate, pr, repository }: { candidate: string; pr: number; repository?: string }) {
  const [data, setData] = useState<CandidateInventoryView | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    setData(null); setError("");
    api<CandidateInventoryView>(`/api/suite-inventories/${encodeURIComponent(candidate)}?pr=${pr}${repository ? `&repository=${encodeURIComponent(repository)}` : ""}`).then(result => { if (active) setData(result); }).catch(error => { if (active) setError(errorMessage(error)); });
    return () => { active = false; };
  }, [candidate, pr, repository, revision]);
  return <Card><CardHeader className="flex items-center justify-between"><CardTitle>Suite inventory</CardTitle><Button variant="ghost" onClick={() => setRevision(value => value + 1)}>Refresh inventory status</Button></CardHeader>
    <CardContent>{error ? <p role="alert">Inventory unavailable: {error}</p> : data ? <InventoryStatus data={data} /> : <p role="status">Loading exact-candidate inventory…</p>}</CardContent>
  </Card>;
}
export function SuiteInventoryPage() {
  const [params] = useSearchParams();
  const candidate = params.get("candidate"), pr = Number(params.get("pr"));
  const [list, setList] = useState<CandidateInventoryList | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { let active = true; api<CandidateInventoryList>("/api/suite-inventories").then(data => { if (active) setList(data); }).catch(error => { if (active) setError(errorMessage(error)); }); return () => { active = false; }; }, []);
  return <div className="space-y-4"><Card><CardHeader><CardTitle>Repository suite inventories</CardTitle></CardHeader><CardContent className="space-y-3 text-sm">
    <p>Recent candidate imports from the configured repository manifest. Open a snapshot to inspect its declarations and verify whether its candidate is still the PR head.</p>
    {list?.scope && <p>Repository: {list.scope.repository} · Product: <code>{list.scope.productId}</code> · Manifest: <code>{list.manifestPath}</code></p>}
    {error && <p role="alert">{error}</p>}
    {!list && !error && <p role="status">Loading candidate imports…</p>}
    {list && list.status !== "enabled" && <InventoryStatus data={list} />}
    {list?.status === "enabled" && list.candidates.length === 0 && <EmptyState>No candidate imports yet. Opening or updating a PR will discover {list.manifestPath}.</EmptyState>}
    <ul className="space-y-2">{list?.candidates.map(row => <li key={`${row.pullRequestNumber}:${row.candidateCommit}`}><Link className="text-blue-700 hover:underline" to={`/suite-inventory?candidate=${row.candidateCommit}&pr=${row.pullRequestNumber}`}>PR #{row.pullRequestNumber} · {row.candidateCommit.slice(0,12)} · {labels[row.status] || row.status}</Link></li>)}</ul>
  </CardContent></Card>{candidate && Number.isSafeInteger(pr) && pr > 0 && <CandidateInventoryCard key={`${candidate}:${pr}`} candidate={candidate} pr={pr} />}</div>;
}
