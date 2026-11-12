import type { ProductWorkflow, WorkflowDefinition, WorkflowDetail } from "@shared/catalog";
import { CATALOG_VIDEO_MAX_ATTACHMENTS, type WorkflowVideo } from "@shared/catalog-videos";
import { ArrowDown, ArrowLeft, ArrowUp, Clock3, Copy, MoreHorizontal, Pencil, Plus, Upload, X } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { VideoPlayer } from "../components/video-player";
import {
  savedVersionUrl,
  useClipboardStatus,
  useVideoAttachment,
  useVideoChange,
  useWorkflowDetail,
  useWorkflowEditor,
  useWorkflowHistory,
  useWorkflowLifecycle,
  useWorkflowSuiteLinks,
  workflowDate,
  workflowFieldLabels,
  type WorkflowDraftField
} from "../catalog-workflow-state";
import { ErrorAlert, PageHeading, SelectControl, ShellHeader, type BadgeTone } from "./shared";

type TabValue = "definition" | "videos" | "suites";
type ButtonVariant = "primary" | "secondary" | "ghost" | "destructive" | "link";
type MenuSelect = CustomEvent<{ value: string }>;

const productPath = (productId: string) => `/next/products/${encodeURIComponent(productId)}`;
const areaPath = (workflow: ProductWorkflow) => `${productPath(workflow.productId)}/areas/${encodeURIComponent(workflow.areaId)}`;
const muted = "text-[#6b6b6b]";
const dateTime = (value: string) => new Date(value).toLocaleString();
const mebibytes = (bytes: number) => (bytes / 1024 / 1024).toFixed(1);
/** The server's canonical (classic) workflow URLs are copied verbatim but opened within the new view. */
const newViewPath = (url: string) => { const { pathname, search } = new URL(url, window.location.origin); return `/next${pathname}${search}`; };

/* ----------------------------------------------------------------------------------------------
 * Small Acorn compositions used throughout the page
 * -------------------------------------------------------------------------------------------- */

function Action({ children, variant = "secondary", size = "sm", icon, label, type = "button", form, disabled, loading, marker, onClick }: {
  children?: ReactNode; variant?: ButtonVariant; size?: "sm" | "icon-sm"; icon?: ReactNode; label?: string; type?: "button" | "submit";
  form?: string; disabled?: boolean; loading?: boolean; marker?: "data-acorn-menu-trigger" | "data-acorn-dialog-close"; onClick?: () => void;
}) {
  const native = { type, form, disabled: disabled || loading, onClick, "aria-label": label, ...(marker ? { [marker]: "" } : {}) };
  const leading = icon ? <span data-acorn-button-icon="start" aria-hidden="true">{icon}</span> : null;
  return <acorn-button size={size} variant={variant} loading={loading === true}><button {...native}>{leading}{children}</button></acorn-button>;
}

/** Inline status. Acorn InlineAlert carries warnings and failures; neutral information uses a matching quiet surface. */
function Notice({ tone, title, children, actions }: { tone: "info" | "warning" | "critical"; title?: string; children: ReactNode; actions?: ReactNode }) {
  const message = <>{title && <strong>{title} </strong>}{children}</>;
  if (tone === "info") {
    return (
      <div role="status" className="bugspray-workflow-info flex items-center justify-between gap-3 rounded-lg px-3 py-2.5 text-[13px] leading-[18px]">
        <div>{message}</div>{actions && <div className="flex shrink-0 gap-2">{actions}</div>}
      </div>
    );
  }
  return (
    <acorn-inline-alert tone={tone} announcement="polite">
      <div data-acorn-inline-alert-message>{message}</div>
      {actions && <div data-acorn-inline-alert-actions>{actions}</div>}
    </acorn-inline-alert>
  );
}

const Tag = (props: { tone?: BadgeTone; children: ReactNode }) => <acorn-badge tone={props.tone ?? "neutral"}><span data-acorn-badge-label>{props.children}</span></acorn-badge>;

type MenuChoice = { value: string; label: string; destructive?: boolean };

/** Overflow actions: an Acorn menu whose selection is reported to the host. */
function ActionMenu({ label, items, onSelect }: { label: string; items: MenuChoice[]; onSelect: (value: string) => void }) {
  const choices = items.map(({ value, label: text, destructive }) => <acorn-menu-item key={value} value={value} destructive={destructive === true}>{text}</acorn-menu-item>);
  return (
    <acorn-menu label={label} onmenu-select={(event: Event) => onSelect((event as MenuSelect).detail.value)}>
      <Action size="icon-sm" marker="data-acorn-menu-trigger" label={label} icon={<MoreHorizontal className="h-4 w-4" />} />
      <div data-acorn-menu-content>{choices}</div>
    </acorn-menu>
  );
}

/**
 * A modal task. The dialog element is mounted only while open: Acorn moves its content node into a top-layer
 * viewport, so React never inserts siblings next to it. Closing requests are declined while `busy`.
 */
function TaskDialog({ title, description, wide, busy, onClose, footer, children }: {
  title: string; description?: ReactNode; wide?: boolean; busy: boolean; onClose: () => void; footer: ReactNode; children: ReactNode;
}) {
  // A removed dialog reports its own closure while React unmounts it; only a mounted dialog's requests count.
  const mounted = useRef(true);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const requestClose = (event: Event) => { if (mounted.current && !(event as CustomEvent<{ open: boolean }>).detail.open && !busy) onClose(); };
  const heading = (
    <header>
      <div className="bugspray-workflow-dialog-title">
        <h2 data-acorn-dialog-title>{title}</h2>
        <Action variant="ghost" size="icon-sm" marker="data-acorn-dialog-close" label={`Close ${title.toLowerCase()}`} disabled={busy} icon={<X className="h-4 w-4" />} />
      </div>
      {description && <div data-acorn-dialog-description className={`text-[13px] leading-[18px] ${muted}`}>{description}</div>}
    </header>
  );
  return (
    <acorn-dialog class={`bugspray-workflow-dialog${wide ? " bugspray-workflow-dialog-wide" : ""}`} controlled={true} open={true} ondialog-open-change={requestClose}>
      <section data-acorn-dialog-content>{heading}<div data-acorn-dialog-body className="flex flex-col gap-4">{children}</div><footer className="bugspray-workflow-dialog-footer">{footer}</footer></section>
    </acorn-dialog>
  );
}

/** Footer of every task: an optional note, Cancel, then the task's own actions. */
function DialogFooter({ note, busy, onCancel, children }: { note?: ReactNode; busy: boolean; onCancel: () => void; children: ReactNode }) {
  return <><p className={`mr-auto text-[13px] leading-[18px] ${muted}`}>{note}</p><Action disabled={busy} onClick={onCancel}>Cancel</Action>{children}</>;
}

/** A task dialog whose body is one Acorn form submitted by the footer's primary action. */
function FormDialog({ submitLabel, submitIcon, submitVariant = "primary", submitDisabled, note, formLabel, onSubmit, onCancel, children, ...dialog }: {
  title: string; description?: ReactNode; wide?: boolean; busy: boolean; onClose: () => void; onCancel?: () => void;
  submitLabel: string; submitIcon?: ReactNode; submitVariant?: ButtonVariant; submitDisabled?: boolean; note?: ReactNode; formLabel?: string; onSubmit: () => void; children: ReactNode;
}) {
  const formId = useId();
  const footer = (
    <DialogFooter note={note} busy={dialog.busy} onCancel={onCancel ?? dialog.onClose}>
      <Action variant={submitVariant} type="submit" form={formId} loading={dialog.busy} disabled={submitDisabled} icon={submitIcon}>{submitLabel}</Action>
    </DialogFooter>
  );
  return (
    <TaskDialog {...dialog} footer={footer}>
      <acorn-form layout="vertical" controlSize="sm">
        <form id={formId} noValidate aria-label={formLabel} className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); onSubmit(); }}>{children}</form>
      </acorn-form>
    </TaskDialog>
  );
}

/** Acorn Input or TextArea composed with FormField for label, help and error text. */
function TextField({ id, label, value, onChange, error, help, multiline, rows = 4, maxLength, disabled, required }: {
  id: string; label: string; value: string; onChange: (value: string) => void; error?: string; help?: string;
  multiline?: boolean; rows?: number; maxLength: number; disabled?: boolean; required?: boolean;
}) {
  const field = (
    <acorn-form-field label={label} helpText={help ?? ""} errorMessage={error ?? ""}>
      {multiline
        ? <textarea id={id} rows={rows} value={value} maxLength={maxLength} required={required} disabled={disabled} aria-invalid={Boolean(error)} onChange={(event) => onChange(event.target.value)} />
        : <input id={id} type="text" value={value} maxLength={maxLength} required={required} disabled={disabled} aria-invalid={Boolean(error)} onChange={(event) => onChange(event.target.value)} />}
    </acorn-form-field>
  );
  return multiline ? <acorn-textarea class="block">{field}</acorn-textarea> : <acorn-input class="block">{field}</acorn-input>;
}

/** Acorn FileUpload holding at most one reference video; transfer progress is shown on its row. */
function VideoFileField({ id, file, onFile, busy, progress, onCancel, help }: {
  id: string; file: File | null; onFile: (file: File | null) => void; busy: boolean; progress?: number; onCancel?: () => void; help: string;
}) {
  const uploading = busy && progress !== undefined;
  const items = file ? [{
    id: "video",
    file,
    status: uploading ? "uploading" as const : "selected" as const,
    ...(uploading ? { progress: Math.min(100, Math.round(progress)) } : {}),
    actions: uploading ? ["cancel" as const] : busy ? [] : ["remove" as const]
  }] : [];
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium leading-5">Video file</label>
      <acorn-file-upload
        items={items}
        presentation="list"
        onfile-upload-select-request={(event: Event) => onFile((event as CustomEvent<{ files: readonly File[] }>).detail.files[0] ?? null)}
        onfile-upload-action-request={(event: Event) => {
          if ((event as CustomEvent<{ action: string }>).detail.action === "cancel") onCancel?.();
          else onFile(null);
        }}
      >
        <input id={id} type="file" data-acorn-file-upload-input accept="video/mp4,video/webm,.mp4,.webm" disabled={busy} aria-describedby={`${id}-help`} />
        <p id={`${id}-help`} className={`text-xs leading-4 ${muted}`}>{help}</p>
      </acorn-file-upload>
    </div>
  );
}

/** Read-only summary of the latest saved expectations, shown after refreshing a conflicting draft. */
function SavedComparison({ label, workflow, footnote }: { label: string; workflow: WorkflowDetail; footnote: string }) {
  const d = workflow.definition;
  return (
    <section aria-label={label} className="flex flex-col gap-3 rounded-lg border border-[#e5e5e5] bg-[#fafafa] p-4">
      <p className="text-[13px] font-medium leading-4">Current saved version {d.sequence}</p>
      <acorn-information-list layout="list" separators="none" density="compact" class="bugspray-workflow-facts bugspray-workflow-facts-compact">
        <dl>
          {(["name", "behavior", "expectedResult", "prerequisites"] as const).map((key) => <div key={key}><dt>{workflowFieldLabels[key]}</dt><dd>{d[key] ?? "None"}</dd></div>)}
          <div><dt>Ordered steps</dt><dd>{d.steps.length ? <ol className="list-decimal pl-5">{d.steps.map((step, index) => <li key={index}>{step}</li>)}</ol> : "None"}</dd></div>
          <div><dt>Reference videos</dt><dd>{d.videos.map((video) => video.title).join(", ") || "None"}</dd></div>
        </dl>
      </acorn-information-list>
      <p className={`text-[13px] leading-[18px] ${muted}`}>{footnote}</p>
    </section>
  );
}

function StaleNotice({ message, busy, refreshLabel, onRefresh }: { message: string; busy: boolean; refreshLabel: string; onRefresh: () => void }) {
  return <Notice tone="warning" title="This workflow changed." actions={<Action disabled={busy} onClick={onRefresh}>{refreshLabel}</Action>}>{message}</Notice>;
}

/* ----------------------------------------------------------------------------------------------
 * Page
 * -------------------------------------------------------------------------------------------- */

export function WorkflowPage({ canAuthor }: { canAuthor: boolean }) {
  const { productId = "", workflowId = "" } = useParams();
  const [params] = useSearchParams();
  const { workflow, error, revision, refresh } = useWorkflowDetail(productId, workflowId, params.get("definitionId"));
  // Kept above the per-revision view so saving (which remounts it) stays on the same tab.
  const [tab, setTab] = useState<TabValue>("definition");
  const crumbs = [
    { label: "Catalog", to: "/next/products" },
    ...(workflow ? [{ label: workflow.productName, to: productPath(workflow.productId) }, { label: workflow.areaName, to: areaPath(workflow) }] : []),
    { label: workflow?.name ?? "Workflow" }
  ];
  return (
    <div className="bugspray-workflow flex flex-col gap-6 px-8 pb-10 pt-8">
      <style>{workflowStyles}</style>
      <ShellHeader crumbs={crumbs} />
      {error ? (
        <Notice tone="critical" title="Workflow unavailable." actions={<Action onClick={refresh}>Retry</Action>}>{error}</Notice>
      ) : !workflow ? (
        <div className="flex flex-col gap-3" role="status" aria-label="Loading workflow">
          <acorn-skeleton style={{ inlineSize: "45%", blockSize: "32px" }}></acorn-skeleton>
          <acorn-skeleton style={{ inlineSize: "30%", blockSize: "16px" }}></acorn-skeleton>
          <acorn-skeleton style={{ inlineSize: "100%", blockSize: "280px" }}></acorn-skeleton>
        </div>
      ) : (
        <WorkflowView key={`${workflow.id}:${revision}`} workflow={workflow} canAuthor={canAuthor} tab={tab} onTab={setTab} onSaved={refresh} />
      )}
    </div>
  );
}

function WorkflowView({ workflow, canAuthor, tab, onTab, onSaved }: { workflow: WorkflowDetail; canAuthor: boolean; tab: TabValue; onTab: (tab: TabValue) => void; onSaved: () => void }) {
  const history = useWorkflowHistory(workflow);
  const { selectedId, displayed } = history;
  const [editing, setEditing] = useState(false);
  const clipboard = useClipboardStatus();
  const historical = selectedId !== null;
  const canEdit = canAuthor && Boolean(workflow.capabilities.canUpdateWorkflow);
  const actions = (
    <>
      <Action icon={<Copy className="h-3.5 w-3.5" />} onClick={() => void clipboard.copy(window.location.href, "Link copied.", "Could not use the clipboard. Copy this page’s address instead.")}>
        {historical ? "Copy version link" : "Copy link"}
      </Action>
      {historical ? (
        <Action variant="primary" icon={<ArrowLeft className="h-3.5 w-3.5" />} label="Return to current workflow" onClick={() => history.choose(null)}>Return to current</Action>
      ) : (
        <>
          {canEdit && <Action variant="primary" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => setEditing(true)}>Edit workflow</Action>}
          {canAuthor && <LifecycleActions workflow={workflow} onSaved={onSaved} />}
        </>
      )}
    </>
  );
  const meta = displayed && (
    <span className="flex flex-wrap items-center gap-2">
      <Tag>Saved version {displayed.sequence}</Tag>
      {!historical && workflow.effectiveArchived && <Tag tone="warning">{workflow.ownArchivedAt ? "Archived" : "Hidden by archived ancestor"}</Tag>}
      <span>Saved by {displayed.author} · {workflowDate(displayed.createdAt)}</span>
    </span>
  );

  return (
    <>
      <PageHeading title={displayed?.name ?? (historical ? "Saved workflow" : workflow.name)} description={meta} actions={actions} />
      <p role="status" className="sr-only">{clipboard.status}</p>
      <ArchiveNotices workflow={workflow} />
      {historical && (
        <Notice tone="info"><span className="inline-flex items-center gap-2"><Clock3 aria-hidden="true" className="h-4 w-4" />You’re viewing an earlier saved version. These expectations are read-only.</span></Notice>
      )}
      <div className="flex items-start gap-8">
        <div className="min-w-0 flex-1">
          {history.error ? (
            <Notice tone="critical" actions={<Action onClick={history.refresh}>Retry saved version</Action>}>{history.error}</Notice>
          ) : !displayed ? (
            <acorn-skeleton style={{ inlineSize: "100%", blockSize: "280px" }}></acorn-skeleton>
          ) : (
            <acorn-tabs label="Workflow views" controlled value={tab} class="bugspray-workflow-tabs" ontabs-change-request={(event: Event) => onTab((event as CustomEvent<{ value: TabValue }>).detail.value)}>
              <div data-acorn-tabs-list>
                <button type="button" data-acorn-tabs-tab="definition">Definition</button>
                <button type="button" data-acorn-tabs-tab="videos">Reference videos <span className={`bugspray-next-mono text-xs ${muted}`}>{displayed.videos.length}</span></button>
                <button type="button" data-acorn-tabs-tab="suites">Test suites</button>
              </div>
              <div data-acorn-tabs-panels>
                <section data-acorn-tabs-panel="definition"><DefinitionTab definition={displayed} /></section>
                <section data-acorn-tabs-panel="videos"><VideosTab workflow={workflow} definition={displayed} canAuthor={canAuthor} onSaved={onSaved} /></section>
                <section data-acorn-tabs-panel="suites"><SuitesTab workflow={workflow} /></section>
              </div>
            </acorn-tabs>
          )}
        </div>
        <aside aria-label="Saved versions" className="flex w-[300px] shrink-0 flex-col gap-6">
          <SavedVersions workflow={workflow} history={history} />
          {displayed && <References workflow={workflow} definition={displayed} />}
        </aside>
      </div>
      {editing && <EditWorkflowDialog workflow={workflow} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); onSaved(); }} />}
    </>
  );
}

function ArchiveNotices({ workflow }: { workflow: WorkflowDetail }) {
  const ancestors = workflow.archivedAncestors ?? [];
  const product = ancestors.find((ancestor) => ancestor.kind === "product");
  return (
    <>
      {workflow.effectiveArchived && (
        <Notice tone="warning">
          {workflow.ownArchivedAt
            ? "This workflow is archived and hidden from active browsing. Its direct link and earlier saved versions remain available."
            : "This workflow’s product or area is archived."}
        </Notice>
      )}
      {ancestors.length > 0 && (
        <Notice
          tone="warning"
          actions={<acorn-button variant="secondary" size="sm"><Link to={product ? productPath(workflow.productId) : areaPath(workflow)}>{product ? "Open parent product" : "Open parent area"}</Link></acorn-button>}
        >
          Hidden by archived {ancestors.map((ancestor) => `${ancestor.kind} “${ancestor.name}”`).join(" and ")}. Restore ancestors first.
        </Notice>
      )}
    </>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Definition, saved versions and references
 * -------------------------------------------------------------------------------------------- */

function ExpectationSection({ label, text, prominent, accent }: { label: string; text: string; prominent?: boolean; accent?: boolean }) {
  return (
    <section aria-label={label} className={`flex flex-col gap-1.5 ${accent ? "border-l-2 border-[#2563eb] pl-4" : ""}`}>
      <h2 className={`text-[13px] font-medium leading-4 ${accent ? "text-[#1d4ed8]" : "text-[#171717]"}`}>{label}</h2>
      <p className={`whitespace-pre-wrap break-words ${prominent ? "text-base leading-6 text-[#171717]" : "text-sm leading-[21px] text-[#404040]"}`}>{text}</p>
    </section>
  );
}

function DefinitionTab({ definition }: { definition: WorkflowDefinition }) {
  return (
    <div className="flex flex-col gap-6 py-6">
      <ExpectationSection label="Behavior" text={definition.behavior} prominent />
      <ExpectationSection label="Expected result" text={definition.expectedResult} accent />
      {definition.prerequisites !== null && <ExpectationSection label="Prerequisites" text={definition.prerequisites} />}
      {definition.steps.length > 0 && (
        <section aria-label="Ordered steps" className="flex flex-col gap-2 border-t border-[#e5e5e5] pt-5">
          <div className="flex items-center justify-between">
            <h2 className="text-[13px] font-medium leading-4">Steps</h2>
            <span className={`text-xs ${muted}`}>{definition.steps.length} {definition.steps.length === 1 ? "step" : "steps"}</span>
          </div>
          <ol className="flex flex-col gap-2">
            {definition.steps.map((step, index) => (
              <li key={index} className="flex gap-3">
                <span aria-hidden="true" className={`bugspray-next-mono flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[#f4f4f5] text-[11px] ${muted}`}>{index + 1}</span>
                <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-sm leading-5">{step}</p>
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}

function SavedVersions({ workflow, history }: { workflow: WorkflowDetail; history: ReturnType<typeof useWorkflowHistory> }) {
  const current = history.selectedId ?? workflow.definitionId;
  const row = (definition: WorkflowDefinition, suffix: string) => {
    const selected = current === definition.id;
    return (
      <li key={definition.id}>
        <button
          type="button"
          aria-label={`Saved version ${definition.sequence}${suffix}`}
          aria-current={selected ? "true" : undefined}
          onClick={() => history.choose(definition.id === workflow.definitionId ? null : definition.id)}
          className={`flex w-full flex-col gap-0.5 rounded-md px-3 py-2 text-left transition-colors ${selected ? "bg-[var(--acorn-app-pressed-background,#ebebeb)]" : "hover:bg-[var(--acorn-app-subtle-background,#f5f5f5)]"}`}
        >
          <span className={`text-sm leading-5 ${selected ? "font-medium" : ""}`}>Version {definition.sequence}{suffix}</span>
          <span className={`text-xs leading-4 ${muted}`}>{workflowDate(definition.createdAt)} · {definition.author}</span>
        </button>
      </li>
    );
  };
  return (
    <section aria-labelledby="saved-versions-heading" className="flex flex-col gap-2">
      <h2 id="saved-versions-heading" className="flex items-center gap-2 text-sm font-medium leading-5"><Clock3 aria-hidden="true" className="h-4 w-4" />Saved versions</h2>
      <p className={`text-[13px] leading-[18px] ${muted}`}>Each save keeps a record of the expectations at that time.</p>
      {!history.history && !history.historyError && <acorn-skeleton style={{ inlineSize: "100%", blockSize: "120px" }}></acorn-skeleton>}
      {history.historyError && <Notice tone="critical" actions={<Action onClick={history.refresh}>Retry saved versions</Action>}>{history.historyError}</Notice>}
      <acorn-list>
        <ul aria-label="Saved versions" className="flex flex-col gap-0.5">
          {history.items.map((definition) => row(definition, definition.id === workflow.definitionId ? " · Current" : ""))}
          {history.offPage && row(history.offPage, " · Selected")}
        </ul>
      </acorn-list>
      <div className="flex flex-wrap gap-2">
        {history.cursor && <Action variant="ghost" onClick={() => history.setCursor(null)}>Newest saved versions</Action>}
        {history.history?.nextCursor && <Action variant="ghost" onClick={() => history.setCursor(history.history!.nextCursor)}>Older saved versions</Action>}
      </div>
    </section>
  );
}

function References({ workflow, definition }: { workflow: WorkflowDetail; definition: WorkflowDefinition }) {
  const { status, copy } = useClipboardStatus();
  const savedUrl = savedVersionUrl(workflow, definition);
  const copies: Array<[string, string, string]> = [
    [workflow.id, "Workflow ID", "Copy workflow ID"],
    [definition.id, "Saved version ID", "Copy saved version ID"],
    [workflow.url, "Workflow link", "Copy workflow link"],
    [savedUrl, "Saved version link", "Copy saved version link"]
  ];
  return (
    <section className="flex flex-col gap-2 border-t border-[#e5e5e5] pt-4">
      <acorn-disclosure label="References" size="sm">
        <div className="flex flex-col gap-3 pt-2 text-[13px] leading-[18px]">
          <p>Saved version {definition.sequence}</p>
          <div className="flex flex-wrap gap-2">
            {copies.map(([value, label, accessible]) => (
              <Action key={label} label={accessible} icon={<Copy className="h-3.5 w-3.5" />} onClick={() => void copy(value, `${label} copied.`, "Could not use the clipboard. Select the ID or link below and copy it.")}>{label.replace("Saved version", "Version")}</Action>
            ))}
          </div>
          <acorn-information-list layout="list" separators="none" density="compact" class="bugspray-workflow-facts bugspray-workflow-facts-compact">
            <dl>
              <div><dt>Workflow ID</dt><dd><code className="bugspray-next-mono break-all">{workflow.id}</code></dd></div>
              <div><dt>Saved version ID (definition ID)</dt><dd><code className="bugspray-next-mono break-all">{definition.id}</code></dd></div>
              <div><dt>Links</dt><dd className="flex flex-col gap-1">{[workflow.url, savedUrl].map((url) => <Link key={url} className="break-all underline underline-offset-2" to={newViewPath(url)}>{url}</Link>)}</dd></div>
            </dl>
          </acorn-information-list>
          <p className={muted}>The workflow ID stays with this workflow. The saved version ID identifies these exact expectations.</p>
          <p className={muted}>These are saved expectations. No QA results have been recorded by this capability.</p>
        </div>
      </acorn-disclosure>
      <p className={`text-[13px] leading-[18px] ${muted}`}>Copy the workflow ID or exact saved-version reference.</p>
      <p role="status" aria-live="polite" className="text-[13px]">{status}</p>
    </section>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Edit workflow
 * -------------------------------------------------------------------------------------------- */

function EditWorkflowDialog({ workflow, onClose, onSaved }: { workflow: WorkflowDetail; onClose: () => void; onSaved: () => void }) {
  const uid = useId();
  const editor = useWorkflowEditor({ uid, workflow, onSaved });
  const { draft, fields, busy } = editor;
  const field = (key: WorkflowDraftField, multiline: boolean, rows?: number) => (
    <TextField
      id={`${uid}-${key}`}
      label={workflowFieldLabels[key]}
      value={draft[key]}
      onChange={(value) => editor.editField(key, value)}
      error={fields[key]?.join(" ")}
      multiline={multiline}
      rows={rows}
      required={key !== "prerequisites"}
      maxLength={key === "name" ? 200 : key === "prerequisites" ? 8000 : 16000}
    />
  );
  return (
    <FormDialog
      wide
      title="Edit workflow"
      description={`${workflow.productName} / ${workflow.areaName} · Editing saved version ${workflow.definition.sequence}`}
      busy={busy}
      onClose={onClose}
      note="Earlier saved versions stay unchanged."
      submitLabel="Save changes"
      submitDisabled={editor.stale}
      onSubmit={() => void editor.save()}
    >
          {editor.error && <ErrorAlert message={editor.error} />}
          {editor.stale && <StaleNotice message="Your draft is preserved. Refresh the saved workflow to compare before saving again." busy={busy} refreshLabel="Refresh saved workflow" onRefresh={() => void editor.reconcile()} />}
          {editor.latest && <SavedComparison label="Current saved workflow" workflow={editor.latest} footnote="Your draft below is unchanged. Reconcile it with these expectations before saving." />}
          {fields.content && <ErrorAlert message={fields.content.join(" ")} />}
          {field("name", false)}
          <div className="grid grid-cols-2 gap-4">{field("behavior", true)}{field("expectedResult", true)}</div>
          {field("prerequisites", true, 2)}
          <StepsEditor uid={uid} editor={editor} />
    </FormDialog>
  );
}

function StepsEditor({ uid, editor }: { uid: string; editor: ReturnType<typeof useWorkflowEditor> }) {
  const { steps, fields } = editor;
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="flex w-full items-center justify-between pb-2 text-sm font-medium leading-5">
        <span>Steps <span className={`font-normal ${muted}`}>Optional</span></span>
        <span className={`text-xs font-normal ${muted}`}>In the order someone would follow them</span>
      </legend>
      {steps.map((step, index) => (
        <div key={index} className="flex items-center gap-2">
          <span aria-hidden="true" className={`bugspray-next-mono w-5 shrink-0 text-center text-[13px] ${muted}`}>{index + 1}</span>
          <acorn-input class="block min-w-0 flex-1">
            <input id={`${uid}-step-${index}`} type="text" aria-label={`Step ${index + 1}`} maxLength={2000} value={step} aria-invalid={Boolean(fields.steps?.length)} onChange={(event) => editor.editStep(index, event.target.value)} />
          </acorn-input>
          <Action variant="ghost" label={`Move step ${index + 1} up`} disabled={index === 0} icon={<ArrowUp className="h-3.5 w-3.5" />} onClick={() => editor.moveStep(index, -1)} />
          <Action variant="ghost" label={`Move step ${index + 1} down`} disabled={index === steps.length - 1} icon={<ArrowDown className="h-3.5 w-3.5" />} onClick={() => editor.moveStep(index, 1)} />
          <Action variant="ghost" label={`Remove step ${index + 1}`} icon={<X className="h-3.5 w-3.5" />} onClick={() => editor.removeStep(index)} />
        </div>
      ))}
      {fields.steps && <p role="alert" className="text-[13px] text-[var(--acorn-form-field-error-color,#b91c1c)]">{fields.steps.join(" ")}</p>}
      <div><Action variant="ghost" disabled={steps.length >= 100} icon={<Plus className="h-3.5 w-3.5" />} onClick={editor.addStep}>Add step</Action></div>
    </fieldset>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Move, archive and restore
 * -------------------------------------------------------------------------------------------- */

function LifecycleActions({ workflow, onSaved }: { workflow: WorkflowDetail; onSaved: () => void }) {
  const uid = useId();
  const lifecycle = useWorkflowLifecycle(workflow, onSaved, uid);
  const { action, busy, stale } = lifecycle;
  if (!lifecycle.options.length) return null;
  const close = () => lifecycle.setAction(null);
  const feedback = (
    <>
      {lifecycle.error && <ErrorAlert message={lifecycle.error} />}
      {stale && <StaleNotice message="Your input is preserved. Refresh the saved workflow before trying again." busy={busy} refreshLabel="Refresh saved workflow" onRefresh={() => void lifecycle.reconcile()} />}
    </>
  );
  const submit = (label: string, extraDisabled = false) => (
    <DialogFooter busy={busy} onCancel={close} note={action === "move" ? "The workflow link and ID stay the same." : undefined}>
      <Action variant="primary" loading={busy} disabled={stale || extraDisabled} onClick={() => void lifecycle.save()}>{label}</Action>
    </DialogFooter>
  );
  return (
    <>
      <ActionMenu label="Workflow actions" items={lifecycle.options.map((option) => ({ ...option, destructive: option.value === "archive" }))} onSelect={lifecycle.open} />
      {action === "archive" && (
        <TaskDialog title="Archive workflow?" busy={busy} onClose={close} footer={submit("Archive workflow")}>
          <p className="text-sm leading-5">Archive “{workflow.name}” in {workflow.areaName}? It will be hidden from active browsing. Its direct link and earlier saved versions remain available.</p>
          <p className={`text-[13px] leading-[18px] ${muted}`}>You can restore it when its product and area are active and its name is free.</p>
          {feedback}
        </TaskDialog>
      )}
      {action === "move" && (
        <TaskDialog title="Move workflow" description={`Move “${workflow.name}” to an active area in ${workflow.productName}.`} busy={busy} onClose={close} footer={submit("Move workflow", lifecycle.loading || !lifecycle.destination)}>
          {feedback}
          <acorn-information-list layout="list" separators="none" class="bugspray-workflow-facts">
            <dl><div><dt>Current location</dt><dd>{workflow.productName} / {workflow.areaName}</dd></div></dl>
          </acorn-information-list>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${uid}-area`} className="text-sm font-medium leading-5">Destination area</label>
            <acorn-select class="block w-full" controlled value={lifecycle.areas.length ? lifecycle.areaId : null} onselect-change-request={(event: Event) => {
              const next = (event as CustomEvent<{ value: string | null }>).detail.value;
              if (next) lifecycle.setAreaId(next);
            }}>
              <SelectControl id={`${uid}-area`} disabled={busy || lifecycle.loading} options={lifecycle.areas.map((area) => ({ value: area.id, label: area.name }))} />
            </acorn-select>
            <p className={`text-[13px] leading-[18px] ${muted}`}>{lifecycle.loading ? "Loading active areas…" : `Destination: ${workflow.productName} / ${lifecycle.destination?.name ?? "Choose an active area"}`}</p>
          </div>
          <p className={`text-[13px] leading-[18px] ${muted}`}>Earlier saved versions stay unchanged.</p>
        </TaskDialog>
      )}
      {action === "restore" && (
        <TaskDialog title="Restore workflow" description="Restore this workflow to active browsing. Choose a replacement name if another active workflow uses its name." busy={busy} onClose={close} footer={submit("Restore workflow")}>
          {feedback}
          <TextField id={`${uid}-name`} label="Restore name" value={lifecycle.name} onChange={lifecycle.setName} error={lifecycle.nameError} maxLength={200} />
          <p className={`text-[13px] leading-[18px] ${muted}`}>Workflows are editable and can be reorganized. Earlier saved versions remain unchanged.</p>
        </TaskDialog>
      )}
    </>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Reference videos
 * -------------------------------------------------------------------------------------------- */

function VideosTab({ workflow, definition, canAuthor, onSaved }: { workflow: WorkflowDetail; definition: WorkflowDefinition; canAuthor: boolean; onSaved: () => void }) {
  const attachment = useVideoAttachment(workflow, definition, onSaved);
  const [attaching, setAttaching] = useState(false);
  const canAttach = canAuthor && attachment.canAttach;
  return (
    <div className="flex flex-col gap-6 py-6">
      <div className="flex items-start justify-between gap-6">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-base font-medium leading-6">Reference videos <span className={`font-normal ${muted}`}>Optional</span></h2>
          <p className={`text-[13px] leading-[18px] ${muted}`}>Walkthroughs help explain intended behavior. A workflow is complete without a video.</p>
        </div>
        {canAttach && <Action icon={<Upload className="h-3.5 w-3.5" />} disabled={attachment.closed} onClick={() => setAttaching(true)}>{attachment.resume ? "Resume attachment" : "Attach video"}</Action>}
      </div>
      {canAttach && attachment.resume && !attaching && (
        <Notice tone="info" title="Resumable transfer." actions={<><Action onClick={() => setAttaching(true)}>Resume</Action><Action variant="ghost" onClick={attachment.startNewTransfer}>Start a new transfer</Action></>}>
          {attachment.resume.filename}. Choose the same file to continue after an interruption or reload.
        </Notice>
      )}
      {canAttach && definition.videos.length >= CATALOG_VIDEO_MAX_ATTACHMENTS && <p className={`text-[13px] ${muted}`}>This saved version has the maximum of {CATALOG_VIDEO_MAX_ATTACHMENTS} reference videos.</p>}
      {!definition.videos.length && (
        <acorn-empty-state variant="panel">
          <h3 slot="heading" className="text-sm font-medium">No reference videos for this saved version</h3>
          <p slot="description" className={`text-sm ${muted}`}>Attach an MP4 or WebM walkthrough of the expected behavior.</p>
        </acorn-empty-state>
      )}
      {definition.videos.map((video) => (
        <ReferenceVideo key={`${video.artifactId}:${definition.id}`} workflow={workflow} definition={definition} video={video} canChange={canAttach} onSaved={onSaved} />
      ))}
      {attaching && <AttachVideoDialog attachment={attachment} onClose={() => setAttaching(false)} />}
    </div>
  );
}

function ReferenceVideo({ workflow, definition, video, canChange, onSaved }: { workflow: WorkflowDetail; definition: WorkflowDefinition; video: WorkflowVideo; canChange: boolean; onSaved: () => void }) {
  const change = useVideoChange(workflow, video, onSaved);
  return (
    <section aria-label={`Reference video: ${video.title}`} className="flex flex-col gap-3">
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h3 className="text-base font-medium leading-6">{video.title}</h3>
          {video.note && <p className={`whitespace-pre-wrap break-words text-[13px] leading-[18px] ${muted}`}>{video.note}</p>}
        </div>
        {canChange && (
          <ActionMenu
            label={`Actions for reference video ${video.title}`}
            items={[{ value: "metadata", label: "Edit video details" }, { value: "replace", label: "Replace video" }, { value: "detach", label: "Remove from current version", destructive: true }]}
            onSelect={(value) => change.open(value as "metadata" | "replace" | "detach")}
          />
        )}
      </div>
      <div className="bugspray-workflow-video overflow-hidden rounded-lg border border-[#e5e5e5]">
        <VideoPlayer artifact={{ id: video.artifactId, url: video.url }} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <acorn-badge tone="info"><Link data-acorn-badge-label to={`?definitionId=${encodeURIComponent(video.illustratedDefinitionId)}`}>Illustrates saved version {video.illustratedSequence}</Link></acorn-badge>
        {video.illustratedDefinitionId !== definition.id && <Tag>Earlier expectations</Tag>}
      </div>
      <div className={`flex flex-col gap-0.5 text-[13px] leading-[18px] ${muted}`}>
        {video.capturedAt && <p>Captured {dateTime(video.capturedAt)}</p>}
        {video.captureContext && <p className="whitespace-pre-wrap break-words">Capture context: {video.captureContext}</p>}
        <p>Attachment metadata by {video.author} · {dateTime(video.createdAt)} · {video.filename} · {mebibytes(video.sizeBytes)} MiB</p>
      </div>
      {change.error && !change.action && <ErrorAlert message={change.error} />}
      {change.action && <VideoChangeDialog change={change} video={video} />}
    </section>
  );
}

function AttachVideoDialog({ attachment, onClose }: { attachment: ReturnType<typeof useVideoAttachment>; onClose: () => void }) {
  const uid = useId();
  const { busy, resume, file } = attachment;
  return (
    <FormDialog
      title="Attach reference video"
      description="Add a walkthrough to the current expectations. Workflow text saves separately."
      busy={busy}
      onClose={onClose}
      note={busy && attachment.chunked && file ? `Uploaded ${mebibytes(attachment.progress)} of ${mebibytes(file.size)} MiB` : undefined}
      submitLabel="Attach video"
      submitIcon={<Upload className="h-3.5 w-3.5" />}
      submitDisabled={attachment.blocked}
      onSubmit={() => void attachment.attach().then((attached) => { if (attached) onClose(); })}
    >
          {attachment.error && <ErrorAlert message={attachment.error} />}
          {resume && (
            <Notice tone="info" title="Resumable transfer." actions={<Action variant="ghost" disabled={busy} onClick={attachment.startNewTransfer}>Start a new transfer</Action>}>
              {resume.filename}. Choose the same file to continue after an interruption or reload.
            </Notice>
          )}
          {attachment.stale && <StaleNotice message="Your attachment draft is preserved. Refresh the saved expectations before retrying." busy={busy} refreshLabel="Refresh saved expectations for attachment" onRefresh={attachment.refreshSaved} />}
          {attachment.latest && <SavedComparison label="Current expectations for attachment" workflow={attachment.latest} footnote="Review the current saved version before retrying. Your attachment draft is unchanged." />}
          <VideoFileField
            id={`${uid}-file`}
            file={file}
            onFile={attachment.setFile}
            busy={busy}
            progress={attachment.chunked && file ? (attachment.progress / file.size) * 100 : undefined}
            onCancel={attachment.cancelTransfer}
            help={`MP4 or WebM, up to 500 MiB. Files over 25 MiB use resumable parts. At most ${CATALOG_VIDEO_MAX_ATTACHMENTS} videos per saved version.`}
          />
          <TextField id={`${uid}-title`} label="Video title" value={attachment.title} onChange={attachment.setTitle} maxLength={200} disabled={busy} required />
          <TextField id={`${uid}-note`} label="Note (optional)" value={attachment.note} onChange={attachment.setNote} maxLength={4000} disabled={busy} multiline rows={2} />
          <div className="grid grid-cols-2 gap-4">
            <div className="flex flex-col gap-1.5">
              <label htmlFor={`${uid}-captured`} className="text-sm font-medium leading-5">Captured at (optional)</label>
              <input id={`${uid}-captured`} type="datetime-local" className="bugspray-workflow-native-input" value={attachment.capturedAt} disabled={busy} onChange={(event) => attachment.setCapturedAt(event.target.value)} />
            </div>
            <TextField id={`${uid}-context`} label="Capture context (optional)" value={attachment.captureContext} onChange={attachment.setCaptureContext} maxLength={4000} disabled={busy} multiline rows={2} />
          </div>
          <p className={`text-[13px] leading-[18px] ${muted}`}>Attaching creates a saved version without changing the workflow text. Earlier saved versions remain available.</p>
    </FormDialog>
  );
}

function VideoChangeDialog({ change, video }: { change: ReturnType<typeof useVideoChange>; video: WorkflowVideo }) {
  const uid = useId();
  const { action, busy, confirm } = change;
  const close = () => change.setAction(null);
  const blocked = change.stale || !change.targetExists || change.current.effectiveArchived;
  const recovery = (
    <>
      {change.error && <ErrorAlert message={change.error} />}
      {change.stale && <StaleNotice message="Your draft is preserved. Refresh the saved attachments before trying again." busy={busy} refreshLabel="Refresh saved attachments" onRefresh={() => void change.reconcile()} />}
      {change.latest && <SavedComparison label="Current expectations for video change" workflow={change.latest} footnote={change.targetExists ? "Your draft is unchanged." : "This video is no longer attached. Cancel and choose a current attachment."} />}
    </>
  );
  // One dialog instance for the whole change (form, then confirmation), so the task never closes between steps.
  const metadata = action === "metadata", detaching = action === "detach", confirming = detaching || (action === "replace" && confirm);
  const title = detaching ? "Remove video?" : confirming ? "Replace video?" : metadata ? "Edit video details" : "Replace video";
  const submitLabel = detaching ? "Remove from current version" : confirming ? "Save replacement" : metadata ? "Save video details" : "Review replacement";
  return (
    <FormDialog
      title={title}
      description={confirming ? undefined : "Save a new version. Earlier attachment metadata and recordings stay available."}
      busy={busy}
      onClose={close}
      onCancel={confirming && !detaching ? () => change.setConfirm(false) : close}
      formLabel={confirming ? undefined : metadata ? "Edit reference video" : "Replace reference video"}
      submitLabel={submitLabel}
      submitVariant={detaching ? "destructive" : "primary"}
      submitDisabled={blocked}
      onSubmit={() => { if (confirming || metadata) void change.save(); else change.setConfirm(true); }}
    >
      {recovery}
      {confirming ? (
        <p className="text-sm leading-5">{detaching ? `Remove “${video.title}” from the current saved version.` : `Replace the recording for “${change.title}”.`} This saves a new workflow version. Earlier saved versions keep their original recording and metadata; no media is deleted.</p>
      ) : (
        <>
          {!metadata && <VideoFileField id={`${uid}-file`} file={change.file} onFile={change.setFile} busy={busy} help="MP4 or WebM, up to 25 MiB." />}
          <TextField id={`${uid}-title`} label="Reference video title" value={change.title} onChange={change.setTitle} maxLength={200} disabled={busy} required />
          <TextField id={`${uid}-note`} label="Reference video note" value={change.note} onChange={change.setNote} maxLength={4000} disabled={busy} multiline rows={3} />
          {metadata && <TextField id={`${uid}-definition`} label="Illustrated saved definition ID" help="The saved version ID this recording demonstrates." value={change.illustrated} onChange={change.setIllustrated} maxLength={200} disabled={busy} required />}
        </>
      )}
    </FormDialog>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Suite links
 * -------------------------------------------------------------------------------------------- */

/** Suite links are stored as classic paths; open the new view's test suites with the same inventory selector. */
const suitePath = (url: string) => url.replace(/^\/suite-inventory(?=$|\?)/, "/next/test-suites");

function SuitesTab({ workflow }: { workflow: WorkflowDetail }) {
  const { data, error, cursor, setCursor, refresh } = useWorkflowSuiteLinks(workflow.productId, workflow.id);
  let body: ReactNode;
  if (error) body = <ErrorAlert message={`Suite links unavailable: ${error}`} />;
  else if (!data) body = <p role="status" className={`flex items-center gap-2 text-sm ${muted}`}><acorn-loading-indicator></acorn-loading-indicator>Loading suite declarations…</p>;
  else if (data.status === "unavailable") body = <Notice tone="info" title="Suite links unavailable.">No suite inventory is configured for this repository and product.</Notice>;
  else if (!data.items.length) body = (
    <acorn-empty-state variant="panel">
      <h3 slot="heading" className="text-sm font-medium">Not declared in any test suite</h3>
      <p slot="description" className={`text-sm ${muted}`}>No imported candidate inventory declares this workflow in the configured repository.</p>
    </acorn-empty-state>
  );
  else body = (
    <ul aria-label="Suite declarations" className="flex flex-col overflow-hidden rounded-lg border border-[#e5e5e5]">
      {data.items.map((item) => (
        <li key={`${item.inventoryId}:${item.pullRequestNumber}`} className="flex flex-col gap-2 border-b border-[#e5e5e5] p-4 last:border-b-0">
          <Link to={suitePath(item.url)} className="text-sm font-medium leading-5 hover:underline">{item.repository} · PR #{item.pullRequestNumber}</Link>
          <p className={`break-all text-[13px] leading-[18px] ${muted}`}>Candidate <code className="bugspray-next-mono">{item.candidateCommit}</code> · Inventory <code className="bugspray-next-mono">{item.inventoryId}</code></p>
          <p className={`break-all text-[13px] leading-[18px] ${muted}`}>{item.manifestPath} · SHA-256 <code className="bugspray-next-mono">{item.manifestDigest}</code> · Imported {workflowDate(item.importedAt)}</p>
          <div className="flex flex-wrap gap-1.5">{item.suites.map((suite) => <span key={suite.id} title={suite.id}><Tag tone="success">{suite.name}</Tag></span>)}</div>
        </li>
      ))}
    </ul>
  );
  return (
    <div className="flex flex-col gap-4 py-6">
      <div className="flex flex-col gap-0.5">
        <h2 className="text-base font-medium leading-6">Declared in test suites</h2>
        <p className={`text-[13px] leading-[18px] ${muted}`}>Read-only links derived from repository manifests. They declare intent for this stable workflow across saved versions; they do not prove exhaustive automation or a pass against any definition. Candidate snapshots may be historical.</p>
      </div>
      {body}
      <div className="flex flex-wrap gap-2">
        <Action variant="ghost" onClick={refresh}>Refresh suite links</Action>
        {cursor && <Action onClick={() => setCursor(null)}>First inventories</Action>}
        {data?.nextCursor && <Action onClick={() => setCursor(data.nextCursor)}>More inventories</Action>}
      </div>
    </div>
  );
}

// Screen-local styling for Acorn elements whose defaults differ from the Paper artboards.
const workflowStyles = `
.bugspray-workflow-tabs > [data-acorn-tabs-list] { gap: 24px; padding-block-end: 0; border-block-end: 1px solid #e5e5e5; }
.bugspray-workflow-tabs > [data-acorn-tabs-list] > [data-acorn-tabs-tab] { min-block-size: 40px; padding: 0; gap: 6px; border-radius: 0; border-block-end: 2px solid transparent; margin-block-end: -1px; color: #6b6b6b; font-size: 14px; font-weight: 400; background: transparent; }
.bugspray-workflow-tabs > [data-acorn-tabs-list] > [aria-selected='true'] { color: #171717; font-weight: 500; border-block-end-color: #171717; }
.bugspray-workflow-tabs > [data-acorn-tabs-indicator] { display: none; }
.bugspray-workflow acorn-inline-alert, .bugspray-workflow-dialog acorn-inline-alert { --acorn-inline-alert-radius: 8px; font-size: 13px; line-height: 18px; }
.bugspray-workflow acorn-inline-alert strong, .bugspray-workflow-dialog acorn-inline-alert strong { font-weight: 500; }
.bugspray-workflow-facts dl { display: flex; flex-direction: column; gap: 20px; }
.bugspray-workflow-facts dl > div { display: flex; flex-direction: column; gap: 4px; padding: 0; margin: 0; border: 0; }
.bugspray-workflow-facts dt { padding: 0; font-size: 13px; line-height: 16px; font-weight: 500; color: #171717; }
.bugspray-workflow-facts dd { padding: 0; margin: 0; font-size: 14px; line-height: 21px; color: #404040; white-space: pre-wrap; overflow-wrap: anywhere; }
.bugspray-workflow-facts-compact dl { gap: 8px; }
.bugspray-workflow-facts-compact dd { font-size: 13px; line-height: 18px; }
.bugspray-workflow-video { background: #000; }
.bugspray-workflow-info { background: #eff6ff; color: #1d4ed8; }
.bugspray-workflow-info strong { font-weight: 500; }
.bugspray-workflow-dialog { --acorn-dialog-max-inline-size: 40rem; --app-header-inset: 20px 24px 0; --app-footer-inset: 16px 24px; }
.bugspray-workflow-dialog-wide { --acorn-dialog-max-inline-size: 54rem; }
.bugspray-workflow-dialog [data-acorn-dialog-content] > header { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; }
.bugspray-workflow-dialog-title { display: flex; align-items: center; justify-content: space-between; gap: 8px; inline-size: 100%; }
.bugspray-workflow-dialog [data-acorn-dialog-title] { flex: 1; margin: 0; font-size: 18px; line-height: 24px; font-weight: 600; letter-spacing: -0.01em; }
.bugspray-workflow-dialog [data-acorn-dialog-body] { padding: 16px 24px 20px; }
.bugspray-workflow-dialog-footer { display: flex; align-items: center; gap: 8px; border-block-start: 1px solid #e5e5e5; background: #fafafa; }
.bugspray-workflow-native-input { box-sizing: border-box; inline-size: 100%; min-block-size: 32px; padding: 5px 10px; border: 1px solid #e5e5e5; border-radius: 6px; font: inherit; font-size: 14px; background: #fff; }
.bugspray-workflow-native-input:focus-visible { outline: 2px solid var(--bugspray-next-focus); outline-offset: 2px; }
`;
