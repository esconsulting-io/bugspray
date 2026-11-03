import { useId, useRef, useState } from "react";
import { AFDropdown, AFField, AFFieldError, AFFieldLabel } from "@useagentflow/ui/react/primitives";
import type { Product } from "@shared/catalog";
import { ApiError, errorMessage } from "./api";
import { catalogApi } from "./catalog-api";
import { CatalogButton as Button, CatalogInput as Input, CatalogDialog as AFModal } from "./catalog-ui";
import { MoreHorizontal } from "lucide-react";

export function ArchiveBanner({ record }: { record: Product }) {
  if (!record.effectiveArchived) return null;
  return <div role="status" className="catalog-archive-banner">
    {record.ownArchivedAt && <p>This record is individually archived.</p>}
    {record.archivedAncestors?.length > 0 && <p>Hidden by archived {record.archivedAncestors.map(a => `${a.kind} “${a.name}”`).join(" and ")}. Restore ancestors first.</p>}
    <p>Direct links and saved versions remain available.</p>
  </div>;
}

export function EntityActions({ record, area = false, onSaved, compact = false }: { record: Product; area?: boolean; compact?: boolean; onSaved: () => void }) {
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
    {canArchive && (compact ? <AFDropdown portalContainer={() => document.querySelector(".catalog-shell")} className="catalog-action-menu" showTriggerChevron={false} aria-label={`Actions for ${record.name}`} triggerLabel={<MoreHorizontal size={18} aria-hidden="true" />} value="" options={[{value: "archive", label: `Archive ${label}`}]} onValueChange={() => open("archive")} /> : <Button variant="secondary" onClick={() => open("archive")}>Archive {label}</Button>)}
    {canRestore && <Button variant="secondary" aria-label={`Restore ${label}`} onClick={() => open("restore")}>{compact ? "Restore" : `Restore ${label}`}</Button>}
    {action === "archive" && <AFModal open title={`Archive ${label}?`} onClose={() => !busy && setAction(null)} closeOnOverlayClick={false} footer={<><Button variant="secondary" disabled={busy} onClick={() => setAction(null)}>Cancel</Button><Button disabled={busy || stale} onClick={() => void save()}>{busy ? "Archiving…" : `Archive ${label}`}</Button></>}><div className="catalog-lifecycle-copy"><p>Archive “{record.name}”? Its {area ? "workflows" : "areas and workflows"} will be hidden from active browsing. Direct links and saved versions remain available.</p><p>Restoring this {label} revives only otherwise active descendants. Independently archived records stay archived.</p>{feedback}</div></AFModal>}
    {action === "restore" && <AFModal open title={`Restore ${label}`} description="Choose a replacement name if an active sibling already uses this name. Independently archived descendants stay archived." closeOnOverlayClick={false} onClose={() => !busy && setAction(null)} footer={<><Button variant="secondary" disabled={busy} onClick={() => setAction(null)}>Cancel</Button><Button disabled={busy || stale} onClick={() => void save()}>{busy ? "Restoring…" : `Restore ${label}`}</Button></>}>
      <div className="space-y-4">{feedback}<AFField invalid={Boolean(nameError)}><AFFieldLabel htmlFor={`${uid}-name`}>Restore name</AFFieldLabel><Input id={`${uid}-name`} maxLength={200} value={name} aria-invalid={Boolean(nameError)} aria-describedby={nameError ? `${uid}-name-error` : undefined} onChange={e => setName(e.target.value)} />{nameError && <AFFieldError id={`${uid}-name-error`}>{nameError}</AFFieldError>}</AFField></div>
    </AFModal>}
  </>;
}
