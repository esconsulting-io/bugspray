import { useId } from "react";
import { AFField, AFFieldError, AFFieldLabel } from "@useagentflow/ui/react/primitives";
import type { ProductWorkflow } from "@shared/catalog";
import { useWorkflowLifecycle } from "./catalog-workflow-state";
import { MenuSelect } from "./components/ui";
import { CatalogActionMenu, CatalogButton as Button, CatalogInput as Input, CatalogDialog as AFModal } from "./catalog-ui";

export function WorkflowActions({ workflow, onSaved }: { workflow: ProductWorkflow; onSaved: () => void }) {
  const uid = useId();
  const { options, action, setAction, open, areaId, setAreaId, name, setName, areas, loading, busy, error, nameError, stale, reconcile, save } = useWorkflowLifecycle(workflow, onSaved, uid);
  if (!options.length) return null;
  const feedback = <>{error && <p role="alert" className="text-sm text-red-700">{error}</p>}{stale && <div className="space-y-2"><p>Your input is preserved. Refresh the saved workflow before trying again.</p><Button variant="secondary" disabled={busy} onClick={() => void reconcile()}>Refresh saved workflow</Button></div>}</>;
  return <>
    <CatalogActionMenu portalContainer={() => document.querySelector(".catalog-shell")} aria-label={`Actions for ${workflow.name}`} triggerText="Workflow actions" value="" options={options} onValueChange={open} />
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
