import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import type { WorkflowDetail, WorkflowDefinition, WorkflowDefinitionList } from "@shared/catalog";
import { catalogApi } from "./catalog-api";
import { errorMessage } from "./api";
import { Button, Skeleton } from "./components/ui";
import { WorkflowDefinitionView } from "./catalog-workflow-page";

export function WorkflowHistoryView({ workflow, onSaved }: { workflow: WorkflowDetail; onSaved?: () => void }) {
  const [params, setParams] = useSearchParams(), selectedId = params.get("definitionId");
  const [history, setHistory] = useState<WorkflowDefinitionList | null>(null), [cursor, setCursor] = useState<string | null>(null);
  const [selected, setSelected] = useState<WorkflowDefinition | null>(null), [error, setError] = useState(""), [historyError, setHistoryError] = useState("");
  const [retry, refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController(); setHistoryError(""); setHistory(null);
    void catalogApi.listDefinitions(workflow.id, cursor, controller.signal).then(setHistory).catch(e => { if (!controller.signal.aborted) setHistoryError(errorMessage(e)); });
    return () => controller.abort();
  }, [workflow.id, cursor, retry]);
  useEffect(() => {
    const controller = new AbortController(); setSelected(null); setError("");
    if (selectedId === "") { setError("Saved version reference is missing."); return () => controller.abort(); }
    if (selectedId !== null) void catalogApi.getDefinition(workflow.id, selectedId, controller.signal).then(setSelected).catch(e => { if (!controller.signal.aborted) setError(errorMessage(e)); });
    return () => controller.abort();
  }, [workflow.id, selectedId, retry]);
  const displayed = selectedId !== null && selected?.id === selectedId ? selected : null;
  function choose(id: string | null) { setParams(id === null ? {} : { definitionId: id }); }
  return <section aria-label="Saved versions" className="space-y-4">
    <p>The workflow keeps its identity when expectations change. Each saved version preserves the expectations written at that time.</p>
    <label className="block text-sm font-semibold" htmlFor="saved-version">Saved version</label>
    <select id="saved-version" className="max-w-full rounded border bg-white p-2 text-slate-900" value={selectedId === null ? "current" : selectedId} onChange={e => choose(e.target.value === "current" ? null : e.target.value)}>
      <option value="current">Current · Saved version {workflow.definition.sequence}</option>
      {selectedId !== null && !history?.items.some(d => d.id === selectedId) && <option value={selectedId}>{selected ? `Saved version ${selected.sequence}` : "Selected saved version"}</option>}
      {history?.items.map(d => <option key={d.id} value={d.id}>Saved version {d.sequence} · {d.name}</option>)}
    </select>
    {historyError && <div role="alert">{historyError}<Button variant="secondary" onClick={() => refresh(n => n + 1)}>Retry saved versions</Button></div>}
    <div className="flex flex-wrap gap-2">{cursor && <Button variant="secondary" onClick={() => setCursor(null)}>Newest saved versions</Button>}{history?.nextCursor && <Button variant="secondary" onClick={() => setCursor(history.nextCursor)}>Older saved versions</Button>}</div>
    {selectedId !== null && <div className="space-y-2"><p>Read-only saved version. Earlier expectations stay unchanged.</p><Button variant="secondary" onClick={() => choose(null)}>Return to current workflow</Button></div>}
    {error ? <div role="alert"><p>{error}</p><Button variant="secondary" onClick={() => refresh(n => n + 1)}>Retry saved version</Button></div> : selectedId !== null && !displayed ? <Skeleton className="h-32 w-full" /> : <>{displayed && <h2 className="break-words text-xl font-semibold">{displayed.name}</h2>}<WorkflowDefinitionView onSaved={onSaved} workflow={workflow} definition={displayed ?? workflow.definition} /></>}
  </section>;
}
