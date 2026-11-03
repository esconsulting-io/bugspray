import { CatalogVideoActions } from "./catalog-video-actions";
import { CATALOG_VIDEO_STAGED_MAX_BYTES } from "@shared/catalog-video-transfers";
import { catalogVideoResume, clearCatalogVideoResume, uploadCatalogVideoFile } from "./catalog-video-upload";
import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import type { WorkflowDefinition, WorkflowDetail, CatalogMutation } from "@shared/catalog";
import { CATALOG_VIDEO_MAX_BYTES } from "@shared/catalog-videos";
import { AFField, AFFieldLabel } from "@useagentflow/ui/react/primitives";
import { catalogApi } from "./catalog-api";
import { api, errorMessage, ApiError } from "./api";
import { CatalogButton as Button, CatalogInput as Input, CatalogTextarea as TextArea } from "./catalog-ui";
import { VideoPlayer } from "./components/video-player";

export function CatalogVideoPanel({ workflow, definition, onSaved }: { workflow: WorkflowDetail; definition: WorkflowDefinition; onSaved?: () => void }) {
  const [resume, setResume] = useState(() => catalogVideoResume(workflow.id));
  const [progress, setProgress] = useState(0), transfer = useRef<AbortController | null>(null);
  const [file, setFile] = useState<File | null>(null), [title, setTitle] = useState(resume?.draft.title ?? ""), [note, setNote] = useState(resume?.draft.note ?? "");
  const [capturedAt, setCapturedAt] = useState(resume?.draft.capturedAt ?? ""), [captureContext, setCaptureContext] = useState(resume?.draft.captureContext ?? "");
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [stale, setStale] = useState(false), [latest, setLatest] = useState<WorkflowDetail | null>(null);
  const request = useRef<{ key: string; id: string; file: File } | null>(null), pending = useRef(false);
  const canAttach = workflow.capabilities.canUpdateWorkflow && definition.id === workflow.definitionId;
  async function attach() {
    if (pending.current || stale) return;
    if (!file || !title.trim()) { setError("Choose a video and enter its title."); return; }
    if (file.size > CATALOG_VIDEO_STAGED_MAX_BYTES) { setError("Reference videos must be at most 500 MiB. Your saved text is unchanged."); return; }
    if (!/\.(mp4|webm)$/i.test(file.name)) { setError("Choose an MP4 or WebM file. Your saved text is unchanged."); return; }
    pending.current = true; setBusy(true); setError("");
    try {
      const key = JSON.stringify([title,note,capturedAt,captureContext]);
      const recovering = resume && resume.filename === file.name && resume.sizeBytes === file.size && resume.metadataKey === key ? resume : null;
      if (request.current?.key !== key || request.current.file !== file) request.current = { key,file,id:recovering?.attachmentRequestId ?? crypto.randomUUID() };
      const expectedVersion = latest?.version ?? recovering?.expectedVersion ?? workflow.version;
      let video: { filename: string; mimeType: string; dataBase64: string } | undefined, uploadId: string | undefined;
      if (file.size > CATALOG_VIDEO_MAX_BYTES) {
        transfer.current = new AbortController();
        uploadId = await uploadCatalogVideoFile(workflow.id,file,{attachmentRequestId:request.current.id,expectedVersion,metadataKey:key,draft:{title,note,capturedAt,captureContext}}, {signal:transfer.current.signal,onProgress:bytes=>setProgress(bytes),onState:setResume});
      } else {
        const dataBase64 = await new Promise<string>((resolve,reject)=>{
          const reader=new FileReader(); reader.onerror=()=>reject(new Error("Could not read this video.")); reader.onload=()=>resolve(String(reader.result).split(",")[1]); reader.readAsDataURL(file);
        });
        video={filename:file.name,mimeType:/\.mp4$/i.test(file.name)?"video/mp4":"video/webm",dataBase64};
      }
      const body={requestId:request.current.id,expectedVersion,title,note:note||null,capturedAt:capturedAt?new Date(capturedAt).toISOString():null,captureContext:captureContext||null,...(uploadId?{uploadId}:{video})};
      await api<CatalogMutation>(`/api/product-workflows/${encodeURIComponent(workflow.id)}/videos`,{method:"POST",signal:transfer.current?.signal,body:JSON.stringify(body)});
      clearCatalogVideoResume(workflow.id); setResume(null); setProgress(0);
      setFile(null); setTitle(""); setNote(""); setCapturedAt(""); setCaptureContext(""); request.current = null; onSaved?.();
    } catch (e) { setError(`${e instanceof DOMException && e.name === "AbortError" ? "Transfer cancelled. Resume with the same file when ready." : errorMessage(e)} Your saved text and attachment draft are preserved.`); if (e instanceof ApiError && e.response.code === "version_conflict") setStale(true); }
    finally { pending.current = false; setBusy(false); transfer.current = null; }
  }
  function refreshSaved() {
    setBusy(true);
    void catalogApi.getWorkflow(workflow.id, workflow.productId).then(saved => {
      setLatest(saved); setStale(false); setError("");
    }, failure => setError(errorMessage(failure))).finally(() => setBusy(false));
  }
  return <section className="workflow-videos space-y-6 mt-12 border-t border-zinc-200 pt-8"><h2>Reference videos (optional)</h2>
    <p className="text-sm text-slate-500">Walkthroughs help explain intended behavior. A workflow is complete without a video.</p>
    {!definition.videos.length && <p className="text-sm">No reference videos for this saved version.</p>}
    {definition.videos.map(video => <section key={video.artifactId} aria-label={`Reference video: ${video.title}`} className="space-y-3">
      <h3 className="font-semibold">{video.title}</h3>{video.note && <p className="whitespace-pre-wrap break-words text-sm">{video.note}</p>}
      <p className="text-sm text-slate-500">Attachment metadata by {video.author} · {new Date(video.createdAt).toLocaleString()}</p>
      <p className="text-sm">Illustrates <Link className="underline" to={`?definitionId=${encodeURIComponent(video.illustratedDefinitionId)}`}>saved version {video.illustratedSequence}</Link>{video.illustratedDefinitionId !== definition.id ? " · Earlier expectations" : ""}</p>
      {video.capturedAt && <p className="text-sm">Captured {new Date(video.capturedAt).toLocaleString()}</p>}{video.captureContext && <p className="whitespace-pre-wrap break-words text-sm">Capture context: {video.captureContext}</p>}
      <VideoPlayer artifact={{ id: video.artifactId, url: video.url }} />
      {canAttach && <CatalogVideoActions key={`${video.artifactId}:${definition.id}`} workflow={workflow} video={video} onSaved={onSaved} />}
    </section>)}
    {canAttach && <form className="space-y-4 border-t pt-4" onSubmit={e => { e.preventDefault(); void attach(); }}>
      <p className="text-sm">Attach one MP4 or WebM, up to 500 MiB. Files over 25 MiB use resumable parts. At most 10 videos per saved version. Workflow text saves separately.</p>
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      {resume && <div className="space-y-2 text-sm"><p>Resumable transfer: {resume.filename}. Choose the same file to continue after an interruption or reload.</p><Button type="button" variant="secondary" disabled={busy} onClick={() => { clearCatalogVideoResume(workflow.id); setResume(null); setProgress(0); request.current=null; }}>Start a new transfer</Button></div>}
      {busy && file && file.size > CATALOG_VIDEO_MAX_BYTES && <div className="space-y-2"><progress aria-label="Video upload progress" value={progress} max={file.size} className="w-full" /><p className="text-sm">Uploaded {(progress/1024/1024).toFixed(1)} of {(file.size/1024/1024).toFixed(1)} MiB</p><Button type="button" variant="secondary" onClick={() => transfer.current?.abort()}>Cancel transfer</Button></div>}
      {stale && <Button type="button" variant="secondary" disabled={busy} onClick={() => void refreshSaved()}>Refresh saved expectations for attachment</Button>}
      {latest && <section aria-label="Current expectations for attachment" className="space-y-2 rounded border p-3 text-sm"><p className="font-semibold">Review current saved version {latest.sequence} before retrying.</p><p>{latest.definition.name}</p><p className="whitespace-pre-wrap break-words">{latest.definition.behavior}</p><p className="whitespace-pre-wrap break-words">{latest.definition.expectedResult}</p>{latest.definition.prerequisites && <p className="whitespace-pre-wrap break-words">{latest.definition.prerequisites}</p>}{latest.definition.steps.length > 0 && <ol className="list-decimal pl-5">{latest.definition.steps.map((step, index) => <li key={index}>{step}</li>)}</ol>}<p>Your attachment draft is unchanged.</p></section>}
      <AFField><AFFieldLabel htmlFor="workflow-video-file">Reference video file</AFFieldLabel><input id="workflow-video-file" type="file" accept="video/mp4,video/webm,.mp4,.webm" disabled={busy} onChange={e => setFile(e.target.files?.[0] ?? null)} /></AFField>
      <AFField><AFFieldLabel htmlFor="workflow-video-title">Video title</AFFieldLabel><Input id="workflow-video-title" value={title} maxLength={200} disabled={busy} onChange={e => setTitle(e.target.value)} /></AFField>
      <AFField><AFFieldLabel htmlFor="workflow-video-note">Video note (optional)</AFFieldLabel><TextArea id="workflow-video-note" value={note} maxLength={4000} disabled={busy} onChange={e => setNote(e.target.value)} /></AFField>
      <AFField><AFFieldLabel htmlFor="workflow-video-date">Capture date and time (optional)</AFFieldLabel><Input id="workflow-video-date" type="datetime-local" value={capturedAt} disabled={busy} onChange={e => setCapturedAt(e.target.value)} /></AFField>
      <AFField><AFFieldLabel htmlFor="workflow-video-context">Capture context (optional)</AFFieldLabel><TextArea id="workflow-video-context" value={captureContext} maxLength={4000} disabled={busy} onChange={e => setCaptureContext(e.target.value)} /></AFField>
      <Button type="submit" disabled={busy || stale || (latest ?? workflow).effectiveArchived || (latest?.definition.videos.length ?? definition.videos.length) >= 10}>{busy ? "Attaching…" : "Attach reference video"}</Button>
    </form>}
  </section>;
}
