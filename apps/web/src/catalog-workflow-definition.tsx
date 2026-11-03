import { CatalogVideoPanel } from "./catalog-video-panel";
import { useState } from "react";
import { ChevronRight, Link as LinkIcon } from "lucide-react";
import type { WorkflowDetail, WorkflowDefinition } from "@shared/catalog";
import { CatalogButton } from "./catalog-ui";

export function WorkflowReferences({ workflow, definition }: { workflow: WorkflowDetail; definition: WorkflowDefinition }) {
  const [copyStatus, setCopyStatus] = useState("");
  // Keep the server's public workflow URL intact, including its exact historical selector.
  const savedUrl = `${workflow.url}?definitionId=${encodeURIComponent(definition.id)}`;
  async function copy(value: string, label: string) {
    try { await navigator.clipboard.writeText(value); setCopyStatus(`${label} copied.`); }
    catch { setCopyStatus("Could not use the clipboard. Select the ID or link below and copy it."); }
  }
  return <div className="workflow-references">
    <details><summary>References <ChevronRight size={12} aria-hidden="true" /></summary>
      <div className="workflow-reference-content">
        <p>Saved version {definition.sequence}</p>
        <div className="workflow-copy-actions">{[
          [workflow.id, "Workflow ID", "Copy workflow ID"],
          [definition.id, "Version ID", "Copy saved version ID"],
          [workflow.url, "Workflow link", "Copy workflow link"],
          [savedUrl, "Version link", "Copy saved version link"],
        ].map(([value, label, accessible]) => <CatalogButton key={label} variant="secondary" aria-label={accessible} onClick={() => void copy(value, label === "Version ID" ? "Saved version ID" : label === "Version link" ? "Saved version link" : label)}><LinkIcon size={14} aria-hidden="true" />{label}</CatalogButton>)}</div>
        <p>Workflow ID: <code>{workflow.id}</code></p>
        <p>Saved version ID (definition ID): <code>{definition.id}</code></p>
        <a href={workflow.url}>{workflow.url}</a><a href={savedUrl}>{savedUrl}</a>
        <p>The workflow ID stays with this workflow. The saved version ID identifies these exact expectations.</p>
        <p>These are saved expectations. No QA results have been recorded by this capability.</p>
      </div>
    </details>
    <p>Copy the workflow ID or exact saved-version reference.</p>
    {copyStatus && <p role="status" aria-live="polite">{copyStatus}</p>}
  </div>;
}

export function WorkflowDefinitionView({ workflow, definition: selected, references = true, onSaved }: { onSaved?: () => void; workflow: WorkflowDetail; definition?: WorkflowDefinition; references?: boolean }) {
  const d = selected ?? workflow.definition;
  return <div className="workflow-definition">
    <section className="workflow-behavior"><h2>Behavior</h2><p>{d.behavior}</p></section>
    <section className="workflow-expected"><h2>Expected result</h2><p>{d.expectedResult}</p></section>
    {d.prerequisites !== null && <section className="workflow-prerequisites"><h2>Prerequisites</h2><p>{d.prerequisites}</p></section>}
    {d.steps.length > 0 && <section className="workflow-steps"><div className="workflow-steps-label"><h2 aria-label="Ordered steps">Steps</h2><span>{d.steps.length} {d.steps.length === 1 ? "step" : "steps"}</span></div><ol>{d.steps.map((step, i) => <li key={i}><span aria-hidden="true" data-step={i + 1} /><p>{step}</p></li>)}</ol></section>}
    <CatalogVideoPanel workflow={workflow} definition={d} onSaved={onSaved} />
    {references && <WorkflowReferences workflow={workflow} definition={d} />}
  </div>;
}
