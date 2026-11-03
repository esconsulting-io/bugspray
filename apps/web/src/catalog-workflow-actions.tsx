import { useEffect, useId, useRef, useState } from "react";
import { AFDropdown, AFField, AFFieldError, AFFieldLabel } from "@useagentflow/ui/react/primitives";
import type { ProductArea, ProductWorkflow } from "@shared/catalog";
import { catalogApi } from "./catalog-api";
import { ApiError, errorMessage } from "./api";
import { MenuSelect } from "./components/ui";
import { CatalogButton as Button, CatalogInput as Input, CatalogDialog as AFModal } from "./catalog-ui";
import { MoreHorizontal } from "lucide-react";

type Action = "move" | "archive" | "restore";
export function WorkflowActions({ workflow, onSaved }: { workflow: ProductWorkflow; onSaved: () => void }) {
  const uid = useId(), pending = useRef(false), request = useRef<{ key: string; id: string } | null>(null);
  const [action, setAction] = useState<Action | null>(null), [areaId, setAreaId] = useState(workflow.areaId), [name, setName] = useState(workflow.name);
  const [areas, setAreas] = useState<ProductArea[]>([]), [loading, setLoading] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [nameError, setNameError] = useState("");
  const [version, setVersion] = useState(workflow.version), [stale, setStale] = useState(false);
  useEffect(() => {
    if (action !== "move") return;
    const controller = new AbortController(); setLoading(true);
    void (async () => {
      const all: ProductArea[] = []; let cursor: string | null = null;
      do { const page = await catalogApi.listAreas(workflow.productId, cursor, controller.signal); all.push(...page.items); cursor = page.nextCursor; } while (cursor);
      if (!controller.signal.aborted) setAreas(all);
    })().then(() => { if (!controller.signal.aborted) setLoading(false); }, e => {
      if (controller.signal.aborted) return;
      setLoading(false); setError(errorMessage(e));
    });
    return () => controller.abort();
  }, [action, workflow.productId]);
  const options = [
    ...(workflow.capabilities.canMoveWorkflow ? [{ value: "move", label: "Move workflow" }] : []),
    ...(workflow.capabilities.canArchiveWorkflow ? [{ value: "archive", label: "Archive workflow" }] : []),
    ...(workflow.capabilities.canRestoreWorkflow ? [{ value: "restore", label: "Restore workflow" }] : [])
  ];
  if (!options.length) return null;
  function open(value: string) { setAction(value as Action); setVersion(workflow.version); setAreaId(workflow.areaId); setName(workflow.name); setError(""); setNameError(""); setStale(false); request.current = null; }
  async function reconcile() {
    setBusy(true); setError("");
    await catalogApi.getWorkflow(workflow.id, workflow.productId).then(current => {
      request.current = null; setStale(false); setVersion(current.version);
    }, e => setError(errorMessage(e)));
    setBusy(false);
  }

  async function save() {
    if (pending.current || stale || !action) return;
    const body = { expectedVersion: version, ...(action === "move" ? { areaId } : action === "restore" ? { name } : {}) };
    const key = JSON.stringify({ action, ...body });
    if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() };
    pending.current = true; setBusy(true); setError(""); setNameError("");
    try { await catalogApi.lifecycle(workflow.id, action, { ...body, requestId: request.current.id }); setAction(null); onSaved(); }
    catch (e) {
      setError(errorMessage(e));
      if (e instanceof ApiError) {
        if (e.response.code === "version_conflict") setStale(true);
        const messages = e.response.fieldErrors?.name;
        if (messages?.length) { setNameError(messages.join(" ")); document.getElementById(`${uid}-name`)?.focus(); }
      }
    }
    finally { pending.current = false; setBusy(false); }
  }
  const feedback = <>{error && <p role="alert" className="text-sm text-red-700">{error}</p>}{stale && <div className="space-y-2"><p>Your input is preserved. Refresh the saved workflow before trying again.</p><Button variant="secondary" disabled={busy} onClick={() => void reconcile()}>Refresh saved workflow</Button></div>}</>;
  return <>
    <AFDropdown portalContainer={() => document.querySelector(".catalog-shell")} className="catalog-action-menu" showTriggerChevron={false} aria-label={`Actions for ${workflow.name}`} triggerLabel={<><MoreHorizontal size={18} aria-hidden="true" /><span className="sr-only">Workflow actions</span></>} value="" options={options} onValueChange={open} />
    {action === "archive" && <AFModal open title="Archive workflow?" closeOnOverlayClick={false} onClose={() => !busy && setAction(null)} footer={<><Button variant="secondary" disabled={busy} onClick={() => setAction(null)}>Cancel</Button><Button disabled={busy || stale} onClick={() => void save()}>{busy ? "Archiving…" : "Archive workflow"}</Button></>}><div className="catalog-lifecycle-copy"><p>Archive “{workflow.name}” in {workflow.areaName}? It will be hidden from active browsing. Its direct link and earlier saved versions remain available.</p><p>You can restore it when its product and area are active and its name is free.</p>{feedback}</div></AFModal>}
    {action && action !== "archive" && <AFModal open className={action === "move" ? "catalog-move-dialog" : undefined} title={action === "move" ? "Move workflow" : "Restore workflow"} description={action === "move" ? `Move “${workflow.name}” to an active area in ${workflow.productName}.` : "Restore this workflow to active browsing. Choose a replacement name if another active workflow uses its name."} closeOnOverlayClick={false} onClose={() => !busy && setAction(null)} footer={<><Button variant="secondary" disabled={busy} onClick={() => setAction(null)}>Cancel</Button><Button disabled={busy || stale || (action === "move" && (loading || !areas.some(a => a.id === areaId)))} onClick={() => void save()}>{busy ? "Saving…" : action === "move" ? "Move workflow" : "Restore workflow"}</Button></>}>
      {action === "move" ? <div className="catalog-move-content">
        {(error || stale) && <div className="catalog-move-feedback">{feedback}</div>}
        <div className="catalog-move-location"><p>Current location</p><p>{workflow.productName} / {workflow.areaName}</p></div>
        <div className="catalog-move-destination"><label htmlFor={`${uid}-area`}>Destination area</label><MenuSelect id={`${uid}-area`} aria-label="Destination area" disabled={busy || loading} value={areaId} options={areas.map(a => ({ value: a.id, label: a.name }))} onValueChange={setAreaId} /><p>{loading ? "Loading active areas…" : `Destination: ${workflow.productName} / ${areas.find(a => a.id === areaId)?.name ?? "Choose an active area"}`}</p></div>
        <p className="catalog-move-note">The workflow link and ID stay the same.<br />Earlier saved versions stay unchanged.</p>
      </div> : <div className="space-y-4">{feedback}<AFField invalid={Boolean(nameError)}><AFFieldLabel htmlFor={`${uid}-name`}>Restore name</AFFieldLabel><Input id={`${uid}-name`} value={name} maxLength={200} aria-invalid={Boolean(nameError)} aria-describedby={nameError ? `${uid}-name-error` : undefined} onChange={e => setName(e.target.value)} />{nameError && <AFFieldError id={`${uid}-name-error`}>{nameError}</AFFieldError>}</AFField><p className="text-sm text-slate-500">Workflows are editable and can be reorganized. Earlier saved versions remain unchanged.</p></div>}

    </AFModal>}
  </>;
}
