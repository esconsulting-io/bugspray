import { useId, useRef, useState } from "react";
import { AFConfirmDialog, AFField, AFFieldError, AFFieldLabel, AFModal } from "@useagentflow/ui/react/primitives";
import type { Product } from "@shared/catalog";
import { ApiError, errorMessage } from "./api";
import { catalogApi } from "./catalog-api";
import { Button, Input } from "./components/ui";

export function ArchiveBanner({ record }: { record: Product }) {
  if (!record.effectiveArchived) return null;
  return <div role="status" className="rounded-md border border-amber-300 bg-amber-50 p-4 text-sm">
    {record.ownArchivedAt && <p>This record is individually archived.</p>}
    {record.archivedAncestors?.length > 0 && <p>Hidden by archived {record.archivedAncestors.map(a => `${a.kind} “${a.name}”`).join(" and ")}. Restore ancestors first.</p>}
    <p>Direct links and saved versions remain available.</p>
  </div>;
}

export function EntityActions({ record, area = false, onSaved }: { record: Product; area?: boolean; onSaved: () => void }) {
  const label = area ? "area" : "product", uid = useId(), pending = useRef(false);
  const request = useRef<{ key: string; id: string } | null>(null);
  const [action, setAction] = useState<"archive" | "restore" | null>(null), [name, setName] = useState(record.name);
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [nameError, setNameError] = useState(""), [stale, setStale] = useState(false);
  const canArchive = area ? record.capabilities.canArchiveArea : record.capabilities.canArchiveProduct;
  const canRestore = area ? record.capabilities.canRestoreArea : record.capabilities.canRestoreProduct;
  function open(next: "archive" | "restore") { setAction(next); setName(record.name); setError(""); setNameError(""); setStale(false); request.current = null; }
  async function save() {
    if (pending.current || stale || !action) return;
    const body = { expectedVersion: record.version, ...(action === "restore" ? { name } : {}) }, key = JSON.stringify({ action, ...body });
    if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() };
    pending.current = true; setBusy(true); setError(""); setNameError("");
    try { await catalogApi.entityLifecycle(record.id, area, action, { ...body, requestId: request.current.id }); setAction(null); onSaved(); }
    catch (e) { setError(errorMessage(e)); if (e instanceof ApiError) { setStale(e.response.code === "version_conflict"); setNameError(e.response.fieldErrors?.name?.join(" ") || ""); if (e.response.fieldErrors?.name) document.getElementById(`${uid}-name`)?.focus(); } }
    finally { pending.current = false; setBusy(false); }
  }
  const feedback = <>{error && <p role="alert" className="text-sm text-red-700">{error}</p>}{stale && <><p>Your input is preserved. Close and refresh the record before trying again.</p><Button variant="secondary" onClick={() => { setAction(null); onSaved(); }}>Refresh saved {label}</Button></>}</>;
  return <>
    {canArchive && <Button variant="secondary" onClick={() => open("archive")}>Archive {label}</Button>}
    {canRestore && <Button variant="secondary" onClick={() => open("restore")}>Restore {label}</Button>}
    <AFConfirmDialog open={action === "archive"} title={`Archive ${label}?`} confirmLabel={`Archive ${label}`} pendingLabel="Archiving…" onCancel={() => !busy && setAction(null)} onConfirm={save} description={<div className="space-y-3"><p>Archive “{record.name}”? Its {area ? "workflows" : "areas and workflows"} will be hidden from active browsing. Direct links and saved versions remain available. Restoring this {label} revives only otherwise active descendants; independently archived records stay archived.</p>{feedback}</div>} />
    {action === "restore" && <AFModal open title={`Restore ${label}`} description="Choose a replacement name if an active sibling already uses this name. Independently archived descendants stay archived." closeOnOverlayClick={false} onClose={() => !busy && setAction(null)} footer={<><Button variant="secondary" disabled={busy} onClick={() => setAction(null)}>Cancel</Button><Button disabled={busy || stale} onClick={() => void save()}>{busy ? "Restoring…" : `Restore ${label}`}</Button></>}>
      <div className="space-y-4">{feedback}<AFField invalid={Boolean(nameError)}><AFFieldLabel htmlFor={`${uid}-name`}>Restore name</AFFieldLabel><Input id={`${uid}-name`} maxLength={200} value={name} aria-invalid={Boolean(nameError)} aria-describedby={nameError ? `${uid}-name-error` : undefined} onChange={e => setName(e.target.value)} />{nameError && <AFFieldError id={`${uid}-name-error`}>{nameError}</AFFieldError>}</AFField></div>
    </AFModal>}
  </>;
}
