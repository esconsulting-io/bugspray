import { useId, useState } from "react";
import { AFConfirmDialog, AFField, AFFieldLabel } from "@useagentflow/ui/react/primitives";
import type { WorkflowDetail } from "@shared/catalog";
import type { WorkflowVideo } from "@shared/catalog-videos";
import { useVideoChange } from "./catalog-workflow-state";
import { CatalogButton as Button, CatalogInput as Input, CatalogTextarea as TextArea } from "./catalog-ui";

export function CatalogVideoActions({ workflow, video, onSaved }: { workflow: WorkflowDetail; video: WorkflowVideo; onSaved?: () => void }) {
  const uid = useId();
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const { action, setAction, open, confirm, setConfirm, title, setTitle, note, setNote, illustrated, setIllustrated, setFile, busy, error, stale, latest, current, targetExists, save, reconcile } = useVideoChange(workflow, video, onSaved);
  return <div className="space-y-3 text-sm">
    <div className="flex flex-wrap gap-2"><Button variant="secondary" disabled={busy} onClick={() => open("metadata")}>Edit video details</Button><Button variant="secondary" disabled={busy} onClick={() => open("replace")}>Replace video</Button><Button variant="ghost" disabled={busy} onClick={() => open("detach")}>Detach video</Button></div>
    {error && <p role="alert" className="text-red-700">{error}</p>}
    {stale && <Button disabled={busy} onClick={() => void reconcile()}>Refresh saved attachments</Button>}
    {latest && <section aria-label="Current expectations for video change" className="rounded border p-3"><p>Review saved version {latest.sequence}: {latest.definition.expectedResult}</p><p>Current videos: {latest.definition.videos.map(v => v.title).join(", ") || "None"}</p>{!targetExists && <p>This video is no longer attached. Cancel and choose a current attachment.</p>}</section>}
    {action && action !== "detach" && <form aria-label={action === "metadata" ? "Edit reference video" : "Replace reference video"} className="space-y-3 rounded border p-4" onSubmit={e => { e.preventDefault(); if (action === "replace") setConfirm(true); else void save(); }}>
      <p>Save a new version. Earlier attachment metadata and recordings stay available.</p>
      <AFField><AFFieldLabel htmlFor={`${uid}-title`}>Reference video title</AFFieldLabel><Input id={`${uid}-title`} value={title} required maxLength={200} disabled={busy} onChange={e => setTitle(e.target.value)} /></AFField>
      <AFField><AFFieldLabel htmlFor={`${uid}-note`}>Reference video note</AFFieldLabel><TextArea id={`${uid}-note`} value={note} maxLength={4000} disabled={busy} onChange={e => setNote(e.target.value)} /></AFField>
      {action === "metadata" ? <AFField><AFFieldLabel htmlFor={`${uid}-definition`}>Illustrated saved definition ID</AFFieldLabel><Input id={`${uid}-definition`} value={illustrated} required maxLength={200} disabled={busy} onChange={e => setIllustrated(e.target.value)} /></AFField> : <AFField><AFFieldLabel htmlFor={`${uid}-file`}>Replacement video file</AFFieldLabel><input id={`${uid}-file`} type="file" accept="video/mp4,video/webm,.mp4,.webm" disabled={busy} onChange={e => setFile(e.target.files?.[0] ?? null)} /></AFField>}
      <div className="flex gap-2"><Button type="submit" disabled={busy || stale || !targetExists || current.effectiveArchived}>{busy ? "Saving…" : action === "metadata" ? "Save video details" : "Review replacement"}</Button><Button type="button" variant="ghost" disabled={busy} onClick={() => setAction(null)}>Cancel video change</Button></div>
    </form>}
    <div ref={setHost} className="catalog-root catalog-overlay-root"><AFConfirmDialog className="catalog-dialog" portalContainer={host ?? undefined} open={confirm} title={action === "detach" ? "Detach video?" : "Replace video?"} description="This saves a new workflow version. Earlier saved versions keep their original recording and metadata; no media is deleted." confirmLabel={action === "detach" ? "Detach from current version" : "Save replacement"} pendingLabel="Saving…" onCancel={() => !busy && setConfirm(false)} onConfirm={save} /></div>
  </div>;
}
