import { WorkflowActions } from "./catalog-workflow-actions";
import { WorkflowHistoryView } from "./catalog-workflow-history";
import { useEffect, useId, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { AFField, AFFieldError, AFFieldLabel, AFModal } from "@useagentflow/ui/react/primitives";
import { catalogApi } from "./catalog-api";
import { ApiError, errorMessage } from "./api";
import { createProductWorkflowSchema, type ProductArea, type WorkflowDetail, type WorkflowList, type WorkflowDefinition } from "@shared/catalog";

import { Button, Card, CardContent, CardHeader, CardTitle, EmptyState, Input, Skeleton, Table, TextArea } from "./components/ui";
export function WorkflowForm({ area, workflow, onClose, onSaved }: { area?: ProductArea; workflow?: WorkflowDetail; onClose: () => void; onSaved?: () => void }) {
  const uid = useId(), navigate = useNavigate(), pending = useRef(false);
  const [draft, setDraft] = useState({ name: workflow?.definition.name ?? "", behavior: workflow?.definition.behavior ?? "", expectedResult: workflow?.definition.expectedResult ?? "", prerequisites: workflow?.definition.prerequisites ?? "" });
  const [steps, setSteps] = useState<string[]>(workflow?.definition.steps ?? []), [fields, setFields] = useState<Record<string, string[]>>({});
  const [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const [expectedVersion, setExpectedVersion] = useState(workflow?.version);
  const [stale, setStale] = useState(false), [latest, setLatest] = useState<WorkflowDetail | null>(null);
  async function reconcile() {
    if (!workflow) return;
    setBusy(true);
    try {
      const saved = await catalogApi.getWorkflow(workflow.id, workflow.productId);
      setLatest(saved); setExpectedVersion(saved.version); setStale(false); setError(""); request.current = null;
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }
  const request = useRef<{ key: string; id: string } | null>(null);
  async function save() {
    if (pending.current || stale) return;
    const parsed = createProductWorkflowSchema.safeParse({ ...draft, prerequisites: draft.prerequisites || null, steps, requestId: "validate" });
    if (!parsed.success) {
      setFields(Object.fromEntries(parsed.error.issues.map(i => [String(i.path[0] ?? "content"), [i.message]])));
      const field = parsed.error.issues[0].path[0];
      document.getElementById(field === "steps" ? `${uid}-step-${String(parsed.error.issues[0].path[1] ?? 0)}` : `${uid}-${String(field)}`)?.focus();
      return;
    }
    const { requestId: _, ...content } = parsed.data, key = JSON.stringify({ ...content, expectedVersion });
    if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() };
    pending.current = true; setBusy(true); setFields({}); setError("");
    try {
      if (workflow) {
        await catalogApi.updateWorkflow(workflow.id, { ...content, expectedVersion, requestId: request.current.id });
        onSaved?.();
      } else {
        const saved = await catalogApi.createWorkflow(area!.id, { ...content, requestId: request.current.id });
        navigate(`/products/${encodeURIComponent(area!.productId)}/workflows/${encodeURIComponent(saved.result.id)}`);
      }
    } catch (e) {
      setError(e instanceof ApiError && e.status < 500 ? e.message : "Could not save this workflow. Your draft is preserved. Try saving again.");
      if (e instanceof ApiError && e.response.code === "version_conflict") { setStale(true); setLatest(null); }
      if (e instanceof ApiError) { setFields(e.response.fieldErrors || {}); if (e.response.fieldErrors?.name) document.getElementById(`${uid}-name`)?.focus(); }
    } finally { pending.current = false; setBusy(false); }
  }
  const labels = { name: "Name", behavior: "Behavior", expectedResult: "Expected result", prerequisites: "Prerequisites (optional)" };
  return <AFModal open onClose={() => !busy && onClose()} closeOnOverlayClick={false} title={workflow ? "Edit workflow" : "New workflow"} description={workflow ? "Save changes directly. Earlier saved versions stay available." : `Describe expected behavior in ${area!.name}. Steps are optional.`} footer={<><Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button><Button type="submit" form={uid} disabled={busy || stale}>{busy ? "Saving…" : "Save workflow"}</Button></>}>
    <form id={uid} noValidate onSubmit={e => { e.preventDefault(); void save(); }} className="space-y-4">
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      {stale && <div className="space-y-2"><p>Your draft is preserved. Refresh the saved workflow to compare before saving again.</p><Button type="button" variant="secondary" disabled={busy} onClick={() => void reconcile()}>Refresh saved workflow</Button></div>}
      {latest && <section aria-label="Current saved workflow" className="space-y-3 rounded border p-3 text-sm"><p className="font-semibold">Current saved version {latest.definition.sequence}</p><dl className="space-y-3">{(["name", "behavior", "expectedResult", "prerequisites"] as const).map(key => <div key={key}><dt className="font-semibold">{labels[key]}</dt><dd className="whitespace-pre-wrap break-words">{latest.definition[key] ?? "None"}</dd></div>)}<div><dt className="font-semibold">Ordered steps</dt><dd>{latest.definition.steps.length ? <ol className="list-decimal space-y-1 pl-5">{latest.definition.steps.map((step, i) => <li key={i} className="whitespace-pre-wrap break-words">{step}</li>)}</ol> : "None"}</dd></div></dl><p>Your draft below is unchanged. Reconcile it with these expectations before saving.</p></section>}
      {fields.content && <p role="alert" className="text-sm text-red-700">{fields.content.join(" ")}</p>}
      {(Object.keys(labels) as (keyof typeof draft)[]).map(key => <AFField key={key} invalid={Boolean(fields[key]?.length)}><AFFieldLabel htmlFor={`${uid}-${key}`}>{labels[key]}</AFFieldLabel>{key === "name" ? <Input id={`${uid}-${key}`} value={draft[key]} required maxLength={200} aria-invalid={Boolean(fields[key]?.length)} aria-describedby={fields[key]?.length ? `${uid}-${key}-error` : undefined} onChange={e => setDraft(d => ({ ...d, [key]: e.target.value }))} /> : <TextArea id={`${uid}-${key}`} rows={key === "prerequisites" ? 3 : 4} value={draft[key]} required={key !== "prerequisites"} maxLength={key === "prerequisites" ? 8000 : 16000} aria-invalid={Boolean(fields[key]?.length)} aria-describedby={fields[key]?.length ? `${uid}-${key}-error` : undefined} onChange={e => setDraft(d => ({ ...d, [key]: e.target.value }))} />}{fields[key]?.length ? <AFFieldError id={`${uid}-${key}-error`}>{fields[key].join(" ")}</AFFieldError> : null}</AFField>)}
      <fieldset className="space-y-3"><legend className="text-sm font-semibold">Ordered steps (optional)</legend>{steps.map((step, index) => <AFField key={index}><AFFieldLabel htmlFor={`${uid}-step-${index}`}>Step {index + 1}</AFFieldLabel><TextArea id={`${uid}-step-${index}`} rows={2} maxLength={2000} value={step} aria-invalid={Boolean(fields.steps?.length)} aria-describedby={fields.steps?.length ? `${uid}-steps-error` : undefined} onChange={e => setSteps(s => s.map((v, i) => i === index ? e.target.value : v))} /><div className="flex flex-wrap gap-2"><Button type="button" variant="ghost" disabled={index === 0} onClick={() => setSteps(s => { const next = [...s]; [next[index - 1], next[index]] = [next[index], next[index - 1]]; return next; })}>Move step {index + 1} up</Button><Button type="button" variant="ghost" disabled={index === steps.length - 1} onClick={() => setSteps(s => { const next = [...s]; [next[index], next[index + 1]] = [next[index + 1], next[index]]; return next; })}>Move step {index + 1} down</Button><Button type="button" variant="ghost" onClick={() => setSteps(s => s.filter((_, i) => i !== index))}>Remove step {index + 1}</Button></div></AFField>)}{fields.steps && <p id={`${uid}-steps-error`} role="alert" className="text-sm text-red-700">{fields.steps.join(" ")}</p>}<Button type="button" variant="secondary" disabled={steps.length >= 100} onClick={() => setSteps(s => [...s, ""])}>Add step</Button></fieldset>
    </form>
  </AFModal>;
}

export function AreaWorkflows({ area, canAuthor, onChanged }: { area: ProductArea; canAuthor: boolean; onChanged?: () => void }) {
  const [params, setParams] = useSearchParams(), cursor = params.get("cursor"), includeArchived = params.get("includeArchived") === "true";
  const pageParams = (cursor?: string) => ({ ...(includeArchived ? { includeArchived: "true" } : {}), ...(cursor ? { cursor } : {}) });
  const [data, setData] = useState<WorkflowList | null>(null), [error, setError] = useState(""), [creating, setCreating] = useState(false), [revision, refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController(); setData(null); setError("");
    void catalogApi.listWorkflows(area.productId, area.id, cursor, controller.signal, includeArchived).then(setData).catch(e => { if (!controller.signal.aborted) setError(errorMessage(e)); });
    return () => controller.abort();
  }, [area.id, area.productId, area.version, cursor, includeArchived, revision]);
  return <section aria-label="Area workflows" className="space-y-4"><div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-lg font-semibold">Workflows · {area.workflowCount}</h2>{canAuthor && area.capabilities.canCreateWorkflow && <Button onClick={() => setCreating(true)}>New workflow</Button>}</div>
    <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={includeArchived} onChange={e => setParams(e.target.checked ? { includeArchived: "true" } : {})} />Include archived workflows</label>
    {error ? <div role="alert"><p>{error}</p><Button variant="secondary" onClick={() => refresh(n => n + 1)}>Retry workflows</Button></div> : !data ? <Skeleton className="h-24 w-full" /> : !data.items.length ? <EmptyState>No workflows yet. Describe behavior and its expected result to start.</EmptyState> : <Table columns={[{ key: "workflow", label: "Workflow" }, { key: "definition", label: "Saved version" }, { key: "actions", label: "Actions" }]} rows={data.items.map(w => ({ actions: canAuthor ? <WorkflowActions workflow={w} onSaved={onChanged ?? (() => refresh(n => n + 1))} /> : null, workflow: <Link className="break-words font-semibold hover:underline" to={`/products/${encodeURIComponent(w.productId)}/workflows/${encodeURIComponent(w.id)}`}>{w.name}</Link>, definition: <span className="text-xs text-slate-500">{w.effectiveArchived ? w.ownArchivedAt ? "Individually archived · " : "Hidden by archived ancestor · " : ""}Saved version {w.sequence}<br />Updated {new Date(w.updatedAt).toLocaleDateString()}</span> }))} />}
    <div className="flex gap-3">{cursor && <Button variant="secondary" onClick={() => setParams(pageParams())}>First page</Button>}{data?.nextCursor && <Button variant="secondary" onClick={() => setParams(pageParams(data.nextCursor!))}>Next page</Button>}</div>
    {creating && <WorkflowForm area={area} onClose={() => setCreating(false)} />}
  </section>;
}

export function WorkflowDefinitionView({ workflow, definition: selected }: { workflow: WorkflowDetail; definition?: WorkflowDefinition }) {
  const d = selected ?? workflow.definition;
  const savedUrl = `${workflow.url}?definitionId=${encodeURIComponent(d.id)}`;
  const [copyStatus, setCopyStatus] = useState("");
  async function copy(value: string, label: string) {
    try { await navigator.clipboard.writeText(value); setCopyStatus(`${label} copied.`); }
    catch { setCopyStatus("Could not use the clipboard. Select the ID or link below and copy it."); }
  }
  return <div className="space-y-6">
    <Card><CardHeader><CardTitle>Behavior</CardTitle></CardHeader><CardContent><p className="whitespace-pre-wrap break-words">{d.behavior}</p></CardContent></Card>
    <Card><CardHeader><CardTitle>Expected result</CardTitle></CardHeader><CardContent><p className="whitespace-pre-wrap break-words">{d.expectedResult}</p></CardContent></Card>
    {d.prerequisites !== null && <Card><CardHeader><CardTitle>Prerequisites</CardTitle></CardHeader><CardContent><p className="whitespace-pre-wrap break-words">{d.prerequisites}</p></CardContent></Card>}
    {d.steps.length > 0 && <Card><CardHeader><CardTitle>Ordered steps</CardTitle></CardHeader><CardContent><ol className="list-decimal space-y-3 pl-6">{d.steps.map((step, i) => <li className="whitespace-pre-wrap break-words" key={i}>{step}</li>)}</ol></CardContent></Card>}
    <Card><CardHeader><CardTitle>Saved version</CardTitle></CardHeader><CardContent className="space-y-3 text-sm"><p>Saved version {d.sequence}</p><p>Saved {new Date(d.createdAt).toLocaleString()} · Workflow last edited {new Date(workflow.updatedAt).toLocaleString()}</p><div className="flex flex-wrap gap-2"><Button variant="secondary" onClick={() => void copy(workflow.id, "Workflow ID")}>Copy workflow ID</Button><Button variant="secondary" onClick={() => void copy(d.id, "Saved version ID")}>Copy saved version ID</Button><Button variant="secondary" onClick={() => void copy(workflow.url, "Workflow link")}>Copy workflow link</Button><Button variant="secondary" onClick={() => void copy(savedUrl, "Saved version link")}>Copy saved version link</Button></div><p role="status" aria-live="polite">{copyStatus}</p><p className="text-slate-500">Bugspray generates these IDs automatically. The workflow ID stays with this workflow; the saved version ID identifies these exact expectations.</p><p>Workflow ID: <code className="break-all select-all">{workflow.id}</code></p><p>Saved version ID (definition ID): <code className="break-all select-all">{d.id}</code></p><Link className="block break-all underline" to={`/products/${encodeURIComponent(workflow.productId)}/workflows/${encodeURIComponent(workflow.id)}`}>{workflow.url}</Link><a className="block break-all underline" href={savedUrl}>{savedUrl}</a><p className="text-slate-500">These are saved expectations. No QA results have been recorded by this capability.</p></CardContent></Card>
  </div>;
}

export function CatalogWorkflowPage() {
  const { productId, workflowId } = useParams();
  const [editing, setEditing] = useState(false);
  const [params] = useSearchParams();
  const selectedId = params.get("definitionId");
  const [workflow, setWorkflow] = useState<WorkflowDetail | null>(null), [error, setError] = useState(""), [revision, refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController(); setWorkflow(null); setError("");
    void catalogApi.getWorkflow(workflowId!, productId!, controller.signal).then(setWorkflow).catch(e => { if (!controller.signal.aborted) setError(errorMessage(e)); });
    return () => controller.abort();
  }, [productId, workflowId, selectedId, revision]);
  return <div className="mx-auto max-w-4xl space-y-6"><nav aria-label="Catalog breadcrumb" className="flex flex-wrap gap-2 text-sm"><Link className="hover:underline" to="/products">Products</Link>{workflow && <><span>/</span><Link className="hover:underline" to={`/products/${encodeURIComponent(workflow.productId)}`}>{workflow.productName}</Link><span>/</span><Link className="hover:underline" to={`/products/${encodeURIComponent(workflow.productId)}/areas/${encodeURIComponent(workflow.areaId)}`}>{workflow.areaName}</Link><span>/</span><span aria-current="page">{workflow.name}</span></>}</nav>
    {error ? <div role="alert" className="space-y-4"><p>{error}</p><Button onClick={() => refresh(n => n + 1)}>Retry</Button></div> : !workflow ? <Skeleton className="h-32 w-full" /> : <><h1 className="break-words text-2xl font-semibold">{workflow.name}</h1>{selectedId === null && workflow.capabilities.canUpdateWorkflow && <Button onClick={() => setEditing(true)}>Edit workflow</Button>}<WorkflowActions workflow={workflow} onSaved={() => refresh(n => n + 1)} />{workflow.effectiveArchived && <p role="status">{workflow.ownArchivedAt ? "This workflow is archived and hidden from active browsing. Its direct link and earlier saved versions remain available." : "This workflow’s product or area is archived."}</p>}{workflow.archivedAncestors?.length > 0 && <p role="status">Hidden by archived {workflow.archivedAncestors.map(a => `${a.kind} “${a.name}”`).join(" and ")}. Restore ancestors first.</p>}<WorkflowHistoryView key={`${workflow.id}:${revision}`} workflow={workflow} />{editing && <WorkflowForm workflow={workflow} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); refresh(n => n + 1); }} />}</>}
  </div>;
}
