import { useEffect, useState } from "react";
import { ArrowRight, Clock3, Link2 } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import type { CandidateInventoryList, CandidateInventoryView } from "@shared/suite-inventory-import";
import type { RegisteredSuite } from "@shared/suite-registry";
import { catalogApi } from "./catalog-api";
import { api, errorMessage } from "./api";
import { CatalogBreadcrumbs, CatalogButton, CatalogPageHeading, CatalogSheet, CatalogDialog, CatalogStatus } from "./catalog-ui";

import { SuiteDiscoveryDialog } from "./suite-discovery";

const labels: Record<string, string> = { ready: "Inventory imported", missing: "Manifest missing", invalid: "Manifest rejected", provider_unavailable: "Repository provider unavailable", superseded: "Candidate superseded", not_imported: "Pending inventory", disabled: "Automatic import disabled", configuration_error: "Inventory configuration needs attention", scope_mismatch: "Repository binding differs" };
const messages: Record<string, [string, string]> = {
  missing: ["No manifest at this commit.", "Check the configured path in the repository. Add the file there and update the PR."],
  invalid: ["Declarations couldn’t be imported.", "Review the validation details and update the PR."],
  not_imported: ["No import for this exact candidate.", "Wait for its PR delivery, or retry that delivery after configuration is enabled."],
  disabled: ["Automatic discovery is disabled.", "Open discovery settings to connect a repository to a product. Workspace administrators can enable discovery."],
  configuration_error: ["Configuration needs attention.", "Open discovery settings to check the repository-to-product binding and manifest path."],
  scope_mismatch: ["Repository binding differs.", "This snapshot is not available through the currently configured repository and product scope."],
  provider_unavailable: ["Repository provider unavailable.", "Refresh status to retry the repository lookup."]
};
const freshness: Record<string, string> = { current: "Current when checked", superseded: "Historical candidate", unverified: "Freshness unknown" };
function Checked({ value }: { value?: string }) { const date = value ? new Date(value) : null; return <>{date && Number.isFinite(date.valueOf()) ? date.toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : "Not checked"}</>; }
function Badge({ children, accent = false }: { children: React.ReactNode; accent?: boolean }) { return <CatalogStatus tone={accent ? "accent" : "neutral"} className={`suite-badge${accent ? " suite-badge-accent" : ""}`}>{children}</CatalogStatus>; }
export function InventoryNotice({ data }: { data: CandidateInventoryView }) {
  const message = messages[data.status];
  return <>{message && <section className="suite-notice"><div>{labels[data.status] || data.status}</div><div className="suite-notice-body"><h2>{message[0]}</h2><p>{message[1]}</p>{data.reason && <p role="alert">{data.reason}</p>}</div></section>}
    {data.freshness === "superseded" && <p className="suite-freshness">This is no longer the PR head. Keep this snapshot readable. It cannot represent the newer candidate.</p>}
    {data.freshness === "unverified" && <p className="suite-freshness">Current PR head couldn’t be verified. The inventory is readable, but its relationship to the latest PR commit is unknown.</p>}
  </>;
}
export function SnapshotList({ data, productName = "Product unavailable" }: { data: CandidateInventoryList; productName?: string }) {
  if (!data.scope && data.status !== "enabled") return <InventoryNotice data={data}/>;
  return <><div className="suite-binding"><div><span>{data.scope?.repository}</span><span>Product <span>{productName}</span></span><code>{data.manifestPath}</code></div><Badge accent={data.status === "enabled"}>{data.status === "enabled" ? "Automatic discovery" : labels[data.status] || data.status}</Badge></div>
    <section className="suite-snapshots"><h2>Recent snapshots</h2><p>Open a candidate to inspect its suites and check whether it is still the PR head.</p>
      {data.status !== "enabled" && <InventoryNotice data={data} />}
      {data.status === "enabled" && !data.candidates.length && <section className="suite-notice"><div className="suite-notice-body"><h2>No candidate imports yet.</h2><p>Opening or updating a PR will discover <code>{data.manifestPath}</code>.</p></div></section>}
      {!!data.candidates.length && <div className="suite-table-scroll"><div className="suite-snapshot-table"><div className="suite-snapshot-row suite-snapshot-columns"><span>Pull request</span><span>Candidate</span><span>Import status</span><span>Checked</span></div>{data.candidates.map(row => <Link className="suite-snapshot-row" key={`${row.pullRequestNumber}:${row.candidateCommit}`} to={`/suite-inventory?${new URLSearchParams({candidate:row.candidateCommit,pr:String(row.pullRequestNumber),...(data.scope ? {repository:data.scope.repository} : {})})}`}><strong>PR #{row.pullRequestNumber}</strong><code>{row.candidateCommit.slice(0,12)}</code><span><Badge accent={row.status === "ready"}>{labels[row.status] || row.status}</Badge></span><span><Checked value={row.checkedAt}/></span><ArrowRight size={16}/></Link>)}</div></div>}
    </section><p className="suite-footnote">An imported inventory describes available suites. Execution results stay with the existing PR experience.</p></>;
}
function ManifestLink({ data }: { data: CandidateInventoryView }) {
  if (!data.scope || !data.candidateCommit || !data.manifestPath) return null;
  const url = `https://github.com/${data.scope.repository}/blob/${encodeURIComponent(data.candidateCommit)}/${data.manifestPath.split("/").map(encodeURIComponent).join("/")}`;
  return <a className="suite-manifest-link" href={url} target="_blank" rel="noreferrer"><ArrowRight size={16}/>View manifest at this commit</a>;
}
export function SuiteDeclaration({ suite, data, pr }: { suite: RegisteredSuite; data: CandidateInventoryView; pr: number }) {
  return <div className="suite-declaration"><div className="suite-declaration-identifiers"><div><label>SUITE ID</label><code>{suite.id}</code></div><div><label>CANDIDATE</label><code title={data.candidateCommit}>{data.candidateCommit?.slice(0,12)} · PR #{pr}</code></div></div>
    <section><h3>Declared CI locator</h3><div className="suite-locator"><code>{suite.runner.workflow}</code><code>job: {suite.runner.job} · suite: {suite.runner.suite}</code></div></section>
    <div className="suite-declaration-pair"><section><h3>Fixtures</h3>{suite.fixtures.length ? suite.fixtures.map(item => <div key={item.id}><code>{item.id} · {item.version}</code><p>{item.description}</p></div>) : <p>None declared</p>}</section><section><h3>Environment</h3>{suite.environment.length ? suite.environment.map(item => <div key={item.service}><code>{item.service} · {item.revision}</code><p>{item.description}</p></div>) : <p>None declared</p>}</section></div>
    <section className="suite-workflow-references"><div><h3>Workflow references</h3><Badge>{suite.workflowIds.length} declared</Badge></div><p>Catalog resolution is pending. These IDs are declarations from this candidate’s manifest.</p><ul>{suite.workflowIds.map(id => <li key={id}><code>{id}</code></li>)}</ul>{!suite.workflowIds.length && <p>None declared</p>}</section>
    <footer><p>Read-only declaration · This is not a test result.</p><ManifestLink data={data}/></footer></div>;
}
function CopyProvenance({ value, label }: { value?: string | null; label: string }) {
  const [message, setMessage] = useState("");
  return <div><button type="button" className="suite-copy-provenance" title={value || "Unavailable"} disabled={!value} onClick={async () => {
    try { await navigator.clipboard.writeText(value!); setMessage(`${label} copied`); }
    catch { setMessage(`Copy unavailable. ${label}: ${value}`); }
  }}>{label}<Link2 size={14} strokeWidth={1.6}/></button>{message && <span className="suite-copy-feedback" role="status">{message}</span>}</div>;
}
export function CandidateDetails({ data, productName = "Product unavailable", onSelect }: { data: CandidateInventoryView; productName?: string; onSelect: (suite: RegisteredSuite) => void }) {
  const suites = data.inventory?.manifest.suites;
  return <><div className="suite-candidate-status"><Badge accent={data.status === "ready"}>{labels[data.status] || data.status}</Badge>{data.freshness && <Badge>{freshness[data.freshness] || data.freshness}</Badge>}<span>Checked <Checked value={data.checkedAt}/></span></div>
    <div className="suite-provenance"><div><label>REPOSITORY / PRODUCT</label><span title={`Product ID: ${data.scope?.productId || "Unavailable"} · Workspace: ${data.scope?.workspaceId || "Unavailable"}`}>{data.scope?.repository || "Unavailable"} / {productName}<span className="sr-only"> · Product ID: {data.scope?.productId || "Unavailable"} · Workspace: {data.scope?.workspaceId || "Unavailable"}</span></span></div><div><label>MANIFEST AT THIS COMMIT</label><code>{data.manifestPath || "Unavailable"}</code></div><div><label>PROVENANCE</label><div className="suite-provenance-actions"><CopyProvenance value={data.candidateCommit} label="Full commit"/><CopyProvenance value={data.manifestDigest} label="SHA-256"/></div></div></div>
    <InventoryNotice data={data}/>{suites && <section className="suite-declared"><header><h2>Declared suites <Badge>{suites.length}</Badge></h2><span>Read-only · Edit declarations in the repository</span></header>{suites.length ? suites.map(suite => <button className="suite-declared-row" key={suite.id} onClick={() => onSelect(suite)}><span><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="17" rx="3"/><path d="m7 10 2 2 4-4M7 17h10"/></svg></span><span><strong>{suite.name}</strong><small>{suite.description}</small></span><span>{suite.workflowIds.length} declared workflow reference{suite.workflowIds.length === 1 ? "" : "s"}</span><ArrowRight size={16}/></button>) : <div className="suite-notice"><div className="suite-notice-body"><h2>No suites declared</h2><p>This manifest declares no suites. An empty inventory is not evidence of adequate validation.</p></div></div>}</section>}
    <p className="suite-footnote">{data.freshness === "current" && <>Exact candidate matched the PR head when checked. Refresh to verify freshness again.<br/></>}Registration does not establish that tests ran or passed.</p></>;
}
export function SuiteInventoryPage() {
  const [params] = useSearchParams();
  const candidate = params.get("candidate"), pr = Number(params.get("pr")), repository = params.get("repository");
  const exact = !!candidate && Number.isSafeInteger(pr) && pr > 0;
  const [product, setProduct] = useState<{ id: string; name: string } | null>(null);
  const [list, setList] = useState<CandidateInventoryList | null>(null);
  const [data, setData] = useState<CandidateInventoryView | null>(null);
  const [error, setError] = useState(""); const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<RegisteredSuite | null>(null); const [help, setHelp] = useState(false);
  const [discovery, setDiscovery] = useState(false);
  useEffect(() => { let active = true; setError(""); setList(null); setData(null); setSelected(null);
    const request = exact ? `/api/suite-inventories/${encodeURIComponent(candidate)}?${new URLSearchParams({pr:String(pr),...(repository ? {repository} : {})})}` : "/api/suite-inventories";
    api<CandidateInventoryList | CandidateInventoryView>(request).then(value => { if (active) { if (exact) setData(value as CandidateInventoryView); else setList(value as CandidateInventoryList); } }).catch(reason => { if (active) setError(errorMessage(reason)); }); return () => { active = false; };
  }, [candidate, pr, repository, exact, revision]);
  const productId = (data || list)?.scope?.productId;
  useEffect(() => { const controller = new AbortController(); setProduct(null); if (productId) catalogApi.get(productId, controller.signal).then(value => { if (!controller.signal.aborted) setProduct({id:productId,name:value.name}); }).catch(() => { if (!controller.signal.aborted) setProduct({id:productId,name:"Product unavailable"}); }); return () => controller.abort(); }, [productId]);
  const productName = product && product.id === productId ? product.name : productId ? "Loading product…" : "Product unavailable";
  return <div className="suite-catalog"><CatalogBreadcrumbs items={[{label:"Catalog",to:"/products"},{label:"Test suites",...(exact ? {to:"/suite-inventory"} : {})},...(exact ? [{label:`PR #${pr}`}] : [])]}/><CatalogPageHeading title={exact ? `PR #${pr}` : "Test suites"} description={exact ? `Suite declarations for candidate ${candidate.slice(0,12)}.` : "Named groups of automated checks, declared in your repository."} actions={<>{!exact && <CatalogButton onClick={() => setDiscovery(true)}>{list?.status === "disabled" ? "Set up discovery" : "Discovery settings"}</CatalogButton>}<CatalogButton variant="secondary" onClick={() => setRevision(value => value + 1)}><Clock3 size={16}/>{exact ? "Refresh status" : "Refresh"}</CatalogButton></>}/>
    {!exact && <button className="suite-help-link" onClick={() => setHelp(true)}>How test suites connect<ArrowRight size={13}/></button>}
    <div className={!exact ? "suite-overview-content" : undefined}>
      {error ? <section className="suite-notice"><div className="suite-notice-body"><h2>Inventory unavailable</h2><p role="alert">{error}</p><CatalogButton variant="secondary" onClick={() => setRevision(value => value + 1)}>Try again</CatalogButton></div></section> : data ? <CandidateDetails data={data} productName={productName} onSelect={setSelected}/> : list ? <SnapshotList data={list} productName={productName}/> : <div className="suite-loading" role="status" aria-label="Loading suite inventory"><span/><span/><span/>Loading {exact ? "exact-candidate inventory" : "candidate imports"}…</div>}
    </div>
    <SuiteDiscoveryDialog open={discovery} onClose={() => setDiscovery(false)} onSaved={() => { setDiscovery(false); setRevision(value => value + 1); }}/>
    <CatalogSheet open={!!selected} onClose={() => setSelected(null)} title={selected?.name || "Test suite"} description={selected?.description} className="suite-declaration-sheet" width={624}>{selected && data && <SuiteDeclaration suite={selected} data={data} pr={pr}/>}</CatalogSheet>
    <CatalogDialog open={help} onClose={() => setHelp(false)} title="How test suites connect" description="From product behavior to repository-owned checks." width={680} className="suite-help-dialog" footer={<><p className="suite-help-caution">Workflow links connect declarations to expected behavior.<br/>An import does not mean the tests ran or passed.</p><CatalogButton onClick={() => setHelp(false)}>Got it</CatalogButton></>}>
      <p className="suite-help-definition">A test suite is a named group of automated checks, such as “Records and saved views”. The tests stay in your repository.</p>
      <div className="suite-help-hierarchy"><strong>Product → Area → Workflow</strong><p>Products describe applications. Areas group parts of a product. Workflows describe the behavior expected in an area.</p></div>
      <ol className="suite-help-steps">{[
        ["Connect the repository to a product", "An administrator configures which repository and suite manifest belong to the product."],
        ["Declare suites in the repository", "The manifest lists suites and the workflow IDs they reference. A suite can reference workflows across the product’s areas."],
        ["Import a snapshot for each PR commit", "When a PR is opened or updated, Bugspray reads the manifest for that exact commit and displays its suite inventory."]
      ].map(([title,description],index) => <li key={title}><span>{index+1}</span><div><h3>{title}</h3><p>{description}</p></div></li>)}</ol>
    </CatalogDialog>
  </div>;
}
