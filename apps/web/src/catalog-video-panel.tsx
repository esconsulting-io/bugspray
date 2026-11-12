import { CatalogVideoActions } from "./catalog-video-actions";
import { useVideoAttachment } from "./catalog-workflow-state";
import { Link } from "react-router-dom";
import type { WorkflowDefinition, WorkflowDetail } from "@shared/catalog";
import { AFField, AFFieldLabel } from "@useagentflow/ui/react/primitives";
import { CatalogButton as Button, CatalogInput as Input, CatalogTextarea as TextArea } from "./catalog-ui";
import { VideoPlayer } from "./components/video-player";

export function CatalogVideoPanel({ workflow, definition, onSaved }: { workflow: WorkflowDetail; definition: WorkflowDefinition; onSaved?: () => void }) {
  const { canAttach, resume, progress, chunked, file, setFile, title, setTitle, note, setNote, capturedAt, setCapturedAt, captureContext, setCaptureContext, busy, error, stale, latest, blocked, attach, refreshSaved, startNewTransfer, cancelTransfer } = useVideoAttachment(workflow, definition, onSaved);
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
      {resume && <div className="space-y-2 text-sm"><p>Resumable transfer: {resume.filename}. Choose the same file to continue after an interruption or reload.</p><Button type="button" variant="secondary" disabled={busy} onClick={startNewTransfer}>Start a new transfer</Button></div>}
      {busy && file && chunked && <div className="space-y-2"><progress aria-label="Video upload progress" value={progress} max={file.size} className="w-full" /><p className="text-sm">Uploaded {(progress/1024/1024).toFixed(1)} of {(file.size/1024/1024).toFixed(1)} MiB</p><Button type="button" variant="secondary" onClick={cancelTransfer}>Cancel transfer</Button></div>}
      {stale && <Button type="button" variant="secondary" disabled={busy} onClick={() => void refreshSaved()}>Refresh saved expectations for attachment</Button>}
      {latest && <section aria-label="Current expectations for attachment" className="space-y-2 rounded border p-3 text-sm"><p className="font-semibold">Review current saved version {latest.sequence} before retrying.</p><p>{latest.definition.name}</p><p className="whitespace-pre-wrap break-words">{latest.definition.behavior}</p><p className="whitespace-pre-wrap break-words">{latest.definition.expectedResult}</p>{latest.definition.prerequisites && <p className="whitespace-pre-wrap break-words">{latest.definition.prerequisites}</p>}{latest.definition.steps.length > 0 && <ol className="list-decimal pl-5">{latest.definition.steps.map((step, index) => <li key={index}>{step}</li>)}</ol>}<p>Your attachment draft is unchanged.</p></section>}
      <AFField><AFFieldLabel htmlFor="workflow-video-file">Reference video file</AFFieldLabel><input id="workflow-video-file" type="file" accept="video/mp4,video/webm,.mp4,.webm" disabled={busy} onChange={e => setFile(e.target.files?.[0] ?? null)} /></AFField>
      <AFField><AFFieldLabel htmlFor="workflow-video-title">Video title</AFFieldLabel><Input id="workflow-video-title" value={title} maxLength={200} disabled={busy} onChange={e => setTitle(e.target.value)} /></AFField>
      <AFField><AFFieldLabel htmlFor="workflow-video-note">Video note (optional)</AFFieldLabel><TextArea id="workflow-video-note" value={note} maxLength={4000} disabled={busy} onChange={e => setNote(e.target.value)} /></AFField>
      <AFField><AFFieldLabel htmlFor="workflow-video-date">Capture date and time (optional)</AFFieldLabel><Input id="workflow-video-date" type="datetime-local" value={capturedAt} disabled={busy} onChange={e => setCapturedAt(e.target.value)} /></AFField>
      <AFField><AFFieldLabel htmlFor="workflow-video-context">Capture context (optional)</AFFieldLabel><TextArea id="workflow-video-context" value={captureContext} maxLength={4000} disabled={busy} onChange={e => setCaptureContext(e.target.value)} /></AFField>
      <Button type="submit" disabled={blocked}>{busy ? "Attaching…" : "Attach reference video"}</Button>
    </form>}
  </section>;
}
