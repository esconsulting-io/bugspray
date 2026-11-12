// Non-visual workflow page logic shared by the classic catalog and the new view: loading, saving, conflict recovery,
// lifecycle actions, saved-version history, reference-video transfers and suite links. Components own only presentation.
import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { useSearchParams } from "react-router-dom";
import { createProductWorkflowSchema, type CatalogMutation, type ProductArea, type ProductWorkflow, type WorkflowDefinition, type WorkflowDefinitionList, type WorkflowDetail } from "@shared/catalog";
import { CATALOG_VIDEO_MAX_ATTACHMENTS, CATALOG_VIDEO_MAX_BYTES, type WorkflowVideo } from "@shared/catalog-videos";
import { CATALOG_VIDEO_STAGED_MAX_BYTES } from "@shared/catalog-video-transfers";
import type { WorkflowSuiteLinks } from "@shared/workflow-suite-links";
import { api, ApiError, errorMessage } from "./api";
import { catalogApi } from "./catalog-api";
import { catalogVideoResume, clearCatalogVideoResume, uploadCatalogVideoFile } from "./catalog-video-upload";

type PendingRequest = { key: string; id: string; file?: File | null };

/** Reuses the idempotency key while the submitted content (and file) is unchanged, so retries replay instead of duplicating. */
export function requestIdFor(request: MutableRefObject<PendingRequest | null>, key: string, file?: File | null, fallbackId?: string) {
  if (request.current?.key !== key || request.current.file !== file) request.current = { key, file, id: fallbackId ?? crypto.randomUUID() };
  return request.current.id;
}

export const isVersionConflict = (error: unknown) => error instanceof ApiError && error.response.code === "version_conflict";
export const videoMimeType = (filename: string) => /\.mp4$/i.test(filename) ? "video/mp4" : "video/webm";
export const isReferenceVideoFile = (filename: string) => /\.(mp4|webm)$/i.test(filename);

/** Reads a small video into the inline attachment envelope the API accepts. */
export function inlineVideo(file: File, failure: string) {
  return new Promise<{ filename: string; mimeType: string; dataBase64: string }>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(failure));
    reader.onload = () => resolve({ filename: file.name, mimeType: videoMimeType(file.name), dataBase64: String(reader.result).split(",")[1] });
    reader.readAsDataURL(file);
  });
}

export const workflowDate = (value: string) => new Date(value).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

/** The server's public workflow URL with its exact historical selector intact. */
export const savedVersionUrl = (workflow: WorkflowDetail, definition: WorkflowDefinition) => `${workflow.url}?definitionId=${encodeURIComponent(definition.id)}`;

/** Clipboard copy with an announced outcome. */
export function useClipboardStatus() {
  const [status, setStatus] = useState("");
  async function copy(value: string, success: string, failure: string) {
    try { await navigator.clipboard.writeText(value); setStatus(success); }
    catch { setStatus(failure); }
  }
  return { status, copy };
}

/** Loads a workflow; changing the selected saved version or `refresh()` reloads it. */
export function useWorkflowDetail(productId: string, workflowId: string, selectedId: string | null) {
  const [workflow, setWorkflow] = useState<WorkflowDetail | null>(null), [error, setError] = useState(""), [revision, refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController(); setWorkflow(null); setError("");
    void catalogApi.getWorkflow(workflowId, productId, controller.signal).then(setWorkflow).catch(e => { if (!controller.signal.aborted) setError(errorMessage(e)); });
    return () => controller.abort();
  }, [productId, workflowId, selectedId, revision]);
  return { workflow, error, revision, refresh: () => refresh(n => n + 1) };
}

export const workflowFieldLabels = { name: "Name", behavior: "Behavior", expectedResult: "Expected result", prerequisites: "Prerequisites (optional)" };
export type WorkflowDraftField = keyof typeof workflowFieldLabels;

/**
 * Create/edit workflow form state. Edits save a new version against the version the draft started from; a version
 * conflict keeps the draft and requires refreshing the saved workflow (shown as `latest`) before saving again.
 */
export function useWorkflowEditor({ uid, workflow, area, onSaved, onCreated }: { uid: string; workflow?: WorkflowDetail; area?: ProductArea; onSaved?: () => void; onCreated?: (workflowId: string) => void }) {
  const pending = useRef(false), request = useRef<PendingRequest | null>(null);
  const [draft, setDraft] = useState({ name: workflow?.definition.name ?? "", behavior: workflow?.definition.behavior ?? "", expectedResult: workflow?.definition.expectedResult ?? "", prerequisites: workflow?.definition.prerequisites ?? "" });
  const [steps, setSteps] = useState<string[]>(workflow?.definition.steps ?? []), [fields, setFields] = useState<Record<string, string[]>>({});
  const [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const [expectedVersion, setExpectedVersion] = useState(workflow?.version);
  const [stale, setStale] = useState(false), [latest, setLatest] = useState<WorkflowDetail | null>(null);
  async function reconcile() {
    if (!workflow) return;
    setBusy(true);
    try {
      const saved = await catalogApi.getWorkflow(workflow.id, workflow.productId);
      setLatest(saved); setExpectedVersion(saved.version); setStale(false); setError(""); request.current = null;
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }
  async function save() {
    if (pending.current || stale) return;
    const parsed = createProductWorkflowSchema.safeParse({ ...draft, prerequisites: draft.prerequisites || null, steps, requestId: "validate" });
    if (!parsed.success) {
      setFields(Object.fromEntries(parsed.error.issues.map(i => [String(i.path[0] ?? "content"), [i.message]])));
      const field = parsed.error.issues[0].path[0];
      document.getElementById(field === "steps" ? `${uid}-step-${String(parsed.error.issues[0].path[1] ?? 0)}` : `${uid}-${String(field)}`)?.focus();
      return;
    }
    const { requestId: _, ...content } = parsed.data, requestId = requestIdFor(request, JSON.stringify({ ...content, expectedVersion }));
    pending.current = true; setBusy(true); setFields({}); setError("");
    try {
      if (workflow) {
        await catalogApi.updateWorkflow(workflow.id, { ...content, expectedVersion, requestId });
        onSaved?.();
      } else {
        const saved = await catalogApi.createWorkflow(area!.id, { ...content, requestId });
        onCreated?.(saved.result.id);
      }
    } catch (e) {
      setError(e instanceof ApiError && e.status < 500 ? e.message : "Could not save this workflow. Your draft is preserved. Try saving again.");
      if (isVersionConflict(e)) { setStale(true); setLatest(null); }
      if (e instanceof ApiError) { setFields(e.response.fieldErrors || {}); if (e.response.fieldErrors?.name) document.getElementById(`${uid}-name`)?.focus(); }
    } finally { pending.current = false; setBusy(false); }
  }
  const editField = (key: WorkflowDraftField, value: string) => setDraft(d => ({ ...d, [key]: value }));
  const editStep = (index: number, value: string) => setSteps(s => s.map((v, i) => i === index ? value : v));
  /** Swaps a step with its neighbour (`offset` -1 moves it up, 1 down). */
  const moveStep = (index: number, offset: -1 | 1) => setSteps(s => { const next = [...s]; [next[index + offset], next[index]] = [next[index], next[index + offset]]; return next; });
  const removeStep = (index: number) => setSteps(s => s.filter((_, i) => i !== index));
  const addStep = () => setSteps(s => [...s, ""]);
  return { draft, editField, steps, editStep, moveStep, removeStep, addStep, fields, error, busy, stale, latest, save, reconcile };
}

export type WorkflowLifecycleAction = "move" | "archive" | "restore";

/** Move, archive and restore for one workflow, including active-area choices and conflict recovery. */
export function useWorkflowLifecycle(workflow: ProductWorkflow, onSaved: () => void, uid: string) {
  const pending = useRef(false), request = useRef<PendingRequest | null>(null);
  const [action, setAction] = useState<WorkflowLifecycleAction | null>(null), [areaId, setAreaId] = useState(workflow.areaId), [name, setName] = useState(workflow.name);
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
  function open(value: string) { setAction(value as WorkflowLifecycleAction); setVersion(workflow.version); setAreaId(workflow.areaId); setName(workflow.name); setError(""); setNameError(""); setStale(false); request.current = null; }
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
    const requestId = requestIdFor(request, JSON.stringify({ action, ...body }));
    pending.current = true; setBusy(true); setError(""); setNameError("");
    try { await catalogApi.lifecycle(workflow.id, action, { ...body, requestId }); setAction(null); onSaved(); }
    catch (e) {
      setError(errorMessage(e));
      if (e instanceof ApiError) {
        if (isVersionConflict(e)) setStale(true);
        const messages = e.response.fieldErrors?.name;
        if (messages?.length) { setNameError(messages.join(" ")); document.getElementById(`${uid}-name`)?.focus(); }
      }
    }
    finally { pending.current = false; setBusy(false); }
  }
  const destination = areas.find(a => a.id === areaId);
  return { options, action, setAction, open, areaId, setAreaId, destination, name, setName, areas, loading, busy, error, nameError, stale, reconcile, save };
}

/** Saved-version history plus the exact historical definition selected by `?definitionId=`. */
export function useWorkflowHistory(workflow: WorkflowDetail) {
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
  // Never render the current definition while an exact historical request is pending or unavailable.
  const displayed = selectedId === null ? workflow.definition : selected?.id === selectedId ? selected : null;
  function choose(id: string | null) { const next = new URLSearchParams(params); if (id === null) next.delete("definitionId"); else next.set("definitionId", id); setParams(next); }
  const items = history?.items ?? [];
  /** The selected historical version when it is not on the visible history page. */
  const offPage = selectedId !== null && selected && !items.some(d => d.id === selected.id) ? selected : null;
  return { selectedId, history, items, offPage, cursor, setCursor, selected, displayed, error, historyError, refresh: () => refresh(n => n + 1), choose };
}

/**
 * Attaching a reference video to the current saved version. Files up to 25 MiB are sent inline; larger files (up to
 * 500 MiB) use resumable parts whose progress survives reloads until the attachment is saved or the transfer is reset.
 */
export function useVideoAttachment(workflow: WorkflowDetail, definition: WorkflowDefinition, onSaved?: () => void) {
  const [resume, setResume] = useState(() => catalogVideoResume(workflow.id));
  const [progress, setProgress] = useState(0), transfer = useRef<AbortController | null>(null);
  const [file, setFile] = useState<File | null>(null), [title, setTitle] = useState(resume?.draft.title ?? ""), [note, setNote] = useState(resume?.draft.note ?? "");
  const [capturedAt, setCapturedAt] = useState(resume?.draft.capturedAt ?? ""), [captureContext, setCaptureContext] = useState(resume?.draft.captureContext ?? "");
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [stale, setStale] = useState(false), [latest, setLatest] = useState<WorkflowDetail | null>(null);
  const request = useRef<PendingRequest | null>(null), pending = useRef(false);
  const canAttach = Boolean(workflow.capabilities.canUpdateWorkflow) && definition.id === workflow.definitionId;
  async function attach() {
    if (pending.current || stale) return false;
    if (!file || !title.trim()) { setError("Choose a video and enter its title."); return false; }
    if (file.size > CATALOG_VIDEO_STAGED_MAX_BYTES) { setError("Reference videos must be at most 500 MiB. Your saved text is unchanged."); return false; }
    if (!isReferenceVideoFile(file.name)) { setError("Choose an MP4 or WebM file. Your saved text is unchanged."); return false; }
    pending.current = true; setBusy(true); setError("");
    try {
      const key = JSON.stringify([title,note,capturedAt,captureContext]);
      const recovering = resume && resume.filename === file.name && resume.sizeBytes === file.size && resume.metadataKey === key ? resume : null;
      const requestId = requestIdFor(request, key, file, recovering?.attachmentRequestId);
      const expectedVersion = latest?.version ?? recovering?.expectedVersion ?? workflow.version;
      let video: { filename: string; mimeType: string; dataBase64: string } | undefined, uploadId: string | undefined;
      if (file.size > CATALOG_VIDEO_MAX_BYTES) {
        transfer.current = new AbortController();
        uploadId = await uploadCatalogVideoFile(workflow.id,file,{attachmentRequestId:requestId,expectedVersion,metadataKey:key,draft:{title,note,capturedAt,captureContext}}, {signal:transfer.current.signal,onProgress:bytes=>setProgress(bytes),onState:setResume});
      } else video = await inlineVideo(file, "Could not read this video.");
      const body={requestId,expectedVersion,title,note:note||null,capturedAt:capturedAt?new Date(capturedAt).toISOString():null,captureContext:captureContext||null,...(uploadId?{uploadId}:{video})};
      await api<CatalogMutation>(`/api/product-workflows/${encodeURIComponent(workflow.id)}/videos`,{method:"POST",signal:transfer.current?.signal,body:JSON.stringify(body)});
      clearCatalogVideoResume(workflow.id); setResume(null); setProgress(0);
      setFile(null); setTitle(""); setNote(""); setCapturedAt(""); setCaptureContext(""); request.current = null; onSaved?.();
      return true;
    } catch (e) { setError(`${e instanceof DOMException && e.name === "AbortError" ? "Transfer cancelled. Resume with the same file when ready." : errorMessage(e)} Your saved text and attachment draft are preserved.`); if (isVersionConflict(e)) setStale(true); return false; }
    finally { pending.current = false; setBusy(false); transfer.current = null; }
  }
  function refreshSaved() {
    setBusy(true);
    void catalogApi.getWorkflow(workflow.id, workflow.productId).then(saved => {
      setLatest(saved); setStale(false); setError("");
    }, failure => setError(errorMessage(failure))).finally(() => setBusy(false));
  }
  /** Forgets the resumable transfer so the next attachment starts fresh. */
  function startNewTransfer() { clearCatalogVideoResume(workflow.id); setResume(null); setProgress(0); request.current = null; }
  const cancelTransfer = () => transfer.current?.abort();
  const chunked = Boolean(file && file.size > CATALOG_VIDEO_MAX_BYTES);
  /** No attachment is possible: the workflow is archived or the saved version already holds the maximum. */
  const closed = (latest ?? workflow).effectiveArchived || (latest?.definition.videos.length ?? definition.videos.length) >= CATALOG_VIDEO_MAX_ATTACHMENTS;
  const blocked = busy || stale || closed;
  return { canAttach, closed, resume, progress, chunked, file, setFile, title, setTitle, note, setNote, capturedAt, setCapturedAt, captureContext, setCaptureContext, busy, error, stale, latest, blocked, attach, refreshSaved, startNewTransfer, cancelTransfer };
}

export type VideoChangeAction = "metadata" | "replace" | "detach";

/** Editing details of, replacing or detaching one reference video; each change saves a new workflow version. */
export function useVideoChange(workflow: WorkflowDetail, video: WorkflowVideo, onSaved?: () => void) {
  const pending = useRef(false), request = useRef<PendingRequest | null>(null);
  const [action, setAction] = useState<VideoChangeAction | null>(null), [confirm, setConfirm] = useState(false);
  const [title, setTitle] = useState(video.title), [note, setNote] = useState(video.note ?? ""), [illustrated, setIllustrated] = useState(video.illustratedDefinitionId);
  const [file, setFile] = useState<File | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [stale, setStale] = useState(false), [latest, setLatest] = useState<WorkflowDetail | null>(null);
  const current = latest ?? workflow, targetExists = current.definition.videos.some(v => v.artifactId === video.artifactId);
  function open(next: VideoChangeAction) { setAction(next); setConfirm(next === "detach"); setTitle(video.title); setNote(video.note ?? ""); setIllustrated(video.illustratedDefinitionId); setError(""); setStale(false); setLatest(null); setFile(null); request.current = null; }
  async function save() {
    if (pending.current || stale || !action || !targetExists) return;
    pending.current = true; setBusy(true); setError("");
    try {
      let body: Record<string, unknown> = { expectedVersion: current.version };
      if (action !== "detach") body = { ...body, title, note: note || null, ...(action === "metadata" ? { illustratedDefinitionId: illustrated } : {}) };
      const replacement = action === "replace" ? file : null;
      if (action === "replace" && (!file || file.size > CATALOG_VIDEO_MAX_BYTES || !isReferenceVideoFile(file.name))) throw new Error("Choose an MP4 or WebM file at most 25 MiB.");
      const requestId = requestIdFor(request, JSON.stringify([action, body]), replacement);
      if (replacement) body.video = await inlineVideo(replacement, "Could not read the replacement video.");
      const route = `/api/product-workflows/${encodeURIComponent(workflow.id)}/videos/${encodeURIComponent(video.artifactId)}`;
      await api(`${route}${action === "replace" ? "/replace" : ""}`, { method: action === "metadata" ? "PATCH" : action === "detach" ? "DELETE" : "POST", body: JSON.stringify({ ...body, requestId }) });
      setAction(null); setConfirm(false); request.current = null; onSaved?.();
    } catch (e) { setConfirm(false); setError(`${errorMessage(e)} Your saved expectations, earlier recordings and draft are preserved.`); if (isVersionConflict(e)) setStale(true); }
    finally { pending.current = false; setBusy(false); }
  }
  async function reconcile() {
    setBusy(true);
    const saved = await catalogApi.getWorkflow(workflow.id, workflow.productId).catch(failure => { setError(errorMessage(failure)); return null; });
    setBusy(false);
    if (saved) { request.current = null; setError(""); setStale(false); setLatest(saved); }
  }
  return { action, setAction, open, confirm, setConfirm, title, setTitle, note, setNote, illustrated, setIllustrated, file, setFile, busy, error, stale, latest, current, targetExists, save, reconcile };
}

/** Repository-declared suite inventories that reference one stable workflow. */
export function useWorkflowSuiteLinks(productId: string, workflowId: string) {
  const [data, setData] = useState<WorkflowSuiteLinks | null>(null), [error, setError] = useState("");
  const [cursor, setCursor] = useState<string | null>(null), [retry, refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController(); setData(null); setError("");
    void api<WorkflowSuiteLinks>(`/api/suite-inventories/workflow-links?${new URLSearchParams({ productId, workflowId, ...(cursor ? { cursor } : {}) })}`, { signal: controller.signal }).then(setData).catch(e => { if (!controller.signal.aborted) setError(errorMessage(e)); });
    return () => controller.abort();
  }, [productId, workflowId, cursor, retry]);
  return { data, error, cursor, setCursor, refresh: () => refresh(n => n + 1) };
}
