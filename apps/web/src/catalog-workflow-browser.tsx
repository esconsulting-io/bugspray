import { useEffect, useId, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type { Product, ProductArea, ProductAreaList, WorkflowList } from "@shared/catalog";
import { catalogApi } from "./catalog-api";
import { errorMessage } from "./api";
import { Button, EmptyState, Input, MenuSelect, Skeleton, Table } from "./components/ui";
import { WorkflowActions } from "./catalog-workflow-actions";

export function WorkflowResults({ data, filtered, canAuthor, onChanged, includeArchived = false }: { data: WorkflowList; filtered: boolean; canAuthor: boolean; includeArchived?: boolean; onChanged: () => void }) {
  if (!data.items.length) return <EmptyState>{filtered ? "No matching workflows. Clear the search or change the area and archived filters." : includeArchived ? "No workflows yet. Describe behavior and its expected result to start." : "No active workflows. Include archived workflows to find inactive records, or describe behavior and its expected result to start."}</EmptyState>;
  return <Table columns={[{ key: "workflow", label: "Workflow" }, { key: "context", label: "Location" }, { key: "definition", label: "Saved version" }, { key: "actions", label: "Actions" }]} rows={data.items.map(w => ({
    workflow: <Link className="break-words font-semibold hover:underline" to={`/products/${encodeURIComponent(w.productId)}/workflows/${encodeURIComponent(w.id)}`}>{w.name}</Link>,
    context: <span className="text-sm"><Link className="hover:underline" to={`/products/${encodeURIComponent(w.productId)}`}>{w.productName}</Link> / <Link className="hover:underline" to={`/products/${encodeURIComponent(w.productId)}/areas/${encodeURIComponent(w.areaId)}`}>{w.areaName}</Link></span>,
    definition: <span className="text-xs text-slate-500">{w.effectiveArchived ? w.ownArchivedAt ? "Individually archived · " : "Hidden by archived ancestor · " : ""}Saved version {w.sequence}<br />Updated {new Date(w.updatedAt).toLocaleDateString()}</span>,
    actions: canAuthor ? <WorkflowActions workflow={w} onSaved={onChanged} /> : null
  }))} />;
}

export function WorkflowBrowser({ product, area, canAuthor, onChanged }: { product: Product; area?: ProductArea; canAuthor: boolean; onChanged?: () => void }) {
  const [params, setParams] = useSearchParams(), uid = useId();
  const query = params.get("query") ?? "", areaId = area?.id ?? params.get("areaId") ?? "";
  const cursor = params.get("cursor"), includeArchived = params.get("includeArchived") === "true";
  const [draft, setDraft] = useState(query), [data, setData] = useState<WorkflowList | null>(null), [error, setError] = useState(""), [revision, refresh] = useState(0);
  const [areas, setAreas] = useState<ProductAreaList | null>(null), [areaCursor, setAreaCursor] = useState<string | null>(null), [areaError, setAreaError] = useState(""), [selectedArea, setSelectedArea] = useState<ProductArea | null>(null);
  const update = (values: Record<string, string | null>) => { const next = new URLSearchParams(params); next.delete("cursor"); if ("includeArchived" in values) next.delete("areaCursor"); for (const [key, value] of Object.entries(values)) value ? next.set(key, value) : next.delete(key); setParams(next); };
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
  return <section aria-label="Workflow search" className="space-y-4">
    {!area && <h2 className="text-lg font-semibold">Workflows · {product.workflowCount} active</h2>}
    <form className="flex flex-wrap items-end gap-3" onSubmit={e => { e.preventDefault(); update({ query: draft.trim() || null }); }}>
      <div className="min-w-0 flex-1"><label className="mb-2 block text-sm font-semibold" htmlFor={uid}>Search workflows</label><Input id={uid} type="search" maxLength={120} value={draft} placeholder="Name or behavior" onChange={e => setDraft(e.target.value)} /></div><Button type="submit">Search</Button>
      {(query || draft || (!area && areaId) || includeArchived || cursor) && <Button type="button" variant="secondary" onClick={() => { setDraft(""); update({ query: null, areaId: null, includeArchived: null }); }}>Clear filters</Button>}
    </form>
    <div className="flex flex-wrap items-center gap-3">
      {!area && <><MenuSelect aria-label="Filter by area" value={areaId} disabled={!areas} options={[{ value: "", label: "All areas" }, ...(selectedArea && !areas?.items.some(a => a.id === selectedArea.id) ? [{ value: selectedArea.id, label: selectedArea.name }] : []), ...(areas?.items.map(a => ({ value: a.id, label: `${a.name}${a.effectiveArchived ? " (inactive)" : ""}` })) ?? [])]} onValueChange={value => update({ areaId: value || null })} />{areaCursor && <Button variant="ghost" onClick={() => setAreaCursor(null)}>First area choices</Button>}{areas?.nextCursor && <Button variant="ghost" onClick={() => setAreaCursor(areas.nextCursor)}>More area choices</Button>}{areaError && <span role="alert">{areaError}<Button variant="ghost" onClick={() => refresh(n => n + 1)}>Retry area choices</Button></span>}</>}
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={includeArchived} onChange={e => update({ includeArchived: e.target.checked ? "true" : null, areaCursor: null })} />{area ? "Include archived workflows" : "Include archived records"}</label>
    </div>
    <p className="text-xs text-slate-500">Search current names and behavior using literal text. Pages are live reads; records may move between pages as the catalog changes. This is a catalog inventory, not a QA result.</p>
    {error ? <div className="space-y-3"><p role="alert">{error}</p><Button variant="secondary" onClick={() => refresh(n => n + 1)}>Retry workflows</Button><Button variant="ghost" onClick={() => { setDraft(""); update({ query: null, areaId: null, includeArchived: null }); }}>Reset workflow search</Button></div> : !data ? <div role="status" aria-label="Loading workflows"><Skeleton className="h-24 w-full" /></div> : <><p role="status" className="text-sm text-slate-500">{data.items.length} workflows on this page</p><WorkflowResults data={data} filtered={filtered} includeArchived={includeArchived} canAuthor={canAuthor} onChanged={changed} />{!data.items.length && filtered && <Button variant="secondary" onClick={() => { setDraft(""); update({ query: null, areaId: null, includeArchived: null }); }}>Reset workflow search</Button>}</>}
    <nav aria-label="Workflow pagination" className="flex gap-3">{cursor && <Button variant="secondary" onClick={() => update({})}>First workflow page</Button>}{data?.nextCursor && <Button variant="secondary" onClick={() => { const next = new URLSearchParams(params); next.set("cursor", data.nextCursor!); setParams(next); }}>Next workflow page</Button>}</nav>
  </section>;
}
