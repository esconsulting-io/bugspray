import { useEffect, useId, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type { Product, ProductArea, ProductAreaList, WorkflowList } from "@shared/catalog";
import { catalogApi } from "./catalog-api";
import { errorMessage } from "./api";
import { MenuSelect } from "./components/ui";
import { CatalogButton as Button, CatalogInput as Input, CatalogEmptyState as EmptyState, CatalogLoadingState, CatalogTable, CatalogRow } from "./catalog-ui";
import { Search } from "lucide-react";
import { CatalogWorkflowGlyph } from "./catalog-browsing-icons";
import { WorkflowActions } from "./catalog-workflow-actions";

export function WorkflowResults({ data, filtered, canAuthor, onChanged, includeArchived = false, areaScoped = false }: { data: WorkflowList; filtered: boolean; canAuthor: boolean; includeArchived?: boolean; areaScoped?: boolean; onChanged: () => void }) {
  return <CatalogTable className={`catalog-workflow-table${areaScoped ? " catalog-area-workflow-table" : ""}`} columns={areaScoped ? ["minmax(260px, 650fr)", "minmax(120px, 170fr)", "minmax(140px, 260fr)", 40] : ["minmax(260px, 530fr)", "minmax(160px, 250fr)", "minmax(180px, 275fr)", 65]}>
    <CatalogRow header height={42}><span>Workflow</span><span>{areaScoped ? "Saved version" : "Location"}</span><span>{areaScoped ? "Updated" : "Saved version"}</span><span>{areaScoped ? "" : "Actions"}</span></CatalogRow>
    {!data.items.length ? <EmptyState title={filtered ? "No matching workflows" : includeArchived ? "No workflows yet" : "No active workflows"} description={filtered ? "Try different words, change the area, or include archived records." : "Include archived workflows to find inactive records, or describe behavior and its expected result to start."} /> : data.items.map(w => <CatalogRow key={w.id} height={areaScoped ? 76 : 82} className={w.effectiveArchived ? "catalog-record-archived" : ""}>
      <div className="catalog-workflow-identity"><CatalogWorkflowGlyph /><div className="catalog-workflow-name"><Link to={`/products/${encodeURIComponent(w.productId)}/workflows/${encodeURIComponent(w.id)}`}>{w.name}</Link>{areaScoped && <span>Created by {w.author}</span>}</div></div>
      {areaScoped ? <><span className="catalog-area-workflow-version">Version {w.sequence}</span><div className="catalog-workflow-version"><span className="catalog-date">{new Date(w.updatedAt).toLocaleDateString("en-US", {month: "short", day: "numeric", year: "numeric"})}</span>{w.effectiveArchived && <span>{w.ownArchivedAt ? "Individually archived" : "Hidden by archived ancestor"}</span>}</div></> : <><span className="catalog-workflow-location"><Link to={`/products/${encodeURIComponent(w.productId)}`}>{w.productName}</Link> / <Link to={`/products/${encodeURIComponent(w.productId)}/areas/${encodeURIComponent(w.areaId)}`}>{w.areaName}</Link></span><div className="catalog-workflow-version"><span>Version {w.sequence}</span><span>Updated {new Date(w.updatedAt).toLocaleDateString("en-US", {month: "short", day: "numeric", year: "numeric"})}</span>{w.effectiveArchived && <span>{w.ownArchivedAt ? "Individually archived" : "Hidden by archived ancestor"}</span>}</div></>}

      <div className="catalog-row-end">{canAuthor && <WorkflowActions workflow={w} onSaved={onChanged} />}</div>
    </CatalogRow>)}
  </CatalogTable>;
}

export function WorkflowBrowser({ product, area, canAuthor, onChanged, toolbarVisible = true, toolbarId }: { product: Product; area?: ProductArea; canAuthor: boolean; onChanged?: () => void; toolbarVisible?: boolean; toolbarId?: string }) {
  const [params, setParams] = useSearchParams(), uid = useId();
  const query = params.get("query") ?? "", areaId = area?.id ?? params.get("areaId") ?? "";
  const cursor = params.get("cursor"), includeArchived = params.get("includeArchived") === "true";
  const [draft, setDraft] = useState(query), [data, setData] = useState<WorkflowList | null>(null), [error, setError] = useState(""), [revision, refresh] = useState(0);
  const [areas, setAreas] = useState<ProductAreaList | null>(null), [areaCursor, setAreaCursor] = useState<string | null>(null), [areaError, setAreaError] = useState(""), [selectedArea, setSelectedArea] = useState<ProductArea | null>(null);
  const update = (values: Record<string, string | null>) => { const next = new URLSearchParams(params); if (!area) next.set("tab", "workflows"); next.delete("cursor"); if ("includeArchived" in values) next.delete("areaCursor"); for (const [key, value] of Object.entries(values)) value ? next.set(key, value) : next.delete(key); setParams(next); };
  useEffect(() => { setDraft(query); }, [query]);
  useEffect(() => {
    const controller = new AbortController(); setData(null); setError("");
    void catalogApi.listWorkflows(product.id, areaId || undefined, cursor, controller.signal, includeArchived, query).then(value => { if (!controller.signal.aborted) setData(value); }).catch(e => { if (!controller.signal.aborted) setError(errorMessage(e)); });
    return () => controller.abort();
  }, [product.id, product.version, area?.version, areaId, query, cursor, includeArchived, revision]);
  useEffect(() => {
    if (area) return;
    const controller = new AbortController(); setAreaError(""); setAreas(null);
    void catalogApi.listAreas(product.id, areaCursor, controller.signal, true).then(value => { if (!controller.signal.aborted) setAreas(value); }).catch(e => { if (!controller.signal.aborted) setAreaError(errorMessage(e)); });
    return () => controller.abort();
  }, [product.id, area, areaCursor, revision]);
  useEffect(() => {
    setSelectedArea(null);
    if (area || !areaId) return;
    const controller = new AbortController();
    void catalogApi.getArea(areaId, product.id, controller.signal).then(value => { if (!controller.signal.aborted) setSelectedArea(value); }).catch(() => { /* The workflow request presents invalid hierarchy errors. */ });
    return () => controller.abort();
  }, [product.id, area, areaId, revision]);
  const changed = () => { refresh(n => n + 1); onChanged?.(); };
  const filtered = Boolean(query || (!area && areaId) || cursor || (!includeArchived && (area?.workflowCount ?? product.workflowCount) === 0 && (area?.effectiveArchived ?? product.effectiveArchived)));
  const clear = () => { setDraft(""); update({ query: null, areaId: null, includeArchived: null }); };
  return <section aria-label="Workflow search" className={`catalog-workflow-browser ${area ? "catalog-workflow-browser-area" : ""}${area && !toolbarVisible ? " catalog-workflow-toolbar-hidden" : ""}`}>
    <form id={toolbarId} hidden={Boolean(area && !toolbarVisible)} className="catalog-workflow-toolbar" onSubmit={e => { e.preventDefault(); update({ query: draft.trim() || null }); }}>
      <div className="catalog-search-input"><Search size={17} aria-hidden="true" /><label className="sr-only" htmlFor={uid}>Search workflows</label><Input id={uid} type="search" maxLength={120} value={draft} placeholder="Search workflows" onChange={e => setDraft(e.target.value)} /></div><Button type="submit" variant="secondary">Search</Button>
      {!area && <><MenuSelect aria-label="Filter by area" value={areaId} disabled={!areas} options={[{ value: "", label: "All areas" }, ...(selectedArea && !areas?.items.some(a => a.id === selectedArea.id) ? [{ value: selectedArea.id, label: selectedArea.name }] : []), ...(areas?.items.map(a => ({ value: a.id, label: `${a.name}${a.effectiveArchived ? " (inactive)" : ""}` })) ?? [])]} onValueChange={value => update({ areaId: value || null })} />{areaCursor && <Button variant="ghost" onClick={() => setAreaCursor(null)}>First area choices</Button>}{areas?.nextCursor && <Button variant="ghost" onClick={() => setAreaCursor(areas.nextCursor)}>More area choices</Button>}</>}
      <label className="catalog-archive-filter"><input type="checkbox" checked={includeArchived} onChange={e => update({ includeArchived: e.target.checked ? "true" : null, areaCursor: null })} />{area ? "Include archived workflows" : "Include archived records"}</label>
      {(query || draft || (!area && areaId) || includeArchived || cursor) && <Button type="button" className="catalog-clear-filters" variant="ghost" onClick={clear}>Clear filters</Button>}
    </form>
    {areaError && <div role="alert">{areaError}<Button variant="ghost" onClick={() => refresh(n => n + 1)}>Retry area choices</Button></div>}
    <div hidden={Boolean(area && !toolbarVisible)} className="catalog-search-scope"><p>Searching current names and behavior in {product.name}{area || selectedArea ? ` / ${(area || selectedArea)!.name}` : ""}</p>{data && <p role="status">{data.items.length} {data.items.length === 1 ? "workflow" : "workflows"} on this page</p>}</div>
    {error ? <div className="catalog-request-error"><p role="alert">{error}</p><Button variant="secondary" onClick={() => refresh(n => n + 1)}>Retry workflows</Button><Button variant="ghost" onClick={clear}>Reset workflow search</Button></div> : !data ? <CatalogLoadingState label="Loading workflows" /> : <><WorkflowResults areaScoped={Boolean(area)} data={data} filtered={filtered} includeArchived={includeArchived} canAuthor={canAuthor} onChanged={changed} />{!data.items.length && filtered && <div className="catalog-empty-actions"><Button variant="secondary" aria-label="Reset workflow search" onClick={clear}>Clear filters</Button>{!includeArchived && <Button variant="secondary" onClick={() => update({ includeArchived: "true" })}>Include archived</Button>}</div>}</>}
    <nav aria-label="Workflow pagination" className="catalog-pagination"><span>{area && !toolbarVisible && data ? <span role="status">{data.items.length} {data.items.length === 1 ? "workflow" : "workflows"} on this page</span> : filtered ? "Clear filters to browse all workflows in this product." : ""}</span><div>{cursor && <Button variant="secondary" onClick={() => update({})}>First workflow page</Button>}{data?.nextCursor && <Button variant="secondary" onClick={() => { const next = new URLSearchParams(params); next.set("cursor", data.nextCursor!); setParams(next); }}>Next workflow page</Button>}</div></nav>
  </section>;
}
