import type { ReactNode } from "react";
import { ArrowRight, ChevronRight, Clock3, Pencil, Workflow } from "lucide-react";
import type { WorkflowDetail } from "@shared/catalog";
import { useWorkflowHistory, workflowDate } from "./catalog-workflow-state";
import { CatalogButton as Button } from "./catalog-ui";
import { Skeleton } from "./components/ui";
import { WorkflowDefinitionView, WorkflowReferences } from "./catalog-workflow-definition";

export function WorkflowHistoryView({ workflow, onEdit, actions, onSaved }: { onSaved?: () => void; workflow: WorkflowDetail; onEdit?: () => void; actions?: ReactNode }) {
  const { selectedId, history, items: visibleHistory, offPage, cursor, setCursor, displayed, error, historyError, refresh, choose } = useWorkflowHistory(workflow);
  const date = workflowDate;
  return <>
    <header className="workflow-heading"><div className="workflow-heading-copy"><div className="workflow-eyebrow"><Workflow size={15} aria-hidden="true" />WORKFLOW</div><h1>{displayed?.name ?? (selectedId === null ? workflow.name : "Saved workflow")}</h1>{displayed && <div className="workflow-heading-meta"><span className="workflow-version-badge">Saved version {displayed.sequence}</span><span>Saved by {displayed.author} · {date(displayed.createdAt)}</span></div>}</div><div className="workflow-heading-actions">{selectedId !== null ? <Button variant="secondary" aria-label="Return to current workflow" onClick={() => choose(null)}><ArrowRight size={16} />Return to current</Button> : <>{onEdit && workflow.capabilities.canUpdateWorkflow && <Button onClick={onEdit}><Pencil size={16} />Edit workflow</Button>}{actions}</>}</div></header>
    {workflow.effectiveArchived && <p className="workflow-feedback" role="status">{workflow.ownArchivedAt ? "This workflow is archived and hidden from active browsing. Its direct link and earlier saved versions remain available." : "This workflow’s product or area is archived."}</p>}
    {workflow.archivedAncestors?.length > 0 && <p className="workflow-feedback" role="status">Hidden by archived {workflow.archivedAncestors.map(a => `${a.kind} “${a.name}”`).join(" and ")}. Restore ancestors first.</p>}
    {selectedId !== null && <div className="workflow-historical-notice"><Clock3 size={16} aria-hidden="true" /><p>You’re viewing an earlier saved version. These expectations are read-only.</p></div>}
    <div className="workflow-grid"><div>{error ? <div role="alert" className="workflow-error"><p>{error}</p><Button variant="secondary" onClick={() => refresh()}>Retry saved version</Button></div> : !displayed ? <Skeleton className="h-32 w-full" /> : <WorkflowDefinitionView onSaved={onSaved} workflow={workflow} definition={displayed} references={false} />}</div>
      <aside aria-label="Saved versions"><section className="workflow-history-rail"><h2><Clock3 size={17} aria-hidden="true" />Saved versions</h2><p>Each save keeps a record of the expectations at that time.</p>
        {!history && !historyError && <Skeleton className="h-32 w-full" />}
        {visibleHistory.map(d => <button key={d.id} type="button" className="workflow-history-row" aria-label={`Saved version ${d.sequence}${d.id === workflow.definitionId ? " · Current" : ""}`} aria-current={(selectedId ?? workflow.definitionId) === d.id ? "true" : undefined} onClick={() => choose(d.id === workflow.definitionId ? null : d.id)}><span className="workflow-history-dot" /><span className="workflow-history-row-copy"><strong>Version {d.sequence}{d.id === workflow.definitionId ? " · Current" : ""}</strong><small>{date(d.createdAt)} · {d.author}</small></span><ChevronRight size={14} aria-hidden="true" /></button>)}
        {offPage && <button type="button" className="workflow-history-row" aria-current="true" onClick={() => choose(offPage.id)}><span className="workflow-history-dot" /><span className="workflow-history-row-copy"><strong>Version {offPage.sequence} · Selected</strong><small>{date(offPage.createdAt)} · {offPage.author}</small></span><ChevronRight size={14} /></button>}
        {historyError && <div role="alert" className="workflow-error"><p>{historyError}</p><Button variant="secondary" onClick={() => refresh()}>Retry saved versions</Button></div>}
        {cursor && <Button variant="ghost" onClick={() => setCursor(null)}>Newest saved versions</Button>}{history?.nextCursor && <Button variant="ghost" onClick={() => setCursor(history.nextCursor)}>Older saved versions</Button>}
      </section>{displayed && <WorkflowReferences workflow={workflow} definition={displayed} />}</aside>
    </div>
  </>;
}
