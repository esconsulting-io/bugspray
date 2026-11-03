import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { CurrentWorkflowBatch } from "@shared/catalog-retrieval";
import type { WorkflowSuiteLinks } from "@shared/workflow-suite-links";
import { catalogApi } from "./catalog-api";
import { api, errorMessage } from "./api";
import { CatalogButton as Button } from "./catalog-ui";

export function SuiteWorkflowLinks({ productId, workflowIds }: { productId: string; workflowIds: string[] }) {
  const [data, setData] = useState<CurrentWorkflowBatch | null>(null), [error, setError] = useState("");
  const [retry, refresh] = useState(0);
  const ids = JSON.stringify(workflowIds);
  useEffect(() => {
    const controller = new AbortController(); setData(null); setError("");
    if (workflowIds.length) void catalogApi.resolveCurrentWorkflows(productId, workflowIds, controller.signal).then(setData).catch(e => { if (!controller.signal.aborted) setError(errorMessage(e)); });
    return () => controller.abort();
  }, [productId, ids, retry]);
  if (!workflowIds.length) return <p>No workflow references declared.</p>;
  return <section aria-label="Declared workflow references" className="space-y-2">
    <p>Current intent: stable workflow references resolve to today’s saved expectations. A validation run must record the exact definition IDs it used; this view is not historical execution evidence.</p>
    {error ? <p role="alert">Workflow references unavailable: {error}</p> : !data ? <p role="status">Resolving workflow references…</p> : <ul className="space-y-2">{data.items.map((item, i) => <li key={i}>
      <code className="break-all">{item.workflowId}</code> · {"workflow" in item ? <><a className="underline" href={item.workflow.url}>{item.workflow.name}</a> · {item.workflow.productName} / {item.workflow.areaName} · {item.status === "archived" ? "Archived / inactive" : "Current intent resolved"}<p>Current definition: <a className="break-all underline" href={`${item.workflow.url}?definitionId=${encodeURIComponent(item.workflow.definitionId)}`}>{item.workflow.definitionId}</a> · Saved version {item.workflow.sequence}</p></> : item.status === "invalid" ? "Invalid reference" : "Missing or unavailable in this product/workspace"}
    </li>)}</ul>}
    <Button variant="ghost" onClick={() => refresh(n => n + 1)}>Refresh workflow references</Button>
  </section>;
}

export function WorkflowRegisteredSuites({ productId, workflowId }: { productId: string; workflowId: string }) {
  const [data, setData] = useState<WorkflowSuiteLinks | null>(null), [error, setError] = useState("");
  const [cursor, setCursor] = useState<string | null>(null), [retry, refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController(); setData(null); setError("");
    void api<WorkflowSuiteLinks>(`/api/suite-inventories/workflow-links?${new URLSearchParams({ productId, workflowId, ...(cursor ? { cursor } : {}) })}`, { signal: controller.signal }).then(setData).catch(e => { if (!controller.signal.aborted) setError(errorMessage(e)); });
    return () => controller.abort();
  }, [productId, workflowId, cursor, retry]);
  return <section className="workflow-suite-declarations space-y-3 text-sm" aria-label="Registered suite declarations"><h2>Registered suite declarations</h2>
    <p>Read-only links derived from repository manifests. These declare intent for this stable workflow across saved versions; they do not prove exhaustive automation or a pass against any definition. Candidate snapshots below may be historical.</p>
    {error ? <p role="alert">Suite links unavailable: {error}</p> : !data ? <p role="status">Loading suite declarations…</p> : data.status === "unavailable" ? <p>Suite links unavailable for the configured repository/product.</p> : !data.items.length ? <p>No imported candidate inventory declares this workflow in the configured repository.</p> : <ul className="space-y-3">{data.items.map(item => <li key={`${item.inventoryId}:${item.pullRequestNumber}`}><Link className="underline" to={item.url}>{item.repository} · PR #{item.pullRequestNumber}</Link><p className="break-all">Candidate: <code>{item.candidateCommit}</code> · Inventory: <code>{item.inventoryId}</code></p><p className="break-all">{item.manifestPath} · SHA-256: {item.manifestDigest}</p><ul>{item.suites.map(s => <li key={s.id}>{s.name} · <code>{s.id}</code></li>)}</ul></li>)}</ul>}
    <div className="flex gap-2"><Button variant="ghost" onClick={() => refresh(n => n + 1)}>Refresh suite links</Button>{cursor && <Button variant="secondary" onClick={() => setCursor(null)}>First inventories</Button>}{data?.nextCursor && <Button variant="secondary" onClick={() => setCursor(data.nextCursor)}>More inventories</Button>}</div>
  </section>;
}
