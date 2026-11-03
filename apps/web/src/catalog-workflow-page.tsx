import { WorkflowRegisteredSuites } from "./catalog-suite-links";
import { WorkflowBrowser } from "./catalog-workflow-browser";
import { WorkflowActions } from "./catalog-workflow-actions";
import { CatalogBreadcrumbs, CatalogButton as Button, CatalogInput as Input, CatalogTextarea as TextArea, CatalogDialog } from "./catalog-ui";
import { ArrowDown, ArrowUp, Link as LinkIcon, Plus, X } from "lucide-react";
import { WorkflowHistoryView } from "./catalog-workflow-history";
import { useEffect, useId, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { AFField, AFFieldError, AFFieldLabel } from "@useagentflow/ui/react/primitives";
import { catalogApi } from "./catalog-api";
import { ApiError, errorMessage } from "./api";
import { createProductWorkflowSchema, type Product, type ProductArea, type WorkflowDetail } from "@shared/catalog";

import { Skeleton } from "./components/ui";
export function WorkflowForm({ area, workflow, productName, onClose, onSaved }: { area?: ProductArea; productName?: string; workflow?: WorkflowDetail; onClose: () => void; onSaved?: () => void }) {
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
  function renderField(key: keyof typeof draft) {
    const optional = key === "prerequisites";
    return <AFField key={key} invalid={Boolean(fields[key]?.length)}><AFFieldLabel htmlFor={`${uid}-${key}`}>{optional ? <>Prerequisites <span className="workflow-optional">Optional</span></> : labels[key]}</AFFieldLabel>{key === "name" ? <Input id={`${uid}-${key}`} value={draft[key]} required maxLength={200} aria-invalid={Boolean(fields[key]?.length)} aria-describedby={fields[key]?.length ? `${uid}-${key}-error` : undefined} onChange={e => setDraft(d => ({ ...d, [key]: e.target.value }))} /> : <TextArea id={`${uid}-${key}`} aria-label={labels[key]} className={optional ? "workflow-prerequisite-input" : "workflow-textarea"} rows={optional ? 2 : 4} value={draft[key]} required={!optional} maxLength={optional ? 8000 : 16000} aria-invalid={Boolean(fields[key]?.length)} aria-describedby={fields[key]?.length ? `${uid}-${key}-error` : undefined} onChange={e => setDraft(d => ({ ...d, [key]: e.target.value }))} />}{fields[key]?.length ? <AFFieldError id={`${uid}-${key}-error`}>{fields[key].join(" ")}</AFFieldError> : null}</AFField>;
  }
  return <CatalogDialog width={860} className="workflow-dialog" open onClose={() => !busy && onClose()} closeOnOverlayClick={false} title={workflow ? "Edit workflow" : "New workflow"} description={workflow ? `${workflow.productName} / ${workflow.areaName} · Editing saved version ${workflow.definition.sequence}` : `${productName ? `${productName} / ` : ""}${area!.name} · Describe the behavior your team expects`} footer={<div className="workflow-form-footer"><p>{workflow ? "Earlier saved versions stay unchanged." : "Behavior and expected result are required."}</p><div className="workflow-form-footer-actions"><Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button><Button type="submit" form={uid} disabled={busy || stale}>{busy ? "Saving…" : workflow ? "Save changes" : "Create workflow"}</Button></div></div>}>
    <form id={uid} noValidate onSubmit={e => { e.preventDefault(); void save(); }} className="workflow-form">
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      {stale && <div className="space-y-2"><p>Your draft is preserved. Refresh the saved workflow to compare before saving again.</p><Button type="button" variant="secondary" disabled={busy} onClick={() => void reconcile()}>Refresh saved workflow</Button></div>}
      {latest && <section aria-label="Current saved workflow" className="workflow-form-comparison"><p>Current saved version {latest.definition.sequence}</p><dl>{(["name", "behavior", "expectedResult", "prerequisites"] as const).map(key => <div key={key}><dt>{labels[key]}</dt><dd>{latest.definition[key] ?? "None"}</dd></div>)}<div><dt>Ordered steps</dt><dd>{latest.definition.steps.length ? <ol>{latest.definition.steps.map((step, i) => <li key={i}>{step}</li>)}</ol> : "None"}</dd></div></dl><p>Your draft below is unchanged. Reconcile it with these expectations before saving.</p></section>}
      {fields.content && <p role="alert" className="text-sm text-red-700">{fields.content.join(" ")}</p>}
      {renderField("name")}<div className="workflow-form-pair">{renderField("behavior")}{renderField("expectedResult")}</div>{renderField("prerequisites")}
      <fieldset className="workflow-form-steps"><legend>Steps <span>Optional</span></legend><div className="workflow-form-step-hint">In the order someone would follow them</div>{steps.map((step, index) => <div className="workflow-form-step" key={index}><span aria-hidden="true">{index + 1}</span><TextArea id={`${uid}-step-${index}`} aria-label={`Step ${index + 1}`} rows={1} maxLength={2000} value={step} aria-invalid={Boolean(fields.steps?.length)} aria-describedby={fields.steps?.length ? `${uid}-steps-error` : undefined} onChange={e => setSteps(s => s.map((v, i) => i === index ? e.target.value : v))} /><div className="workflow-step-controls"><div className="workflow-step-reorder"><button type="button" aria-label={`Move step ${index + 1} up`} disabled={index === 0} onClick={() => setSteps(s => { const next = [...s]; [next[index - 1], next[index]] = [next[index], next[index - 1]]; return next; })}><ArrowUp size={14} /></button><button type="button" aria-label={`Move step ${index + 1} down`} disabled={index === steps.length - 1} onClick={() => setSteps(s => { const next = [...s]; [next[index], next[index + 1]] = [next[index + 1], next[index]]; return next; })}><ArrowDown size={14} /></button></div><button type="button" aria-label={`Remove step ${index + 1}`} onClick={() => setSteps(s => s.filter((_, i) => i !== index))}><X size={14} /></button></div></div>)}{fields.steps && <p id={`${uid}-steps-error`} role="alert" className="text-sm text-red-700">{fields.steps.join(" ")}</p>}<button type="button" className="workflow-form-add-step" disabled={steps.length >= 100} onClick={() => setSteps(s => [...s, ""])}><Plus size={14} />Add step</button></fieldset>
    </form>
  </CatalogDialog>;
}

export function AreaWorkflows({ product, area, canAuthor, onChanged }: { product: Product; area: ProductArea; canAuthor: boolean; onChanged?: () => void }) {
  const [creating, setCreating] = useState(false);
  const [params] = useSearchParams(), toolbarId = useId();
  const searchState = JSON.stringify([params.get("query"), params.get("includeArchived"), params.get("cursor")]);
  const hasSearchState = ["query", "includeArchived", "cursor"].some(key => params.has(key));
  const [searchOpen, setSearchOpen] = useState(hasSearchState);
  useEffect(() => { if (hasSearchState) setSearchOpen(true); }, [searchState, hasSearchState]);
  return <section aria-label="Area workflows" className="workflow-area-section"><div className="workflow-area-section-heading"><h2>Workflows</h2><div className="workflow-area-section-actions"><Button variant="secondary" aria-label="Search workflows" aria-expanded={searchOpen} aria-controls={toolbarId} onClick={() => setSearchOpen(open => !open)}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="10" cy="10" r="6" /><path d="m15 15 6 6" /></svg>Search</Button>{canAuthor && area.capabilities.canCreateWorkflow && <Button onClick={() => setCreating(true)}><Plus size={16} />New workflow</Button>}</div></div>
    <WorkflowBrowser product={product} area={area} canAuthor={canAuthor} onChanged={onChanged} toolbarVisible={searchOpen} toolbarId={toolbarId} />
    {creating && <WorkflowForm area={area} productName={product.name} onClose={() => setCreating(false)} />}
  </section>;
}

export { WorkflowDefinitionView } from "./catalog-workflow-definition";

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
  const [copyStatus, setCopyStatus] = useState("");
  async function copyLink() {
    try { await navigator.clipboard.writeText(window.location.href); setCopyStatus("Link copied."); }
    catch { setCopyStatus("Could not use the clipboard. Copy this page’s address instead."); }
  }
  return <div className="workflow-page"><CatalogBreadcrumbs items={[{ label: "Products", to: "/products" }, ...(workflow ? [{ label: workflow.productName, to: `/products/${encodeURIComponent(workflow.productId)}` }, { label: workflow.areaName, to: `/products/${encodeURIComponent(workflow.productId)}/areas/${encodeURIComponent(workflow.areaId)}` }] : []), { label: "Workflow" }]} trailing={<Button variant="secondary" onClick={() => void copyLink()}><LinkIcon size={16} />{selectedId !== null ? "Copy version link" : "Copy link"}</Button>} />
    <div className="workflow-content">{copyStatus && <p role="status" className="sr-only">{copyStatus}</p>}
      {error ? <div role="alert" className="workflow-error"><p>{error}</p><Button onClick={() => refresh(n => n + 1)}>Retry</Button></div> : !workflow ? <Skeleton className="h-32 w-full" /> : <><WorkflowHistoryView onSaved={() => refresh(n => n + 1)} key={`${workflow.id}:${revision}`} workflow={workflow} onEdit={() => setEditing(true)} actions={<WorkflowActions workflow={workflow} onSaved={() => refresh(n => n + 1)} />} /><WorkflowRegisteredSuites key={workflow.id} productId={workflow.productId} workflowId={workflow.id} />{editing && <WorkflowForm workflow={workflow} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); refresh(n => n + 1); }} />}</>}
    </div>
  </div>;
}
