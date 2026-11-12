import { useId } from "react";
import { AFField, AFFieldError, AFFieldLabel } from "@useagentflow/ui/react/primitives";
import type { Product } from "@shared/catalog";
import { archiveNotices, useEntityLifecycle } from "./catalog-product-state";
import { CatalogActionMenu, CatalogButton as Button, CatalogInput as Input, CatalogDialog as AFModal } from "./catalog-ui";

export function ArchiveBanner({ record }: { record: Product }) {
  const notices = archiveNotices(record);
  if (!notices.length) return null;
  return <div role="status" className="catalog-archive-banner">{notices.map(notice => <p key={notice}>{notice}</p>)}</div>;
}

export function EntityActions({ record, area = false, onSaved, compact = false }: { record: Product; area?: boolean; compact?: boolean; onSaved: () => void }) {
  const uid = useId();
  const { label, canArchive, canRestore, action, open, close, name, setName, busy, error, nameError, stale, save, refreshSaved } = useEntityLifecycle({ record, area, onSaved, focusName: () => document.getElementById(`${uid}-name`)?.focus() });
  const feedback = <>{error && <p role="alert" className="text-sm text-red-700">{error}</p>}{stale && <><p>Your input is preserved. Close and refresh the record before trying again.</p><Button variant="secondary" onClick={refreshSaved}>Refresh saved {label}</Button></>}</>;
  return <>
    {canArchive && (compact ? <CatalogActionMenu portalContainer={() => document.querySelector(".catalog-shell")} aria-label={`Actions for ${record.name}`} value="" options={[{value: "archive", label: `Archive ${label}`}]} onValueChange={() => open("archive")} /> : <Button variant="secondary" onClick={() => open("archive")}>Archive {label}</Button>)}
    {canRestore && <Button variant="secondary" aria-label={`Restore ${label}`} onClick={() => open("restore")}>{compact ? "Restore" : `Restore ${label}`}</Button>}
    {action === "archive" && <AFModal open title={`Archive ${label}?`} onClose={() => !busy && close()} closeOnOverlayClick={false} footer={<><Button variant="secondary" disabled={busy} onClick={close}>Cancel</Button><Button disabled={busy || stale} onClick={() => void save()}>{busy ? "Archiving…" : `Archive ${label}`}</Button></>}><div className="catalog-lifecycle-copy"><p>Archive “{record.name}”? Its {area ? "workflows" : "areas and workflows"} will be hidden from active browsing. Direct links and saved versions remain available.</p><p>Restoring this {label} revives only otherwise active descendants. Independently archived records stay archived.</p>{feedback}</div></AFModal>}
    {action === "restore" && <AFModal open title={`Restore ${label}`} description="Choose a replacement name if an active sibling already uses this name. Independently archived descendants stay archived." closeOnOverlayClick={false} onClose={() => !busy && close()} footer={<><Button variant="secondary" disabled={busy} onClick={close}>Cancel</Button><Button disabled={busy || stale} onClick={() => void save()}>{busy ? "Restoring…" : `Restore ${label}`}</Button></>}>
      <div className="space-y-4">{feedback}<AFField invalid={Boolean(nameError)}><AFFieldLabel htmlFor={`${uid}-name`}>Restore name</AFFieldLabel><Input id={`${uid}-name`} maxLength={200} value={name} aria-invalid={Boolean(nameError)} aria-describedby={nameError ? `${uid}-name-error` : undefined} onChange={e => setName(e.target.value)} />{nameError && <AFFieldError id={`${uid}-name-error`}>{nameError}</AFFieldError>}</AFField></div>
    </AFModal>}
  </>;
}
