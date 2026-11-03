import { useId, useRef, useState } from "react";
import { AFConfirmDialog, AFField, AFFieldLabel } from "@useagentflow/ui/react/primitives";
import type { WorkflowDetail } from "@shared/catalog";
import { CATALOG_VIDEO_MAX_BYTES, type WorkflowVideo } from "@shared/catalog-videos";
import { api, ApiError, errorMessage } from "./api";
import { catalogApi } from "./catalog-api";
import { CatalogButton as Button, CatalogInput as Input, CatalogTextarea as TextArea } from "./catalog-ui";

type Action = "metadata" | "replace" | "detach";
export function CatalogVideoActions({ workflow, video, onSaved }: { workflow: WorkflowDetail; video: WorkflowVideo; onSaved?: () => void }) {
  const uid = useId(), pending = useRef(false), request = useRef<{ key: string; file: File | null; id: string } | null>(null);
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [action, setAction] = useState<Action | null>(null), [confirm, setConfirm] = useState(false);
  const [title, setTitle] = useState(video.title), [note, setNote] = useState(video.note ?? ""), [illustrated, setIllustrated] = useState(video.illustratedDefinitionId);
  const [file, setFile] = useState<File | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [stale, setStale] = useState(false), [latest, setLatest] = useState<WorkflowDetail | null>(null);
  const current = latest ?? workflow, targetExists = current.definition.videos.some(v => v.artifactId === video.artifactId);
  function open(next: Action) { setAction(next); setConfirm(next === "detach"); setTitle(video.title); setNote(video.note ?? ""); setIllustrated(video.illustratedDefinitionId); setError(""); setStale(false); setLatest(null); setFile(null); request.current = null; }
  async function save() {
    if (pending.current || stale || !action || !targetExists) return;
    pending.current = true; setBusy(true); setError("");
    try {
      let body: Record<string, unknown> = { expectedVersion: current.version };
      if (action !== "detach") body = { ...body, title, note: note || null, ...(action === "metadata" ? { illustratedDefinitionId: illustrated } : {}) };
      if (action === "replace") {
        if (!file || file.size > CATALOG_VIDEO_MAX_BYTES || !/\.(mp4|webm)$/i.test(file.name)) throw new Error("Choose an MP4 or WebM file at most 25 MiB.");
        const dataBase64 = await new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onerror = () => reject(new Error("Could not read the replacement video.")); reader.onload = () => resolve(String(reader.result).split(",")[1]); reader.readAsDataURL(file); });
        const key = JSON.stringify([action, body]);
        if (request.current?.key !== key || request.current.file !== file) request.current = { key, file, id: crypto.randomUUID() };
        body.video = { filename: file.name, mimeType: /\.mp4$/i.test(file.name) ? "video/mp4" : "video/webm", dataBase64 };
      } else {
        const key = JSON.stringify([action, body]);
        if (request.current?.key !== key) request.current = { key, file: null, id: crypto.randomUUID() };
      }
      const route = `/api/product-workflows/${encodeURIComponent(workflow.id)}/videos/${encodeURIComponent(video.artifactId)}`;
      await api(`${route}${action === "replace" ? "/replace" : ""}`, { method: action === "metadata" ? "PATCH" : action === "detach" ? "DELETE" : "POST", body: JSON.stringify({ ...body, requestId: request.current!.id }) });
      setAction(null); setConfirm(false); request.current = null; onSaved?.();
    } catch (e) { setConfirm(false); setError(`${errorMessage(e)} Your saved expectations, earlier recordings and draft are preserved.`); if (e instanceof ApiError && e.response.code === "version_conflict") setStale(true); }
    finally { pending.current = false; setBusy(false); }
  }
  async function reconcile() {
    setBusy(true);
    const saved = await catalogApi.getWorkflow(workflow.id, workflow.productId).catch(failure => { setError(errorMessage(failure)); return null; });
    setBusy(false);
    if (saved) { request.current = null; setError(""); setStale(false); setLatest(saved); }
  }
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
