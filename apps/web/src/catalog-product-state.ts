// Non-visual product and area logic shared by the classic catalog and the new view: saving with optimistic
// concurrency, archive/restore lifecycle, archive notices and shareable links. Components own only presentation.
import { useRef, useState } from "react";
import { createProductSchema, type Product } from "@shared/catalog";
import { ApiError, errorMessage } from "./api";
import { catalogApi } from "./catalog-api";
import { isVersionConflict, requestIdFor } from "./catalog-workflow-state";

type PendingRequest = { key: string; id: string };
export type CatalogFieldErrors = Record<string, string[]>;

/** "product" or "area": the noun used in labels and messages. */
export const entityNoun = (area: boolean) => area ? "area" : "product";

/** Why an archived record is hidden: archived itself, or only through an archived product or area. */
export const archiveStatusLabel = (record: { ownArchivedAt: string | null }) => record.ownArchivedAt ? "Individually archived" : "Hidden by archived ancestor";

/** The sentences explaining an archived record; empty while it is active. */
export function archiveNotices(record: Product): string[] {
  if (!record.effectiveArchived) return [];
  const ancestors = record.archivedAncestors ?? [];
  return [
    ...(record.ownArchivedAt ? ["This record is individually archived."] : []),
    ...(ancestors.length ? [`Hidden by archived ${ancestors.map(a => `${a.kind} “${a.name}”`).join(" and ")}. Restore ancestors first.`] : []),
    "Direct links and saved versions remain available."
  ];
}

/** Copies a link and resolves with the message to announce. */
export async function copyCatalogLink(url: string) {
  return navigator.clipboard.writeText(url).then(
    () => "Link copied.",
    () => "Could not copy the link. Copy the current page address from your browser."
  );
}

/**
 * Create/edit form state for a product, or for an area when `areaProductId` is set. Saves carry the version the draft
 * started from; a version conflict keeps the draft and requires reloading the saved record (shown as `latest`).
 * `focusField` receives the name of the first invalid field ("name" or "description").
 */
export function useEntityForm({ product, areaProductId, onSaved, focusField }: { product?: Product; areaProductId?: string; onSaved: (id: string) => void; focusField: (field: string) => void }) {
  const label = entityNoun(Boolean(areaProductId));
  const busyRef = useRef(false), request = useRef<PendingRequest | null>(null);
  const [name, setName] = useState(product?.name || ""), [description, setDescription] = useState(product?.description || "");
  const [base, setBase] = useState(product), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [fields, setFields] = useState<CatalogFieldErrors>({}), [stale, setStale] = useState(false), [latest, setLatest] = useState(false);
  async function exclusively(work: () => Promise<void>) {
    busyRef.current = true; setBusy(true);
    try { await work(); } finally { busyRef.current = false; setBusy(false); }
  }
  async function save() {
    if (busyRef.current || stale) return;
    const parsed = createProductSchema.safeParse({ requestId: "validation", name, description: description || null });
    if (!parsed.success) {
      const invalid = parsed.error.issues.map(issue => String(issue.path[0]));
      setFields(Object.fromEntries(parsed.error.issues.map((issue, index) => [invalid[index], [issue.message]])));
      focusField(invalid[0]);
      return;
    }
    const content = { name: parsed.data.name, description: parsed.data.description, ...(base ? { expectedVersion: base.version } : {}) };
    const body = { ...content, requestId: requestIdFor(request, JSON.stringify(content)) };
    setError(""); setFields({});
    await exclusively(async () => {
      try {
        const saved = areaProductId ? await catalogApi.saveArea(areaProductId, base?.id, body) : await catalogApi.save(base?.id, body);
        onSaved(saved.result.id);
      } catch (e) {
        const known = e instanceof ApiError ? e : null;
        setError(known && known.status < 500 ? known.message : `Could not save this ${label}. Your draft is preserved. Try saving again.`);
        if (!known) return;
        setFields(known.response.fieldErrors || {}); setStale(isVersionConflict(known));
        if (known.response.fieldErrors?.name) focusField("name");
      }
    });
  }
  async function reload() {
    if (!base || busyRef.current) return;
    await exclusively(async () => {
      try {
        const saved = areaProductId ? await catalogApi.getArea(base.id, areaProductId) : await catalogApi.get(base.id);
        setBase(saved); setLatest(true); setStale(saved.effectiveArchived);
        setError(saved.effectiveArchived ? `This ${label} is archived and cannot be edited.` : "");
      } catch (e) { setError(errorMessage(e)); }
    });
  }
  /** Editing the name clears its field error. */
  function changeName(value: string) { setName(value); setFields(f => ({ ...f, name: [] })); }
  return { label, editing: Boolean(product), name, changeName, description, setDescription, base, busy, error, fields, stale, latest, save, reload };
}

export type EntityLifecycleAction = "archive" | "restore";

/**
 * Archive and restore for a product or area. Restoring may take a replacement name when an active sibling uses the
 * current one; `focusName` is called when the server rejects that name. A version conflict blocks resubmission.
 */
export function useEntityLifecycle({ record, area = false, onSaved, focusName }: { record: Product; area?: boolean; onSaved: () => void; focusName: () => void }) {
  const label = entityNoun(area), pending = useRef(false), request = useRef<PendingRequest | null>(null);
  const [action, setAction] = useState<EntityLifecycleAction | null>(null), [name, setName] = useState(record.name);
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [nameError, setNameError] = useState(""), [stale, setStale] = useState(false);
  const caps = record.capabilities;
  const canArchive = Boolean(area ? caps.canArchiveArea : caps.canArchiveProduct);
  const canRestore = Boolean(area ? caps.canRestoreArea : caps.canRestoreProduct);
  function open(next: EntityLifecycleAction) {
    request.current = null;
    setAction(next); setName(record.name); setError(""); setNameError(""); setStale(false);
  }
  const close = () => setAction(null);
  async function save() {
    if (!action || stale || pending.current) return;
    const payload: Record<string, unknown> = { expectedVersion: record.version };
    if (action === "restore") payload.name = name;
    const requestId = requestIdFor(request, JSON.stringify({ action, ...payload }));
    pending.current = true;
    setBusy(true); setNameError(""); setError("");
    const failure = await catalogApi.entityLifecycle(record.id, area, action, { ...payload, requestId }).then(() => null, (e: unknown) => e ?? new Error("Request failed."));
    pending.current = false; setBusy(false);
    if (!failure) { setAction(null); onSaved(); return; }
    setError(errorMessage(failure));
    if (!(failure instanceof ApiError)) return;
    setStale(isVersionConflict(failure));
    const rejected = failure.response.fieldErrors?.name;
    setNameError(rejected?.join(" ") ?? "");
    if (rejected) focusName();
  }
  /** After a conflict: close the task and reload the record so the next attempt starts from its saved version. */
  function refreshSaved() { setAction(null); onSaved(); }
  return { label, canArchive, canRestore, action, open, close, name, setName, busy, error, nameError, stale, save, refreshSaved };
}
