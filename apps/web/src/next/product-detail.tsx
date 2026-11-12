import type { Product, ProductArea, ProductWorkflow } from "@shared/catalog";
import { ArrowDown, ArrowRight, ArrowUp, Archive, ChevronRight, Layers, Link2, MoreHorizontal, Pencil, Plus, RotateCcw, Search, Workflow, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { errorMessage } from "../api";
import { catalogApi } from "../catalog-api";
import { catalogDate } from "../catalog-page";
import { archiveNotices, archiveStatusLabel, copyCatalogLink, useEntityForm, useEntityLifecycle } from "../catalog-product-state";
import { useWorkflowEditor, useWorkflowLifecycle, type WorkflowDraftField } from "../catalog-workflow-state";
import { nextPathFor } from "./paths";
import { ErrorAlert, PageHeading, SearchField, SelectControl, ShellHeader } from "./shared";

const enc = encodeURIComponent;
const productHref = (productId: string) => `/next/products/${enc(productId)}`;
const areaHref = (productId: string, areaId: string) => `${productHref(productId)}/areas/${enc(areaId)}`;
const workflowHref = (productId: string, workflowId: string) => `${productHref(productId)}/workflows/${enc(workflowId)}`;
/** Records carry their classic URL; links shared from the new view open the new view. */
const nextUrl = (url: string) => new URL(nextPathFor(new URL(url).pathname), url).href;
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const secondary = "text-[#6b6b6b]";
const smallIcon = "h-3.5 w-3.5";
const quietCheckboxRow = { "--acorn-checkbox-row-background": "transparent" } as CSSProperties;

type Tone = "primary" | "secondary" | "ghost" | "destructive";
type CatalogRecord = Product | ProductArea;

/* ----------------------------------------------------------------------------------------------
 * Loading
 * -------------------------------------------------------------------------------------------- */

/**
 * Runs `load` whenever `inputs` change (or `retry()` is called), dropping responses for superseded inputs.
 * With `keep`, earlier data stays visible while a reload is in flight.
 */
function useLoaded<T>(load: (signal: AbortSignal) => Promise<T>, inputs: unknown[], keep = false) {
  const [state, setState] = useState<{ data: T | null; error: string }>({ data: null, error: "" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController(), live = () => !controller.signal.aborted;
    setState((previous) => ({ data: keep ? previous.data : null, error: "" }));
    load(controller.signal).then(
      (data) => { if (live()) setState({ data, error: "" }); },
      (failure) => { if (live()) setState((previous) => ({ data: previous.data, error: errorMessage(failure) })); }
    );
    return () => controller.abort();
    // `load` is recreated every render; `inputs` lists what it reads.
  }, [...inputs, attempt]);
  return { ...state, retry: () => setAttempt((n) => n + 1) };
}

/* ----------------------------------------------------------------------------------------------
 * Acorn compositions
 * -------------------------------------------------------------------------------------------- */

/** An Acorn button around a native one; extra native attributes (aria, data markers, form) pass straight through. */
function Btn({ tone = "secondary", icon, busy, iconOnly, children, ...native }: { tone?: Tone; icon?: ReactNode; busy?: boolean; iconOnly?: boolean } & ButtonHTMLAttributes<HTMLButtonElement> & Record<`data-${string}`, string>) {
  return (
    <acorn-button variant={tone} size={iconOnly ? "icon-sm" : "sm"} loading={busy === true}>
      <button type="button" {...native} disabled={native.disabled || busy}>
        {icon && <span data-acorn-button-icon="start" aria-hidden="true">{icon}</span>}
        {children}
      </button>
    </acorn-button>
  );
}

const StateBadge = ({ label, warn = false }: { label: ReactNode; warn?: boolean }) => (
  <acorn-badge tone={warn ? "warning" : "neutral"}><span data-acorn-badge-label>{label}</span></acorn-badge>
);

/** "Individually archived" or "Hidden by archived ancestor", for an archived row. */
const ArchivedBadge = ({ record }: { record: { effectiveArchived: boolean; ownArchivedAt: string | null } }) =>
  record.effectiveArchived ? <StateBadge label={archiveStatusLabel(record)} warn={!record.ownArchivedAt} /> : null;

function Toggle({ checked, onToggle, label }: { checked: boolean; onToggle: (checked: boolean) => void; label: string }) {
  return (
    <acorn-checkbox size="sm" style={quietCheckboxRow}>
      <label className="text-[13px] leading-4">
        <input type="checkbox" checked={checked} onChange={(event) => onToggle(event.target.checked)} />
        <span>{label}</span>
      </label>
    </acorn-checkbox>
  );
}

/** App-controlled Acorn Select; `null` selects the leading placeholder option when one is supplied. */
function Choice({ id, label, value, options, placeholder, disabled, hideLabel, onChoose }: {
  id: string; label: string; value: string | null; options: Array<{ value: string; label: string }>;
  placeholder?: string; disabled?: boolean; hideLabel?: boolean; onChoose: (value: string | null) => void;
}) {
  function accept(event: Event) {
    const chosen = (event as CustomEvent<{ value: string | null }>).detail.value;
    (event.currentTarget as HTMLElement & { value: string | null }).value = chosen;
    onChoose(chosen);
  }
  const control = <SelectControl id={id} disabled={disabled} options={options}>{placeholder !== undefined && <option value="">{placeholder}</option>}</SelectControl>;
  return (
    <div className={hideLabel ? "contents" : "flex flex-col gap-1.5"}>
      <label htmlFor={id} className={hideLabel ? "sr-only" : "text-sm font-medium leading-5"}>{label}</label>
      <acorn-select controlled={true} value={value} class={hideLabel ? "w-[200px]" : "block w-full"} onselect-change-request={accept}><div>{control}</div></acorn-select>
    </div>
  );
}

/** Acorn FormField around an Acorn Input (single line) or TextArea (`rows`). */
function TextEntry({ id, label, value, onValue, error, rows, maxLength, required }: {
  id: string; label: string; value: string; onValue: (value: string) => void; error?: string[] | string; rows?: number; maxLength: number; required?: boolean;
}) {
  const message = Array.isArray(error) ? error.join(" ") : error ?? "";
  const native = { id, value, maxLength, required, "aria-invalid": message !== "", onChange: (event: { target: { value: string } }) => onValue(event.target.value) };
  const field = <acorn-form-field label={label} errorMessage={message}>{rows ? <textarea rows={rows} {...native} /> : <input type="text" {...native} />}</acorn-form-field>;
  return rows ? <acorn-textarea class="block">{field}</acorn-textarea> : <acorn-input class="block">{field}</acorn-input>;
}

function Alert({ tone, children, actions }: { tone: "critical" | "warning"; children: ReactNode; actions?: ReactNode }) {
  const trailing = actions ? <div data-acorn-inline-alert-actions>{actions}</div> : null;
  return <acorn-inline-alert tone={tone} announcement="polite"><div data-acorn-inline-alert-message className="flex flex-col gap-0.5">{children}</div>{trailing}</acorn-inline-alert>;
}

/** A failed request with its recovery actions. */
const LoadFailure = ({ what, error, onRetry, retryLabel = "Retry", extra }: { what: string; error: string; onRetry: () => void; retryLabel?: string; extra?: ReactNode }) => (
  <Alert tone="critical" actions={<><Btn onClick={onRetry}>{retryLabel}</Btn>{extra}</>}><p>{what} could not be loaded. {error}</p></Alert>
);

type ModalForm = { id: string; onSubmit: () => void };

/**
 * A modal task, mounted only while open. Acorn re-parents the content section into its top-layer viewport, so the
 * dialog element is the unit React adds and removes. Close requests (Escape, the close button) wait while `busy`.
 * With `form`, the body is one Acorn form that the footer's submit button targets; `notices` sit above it.
 */
function Modal({ title, description, busy, onDismiss, note, actions, focusId, wide, form, notices, children }: {
  title: string; description?: ReactNode; busy: boolean; onDismiss: () => void; note?: ReactNode; actions: ReactNode;
  focusId?: string; wide?: boolean; form?: ModalForm; notices?: ReactNode; children: ReactNode;
}) {
  const host = useRef<HTMLElement & { initialFocusElement: HTMLElement | null }>(null);
  useLayoutEffect(() => {
    const target = focusId ? document.getElementById(focusId) : null;
    if (host.current && target) host.current.initialFocusElement = target;
  }, [focusId]);
  const requested = (event: Event) => (event as CustomEvent<{ open: boolean }>).detail.open;
  const body = form
    ? <acorn-form layout="vertical" controlSize="sm"><form id={form.id} noValidate className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); form.onSubmit(); }}>{children}</form></acorn-form>
    : children;
  return (
    <acorn-dialog ref={host} class={wide ? "bugspray-catalog-dialog bugspray-catalog-dialog-wide" : "bugspray-catalog-dialog"} controlled={true} open={true} ondialog-open-change={(event: Event) => requested(event) || busy || onDismiss()}>
      <section data-acorn-dialog-content>
        <header>
          <div className="bugspray-catalog-dialog-heading">
            <h2 data-acorn-dialog-title>{title}</h2>
            <Btn tone="ghost" iconOnly data-acorn-dialog-close="" aria-label={`Close ${title.replace(/\?$/, "").toLowerCase()}`} disabled={busy} icon={<X className="h-4 w-4" />} />
          </div>
          {description && <div data-acorn-dialog-description className={`text-[13px] leading-[18px] ${secondary}`}>{description}</div>}
        </header>
        <div data-acorn-dialog-body className="flex flex-col gap-4">{notices}{body}</div>
        <footer>
          <span className={`min-w-0 flex-1 text-[13px] leading-[18px] ${secondary}`}>{note}</span>
          <Btn disabled={busy} onClick={onDismiss}>Cancel</Btn>
          {actions}
        </footer>
      </section>
    </acorn-dialog>
  );
}

/** Feedback shared by lifecycle tasks: the failure, and a version-conflict notice with its refresh action. */
function TaskFeedback({ error, stale, busy, staleText, refreshLabel, onRefresh }: { error: string; stale: boolean; busy: boolean; staleText: string; refreshLabel: string; onRefresh: () => void }) {
  if (stale) return <Alert tone="warning" actions={<Btn disabled={busy} onClick={onRefresh}>{refreshLabel}</Btn>}>{error && <p>{error}</p>}<p>{staleText}</p></Alert>;
  return error ? <ErrorAlert message={error} /> : null;
}

/** Confirmation for archiving a product, area or workflow. */
function ArchiveDialog({ title, lead, detail, busy, stale, feedback, onDismiss, onConfirm }: { title: string; lead: ReactNode; detail: string; busy: boolean; stale: boolean; feedback: ReactNode; onDismiss: () => void; onConfirm: () => void }) {
  const confirmLabel = title.replace(/\?$/, "");
  return (
    <Modal title={title} busy={busy} onDismiss={onDismiss} actions={<Btn tone="primary" busy={busy} disabled={stale} icon={<Archive className={smallIcon} />} onClick={onConfirm}>{confirmLabel}</Btn>}>
      <p className="text-sm leading-[21px]">{lead}</p>
      <p className={`text-[13px] leading-[18px] ${secondary}`}>{detail}</p>
      {feedback}
    </Modal>
  );
}

/** Restoring a product, area or workflow, optionally under a replacement name. */
function RestoreDialog({ noun, description, note, name, onName, nameError, busy, stale, feedback, onDismiss, onSubmit }: {
  noun: string; description: string; note?: string; name: string; onName: (name: string) => void; nameError: string;
  busy: boolean; stale: boolean; feedback: ReactNode; onDismiss: () => void; onSubmit: () => void;
}) {
  const uid = useId(), form = { id: `${uid}-form`, onSubmit };
  return (
    <Modal title={`Restore ${noun}`} description={description} note={note} busy={busy} onDismiss={onDismiss} focusId={`${uid}-name`} form={form} notices={feedback}
      actions={<Btn tone="primary" type="submit" form={form.id} busy={busy} disabled={stale}>{`Restore ${noun}`}</Btn>}>
      <TextEntry id={`${uid}-name`} label="Restore name" maxLength={200} value={name} onValue={onName} error={nameError} />
    </Modal>
  );
}

/** Overflow actions for one record, reported to the host by value. */
function Overflow({ label, items, onPick }: { label: string; items: Array<{ value: string; label: string; destructive?: boolean }>; onPick: (value: string) => void }) {
  const entries = items.map(({ value, label: text, destructive }) => <acorn-menu-item key={value} value={value} destructive={destructive === true}>{text}</acorn-menu-item>);
  const picked = (event: Event) => onPick((event as CustomEvent<{ value: string }>).detail.value);
  return (
    <acorn-menu label={label} onmenu-select={picked}>
      <Btn iconOnly tone="ghost" data-acorn-menu-trigger="" aria-label={label} icon={<MoreHorizontal className={`h-4 w-4 ${secondary}`} />} />
      <div data-acorn-menu-content>{entries}</div>
    </acorn-menu>
  );
}

type Column = { label: ReactNode; width?: string; end?: boolean };

/** Bordered management table matching the products list: 36px header row and 64px body rows. */
function Table({ caption, columns, children }: { caption: string; columns: Column[]; children: ReactNode }) {
  const head = columns.map((column, index) => <th key={index} scope="col" style={{ width: column.width }} className={column.end ? "text-right" : ""}>{column.label}</th>);
  return (
    <acorn-table variant="management" class="block overflow-hidden rounded-lg border border-[#e5e5e5]">
      <table aria-label={caption} className="w-full [&_:is(th,td)]:px-4 [&_tbody_tr:last-child>*]:border-b-0 [&_tbody_tr]:h-16 [&_thead_th]:h-9 [&_thead_th]:py-0 [&_thead_th]:text-[13px] [&_thead_th]:font-medium [&_thead_th]:leading-4 [&_thead_th]:text-[#6b6b6b]">
        <thead><tr>{head}</tr></thead>
        <tbody>{children}</tbody>
      </table>
    </acorn-table>
  );
}

/**
 * One catalog record row: icon, linked name with its archive badge and a secondary line, data cells, trailing actions.
 * Clicking the row opens `to`. Its own links, controls and dialogs keep their behaviour: dialog clicks bubble through
 * the React tree even though Acorn presents them in the top layer.
 */
function RecordRow({ to, icon, name, badge, detail, cells, end }: { to: string; icon: ReactNode; name: string; badge?: ReactNode; detail?: ReactNode; cells: ReactNode; end: ReactNode }) {
  const navigate = useNavigate();
  const openRow = (event: MouseEvent) => (event.target as Element).closest("a, button, input, label, select, acorn-menu, acorn-dialog") || navigate(to);
  return (
    <tr className="cursor-pointer" onClick={openRow}>
      <th scope="row">
        <div className="grid grid-cols-[32px_minmax(0,1fr)] items-center gap-x-3">
          <span aria-hidden="true" className={`flex h-8 w-8 items-center justify-center rounded-md border border-[#e5e5e5] ${secondary}`}>{icon}</span>
          <div className="grid min-w-0 gap-0.5 text-left">
            <div className="flex items-center gap-2"><Link to={to} className="text-sm font-medium leading-5 text-[#171717] hover:underline">{name}</Link>{badge}</div>
            {detail && <div className={`truncate text-[13px] font-normal leading-[18px] ${secondary}`}>{detail}</div>}
          </div>
        </div>
      </th>
      {cells}
      <td className="whitespace-nowrap text-right"><div className="flex items-center justify-end">{end}</div></td>
    </tr>
  );
}

function Empty({ title, description, actions }: { title: string; description: ReactNode; actions?: ReactNode }) {
  return (
    <acorn-empty-state variant="panel">
      <h2 slot="heading" className="text-sm font-medium">{title}</h2>
      <p slot="description" className={`text-sm ${secondary}`}>{description}</p>
      {actions ? <div slot="actions" className="flex gap-2">{actions}</div> : null}
    </acorn-empty-state>
  );
}

const Pending = ({ label }: { label: string }) => <p role="status" className={`flex items-center gap-2 py-10 text-sm ${secondary}`}><acorn-loading-indicator />{label}</p>;

/** Page footer row: a summary on the left and cursor navigation on the right. */
function Pager({ summary, label, first, next }: { summary: ReactNode; label: string; first?: () => void; next?: () => void }) {
  return (
    <nav aria-label={label} className="flex min-h-8 items-center justify-between gap-4">
      <span className={`text-[13px] leading-[18px] ${secondary}`}>{summary}</span>
      <div className="flex gap-2">
        {first && <Btn onClick={first}>First page</Btn>}
        {next && <Btn onClick={next} icon={<ArrowRight className={smallIcon} />}>Next page</Btn>}
      </div>
    </nav>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Product and area tasks
 * -------------------------------------------------------------------------------------------- */

/** New/edit product or area (an area when `areaProductId` is set), with conflict recovery that keeps the draft. */
function EntityDialog({ record, areaProductId, areaProductName, onClose, onSaved }: { record?: Product; areaProductId?: string; areaProductName?: string; onClose: () => void; onSaved: (id: string) => void }) {
  const uid = useId();
  const draft = useEntityForm({ product: record, areaProductId, onSaved, focusField: (field) => document.getElementById(`${uid}-${field}`)?.focus() });
  const { label, editing, base, busy, fields, stale } = draft;
  const parent = areaProductName || "this product";
  const description = editing ? `Update this ${label}. Earlier saved workflows stay available.` : areaProductId ? `Organize related workflows within ${parent}.` : "Start with the application your team builds and tests.";
  const note = editing ? "Saved workflows and their history stay available." : areaProductId ? `This area will be created inside ${parent}.` : "You can add areas and workflows after creating this product.";
  const form = { id: `${uid}-form`, onSubmit: () => void draft.save() };
  const notices = <>
    {draft.error && (
      <Alert tone={stale ? "warning" : "critical"} actions={stale && <Btn disabled={busy} onClick={() => void draft.reload()}>Refresh saved {label}</Btn>}><p>{draft.error}</p></Alert>
    )}
    {draft.latest && base && (
      <section aria-label={`Latest saved ${label}`} className="flex flex-col gap-1 rounded-lg border border-[#e5e5e5] bg-[#fafafa] p-4 text-sm">
        <p className="text-[13px] font-medium">Latest saved {label}</p>
        <p className="break-words">{base.name}</p>
        <p className={`whitespace-pre-wrap break-words ${secondary}`}>{base.description || "No description added."}</p>
        <p className={`pt-1 text-[13px] ${secondary}`}>Your draft is preserved below. Review it before saving again.</p>
      </section>
    )}
  </>;
  return (
    <Modal title={`${editing ? "Edit" : "New"} ${label}`} description={description} busy={busy} onDismiss={onClose} note={note} focusId={`${uid}-name`} form={form} notices={notices}
      actions={<Btn tone="primary" type="submit" form={form.id} busy={busy} disabled={stale}>{`${editing ? "Save" : "Create"} ${label}`}</Btn>}>
      <TextEntry id={`${uid}-name`} label={areaProductId ? "Area name" : "Product name"} required maxLength={200} value={draft.name} onValue={draft.changeName} error={fields.name} />
      <TextEntry id={`${uid}-description`} label="Description (optional)" rows={4} maxLength={4000} value={draft.description} onValue={draft.setDescription} error={fields.description} />
    </Modal>
  );
}

/** Archive (overflow menu) and restore (button) for a product or area, gated on the record's capabilities. */
function RecordLifecycle({ record, area = false, compact = false, onSaved }: { record: CatalogRecord; area?: boolean; compact?: boolean; onSaved: () => void }) {
  const uid = useId();
  const task = useEntityLifecycle({ record, area, onSaved, focusName: () => document.querySelector<HTMLInputElement>(`[data-restore-for="${uid}"] input`)?.focus() });
  const { label, busy, stale } = task;
  const feedback = <TaskFeedback error={task.error} stale={stale} busy={busy} staleText="Your input is preserved. Close and refresh the record before trying again." refreshLabel={`Refresh saved ${label}`} onRefresh={task.refreshSaved} />;
  return (
    <span data-restore-for={uid} className="contents">
      {task.canArchive && <Overflow label={`Actions for ${record.name}`} items={[{ value: "archive", label: `Archive ${label}`, destructive: true }]} onPick={() => task.open("archive")} />}
      {task.canRestore && <Btn aria-label={`Restore ${label}`} icon={<RotateCcw className={smallIcon} />} onClick={() => task.open("restore")}>{compact ? "Restore" : `Restore ${label}`}</Btn>}
      {task.action === "archive" && (
        <ArchiveDialog title={`Archive ${label}?`} busy={busy} stale={stale} feedback={feedback} onDismiss={task.close} onConfirm={() => void task.save()}
          lead={<>Archive “{record.name}”? Its {area ? "workflows" : "areas and workflows"} will be hidden from active browsing. Direct links and saved versions remain available.</>}
          detail={`Restoring this ${label} revives only otherwise active descendants. Independently archived records stay archived.`} />
      )}
      {task.action === "restore" && (
        <RestoreDialog noun={label} description="Choose a replacement name if an active sibling already uses this name. Independently archived descendants stay archived."
          name={task.name} onName={task.setName} nameError={task.nameError} busy={busy} stale={stale} feedback={feedback} onDismiss={task.close} onSubmit={() => void task.save()} />
      )}
    </span>
  );
}

/** Explains why a record is archived and links to each archived ancestor so it can be restored first. */
function ArchiveNotice({ record, productId }: { record: CatalogRecord; productId: string }) {
  const notices = archiveNotices(record);
  if (!notices.length) return null;
  const parents = (record.archivedAncestors ?? []).map((ancestor) => (
    <Link key={ancestor.id} to={ancestor.kind === "product" ? productHref(ancestor.id) : areaHref(productId, ancestor.id)} className="text-[13px] font-medium underline">Open parent {ancestor.kind}</Link>
  ));
  return <Alert tone="warning" actions={parents.length ? parents : undefined}>{notices.map((notice) => <p key={notice}>{notice}</p>)}</Alert>;
}

/* ----------------------------------------------------------------------------------------------
 * Product areas
 * -------------------------------------------------------------------------------------------- */

/** The product's areas: include-archived toggle, New area, the paged list and its empty state. */
function AreasPanel({ product, canAuthor, revision, onNewArea, onChanged }: { product: Product; canAuthor: boolean; revision: number; onNewArea: () => void; onChanged: () => void }) {
  const [params, setParams] = useSearchParams();
  const cursor = params.get("areaCursor"), includeArchived = params.get("includeArchived") === "true";
  const areas = useLoaded((signal) => catalogApi.listAreas(product.id, cursor, signal, includeArchived), [product.id, cursor, includeArchived, revision], true);
  const list = areas.data;
  function setParam(key: string, value: string | null) {
    const next = new URLSearchParams(params);
    if (key !== "areaCursor") next.delete("areaCursor");
    if (value) next.set(key, value); else next.delete(key);
    setParams(next);
  }
  const newArea = canAuthor && product.capabilities.canCreateArea && <Btn tone="primary" icon={<Plus className={smallIcon} />} onClick={onNewArea}>New area</Btn>;
  const rows = list?.items.map((area) => (
    <RecordRow key={`${area.id}:${area.version}`} to={areaHref(area.productId, area.id)} icon={<Layers className="h-4 w-4" />} name={area.name} badge={<ArchivedBadge record={area} />} detail={area.description || "No description added."}
      cells={<><td className="text-right">{area.workflowCount}</td><td className={`whitespace-nowrap text-right text-[13px] ${secondary}`}>{catalogDate(area.updatedAt)}</td></>}
      end={area.effectiveArchived && canAuthor
        ? <RecordLifecycle record={area} area compact onSaved={onChanged} />
        : <Link to={areaHref(area.productId, area.id)} aria-label={`View area ${area.name}`}><ChevronRight aria-hidden="true" className={`h-4 w-4 ${secondary}`} /></Link>} />
  ));
  let content: ReactNode;
  if (areas.error) content = <LoadFailure what="Areas" error={areas.error} onRetry={areas.retry} extra={cursor && <Btn tone="ghost" onClick={() => setParam("areaCursor", null)}>First page</Btn>} />;
  else if (!list) content = <Pending label="Loading areas…" />;
  else if (!list.items.length) content = <Empty title="No areas yet" description="Organize this product into sections. Areas contain the workflows your team tests." actions={newArea || undefined} />;
  else content = <Table caption={`Areas in ${product.name}`} columns={[{ label: "Area" }, { label: "Workflows", width: "110px", end: true }, { label: "Updated", width: "130px", end: true }, { label: <span className="sr-only">Actions</span>, width: "140px" }]}>{rows}</Table>;
  return (
    <section aria-label="Product areas" className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-4">
        <h2 className="flex items-center gap-2 text-base font-medium leading-6">Product areas <StateBadge label={product.areaCount} /></h2>
        <div className="flex items-center gap-3">
          <Toggle label="Include archived records" checked={includeArchived} onToggle={(checked) => setParam("includeArchived", checked ? "true" : null)} />
          {newArea}
        </div>
      </div>
      {content}
      {list && !areas.error && (
        <Pager label="Area pagination"
          summary={`${plural(list.items.length, "area")} on this page${includeArchived ? " · Archived areas remain reachable by direct link. Counts show active records." : ""}`}
          first={cursor ? () => setParam("areaCursor", null) : undefined}
          next={list.nextCursor ? () => setParam("areaCursor", list.nextCursor) : undefined} />
      )}
    </section>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Workflows: search, row actions, creation
 * -------------------------------------------------------------------------------------------- */

/** Move, archive and restore for one workflow row, gated on its capability flags. */
function WorkflowRowActions({ workflow, onSaved }: { workflow: ProductWorkflow; onSaved: () => void }) {
  const uid = useId();
  const life = useWorkflowLifecycle(workflow, onSaved, uid);
  if (!life.options.length) return null;
  const { action, busy, stale } = life;
  const dismiss = () => life.setAction(null), submit = () => void life.save();
  const feedback = <TaskFeedback error={life.error} stale={stale} busy={busy} staleText="Your input is preserved. Refresh the saved workflow before trying again." refreshLabel="Refresh saved workflow" onRefresh={() => void life.reconcile()} />;
  return (
    <>
      <Overflow label={`Actions for ${workflow.name}`} items={life.options.map((option) => ({ ...option, destructive: option.value === "archive" }))} onPick={life.open} />
      {action === "archive" && (
        <ArchiveDialog title="Archive workflow?" busy={busy} stale={stale} feedback={feedback} onDismiss={dismiss} onConfirm={submit}
          lead={<>Archive “{workflow.name}” in {workflow.areaName}? It will be hidden from active browsing. Its direct link and earlier saved versions remain available.</>}
          detail="You can restore it when its product and area are active and its name is free." />
      )}
      {action === "move" && (
        <Modal title="Move workflow" description={`Move “${workflow.name}” to an active area in ${workflow.productName}.`} busy={busy} onDismiss={dismiss} focusId={`${uid}-area`} notices={feedback}
          note={<>The workflow link and ID stay the same.<br />Earlier saved versions stay unchanged.</>}
          actions={<Btn tone="primary" busy={busy} disabled={stale || life.loading || !life.destination} icon={<ArrowRight className={smallIcon} />} onClick={submit}>Move workflow</Btn>}>
          <dl className="flex flex-col gap-1">
            <dt className={`text-xs font-medium uppercase tracking-[0.04em] ${secondary}`}>Current location</dt>
            <dd className="text-sm">{workflow.productName} / {workflow.areaName}</dd>
          </dl>
          <Choice id={`${uid}-area`} label="Destination area" value={life.areas.length ? life.areaId : null} disabled={busy || life.loading} options={life.areas.map((a) => ({ value: a.id, label: a.name }))}
            placeholder={life.areas.length ? undefined : "Loading active areas…"} onChoose={(value) => { if (value) life.setAreaId(value); }} />
          <p className={`text-[13px] leading-[18px] ${secondary}`}>{life.loading ? "Loading active areas…" : `Destination: ${workflow.productName} / ${life.destination?.name ?? "Choose an active area"}`}</p>
        </Modal>
      )}
      {action === "restore" && (
        <RestoreDialog noun="workflow" description="Restore this workflow to active browsing. Choose a replacement name if another active workflow uses its name." note="Earlier saved versions remain unchanged."
          name={life.name} onName={life.setName} nameError={life.nameError} busy={busy} stale={stale} feedback={feedback} onDismiss={dismiss} onSubmit={submit} />
      )}
    </>
  );
}

const draftLabels: Record<WorkflowDraftField, string> = { name: "Name", behavior: "Behavior", expectedResult: "Expected result", prerequisites: "Prerequisites (optional)" };
const draftLimits: Record<WorkflowDraftField, number> = { name: 200, behavior: 16000, expectedResult: 16000, prerequisites: 8000 };

/** New workflow in an area: expectations, optional prerequisites and ordered steps. Opens the workflow once saved. */
function NewWorkflowDialog({ product, area, onClose }: { product: Product; area: ProductArea; onClose: () => void }) {
  const uid = useId(), navigate = useNavigate();
  const editor = useWorkflowEditor({ uid, area, onCreated: (id) => navigate(workflowHref(product.id, id)) });
  const { draft, fields, steps, busy } = editor;
  const form = { id: `${uid}-form`, onSubmit: () => void editor.save() };
  const entry = (key: WorkflowDraftField, rows?: number) => (
    <TextEntry id={`${uid}-${key}`} label={draftLabels[key]} value={draft[key]} onValue={(value) => editor.editField(key, value)} error={fields[key]} rows={rows} required={key !== "prerequisites"} maxLength={draftLimits[key]} />
  );
  const stepError = fields.steps?.join(" ");
  const stepRows = steps.map((step, index) => {
    const position = index + 1;
    return (
      <li key={index} className="flex items-center gap-2">
        <span aria-hidden="true" className={`w-5 shrink-0 text-[13px] ${secondary}`}>{position}</span>
        <acorn-input class="block min-w-0 flex-1">
          <input id={`${uid}-step-${index}`} type="text" aria-label={`Step ${position}`} maxLength={2000} value={step} aria-invalid={Boolean(stepError)} aria-describedby={stepError ? `${uid}-steps-error` : undefined} onChange={(event) => editor.editStep(index, event.target.value)} />
        </acorn-input>
        <Btn tone="ghost" iconOnly aria-label={`Move step ${position} up`} disabled={index === 0} onClick={() => editor.moveStep(index, -1)} icon={<ArrowUp className={smallIcon} />} />
        <Btn tone="ghost" iconOnly aria-label={`Move step ${position} down`} disabled={position === steps.length} onClick={() => editor.moveStep(index, 1)} icon={<ArrowDown className={smallIcon} />} />
        <Btn tone="ghost" iconOnly aria-label={`Remove step ${position}`} onClick={() => editor.removeStep(index)} icon={<X className={smallIcon} />} />
      </li>
    );
  });
  const notices = <>{editor.error && <ErrorAlert message={editor.error} />}{fields.content && <ErrorAlert message={fields.content.join(" ")} />}</>;
  return (
    <Modal wide title="New workflow" description={`${product.name} / ${area.name} · Describe the behavior your team expects`} busy={busy} onDismiss={onClose} focusId={`${uid}-name`} form={form} notices={notices}
      note="Behavior and expected result are required." actions={<Btn tone="primary" type="submit" form={form.id} busy={busy}>Create workflow</Btn>}>
      {entry("name")}
      <div className="grid grid-cols-2 gap-4">{entry("behavior", 4)}{entry("expectedResult", 4)}</div>
      {entry("prerequisites", 2)}
      <fieldset className="flex flex-col gap-2">
        <legend className="flex w-full items-baseline justify-between pb-2 text-sm font-medium leading-5">
          <span>Steps <span className={`font-normal ${secondary}`}>Optional</span></span>
          <span className={`text-xs font-normal ${secondary}`}>In the order someone would follow them</span>
        </legend>
        <ol className="flex flex-col gap-2">{stepRows}</ol>
        {stepError && <p id={`${uid}-steps-error`} role="alert" className="text-[13px] text-red-700">{stepError}</p>}
        <span><Btn tone="ghost" disabled={steps.length >= 100} onClick={editor.addStep} icon={<Plus className={smallIcon} />}>Add step</Btn></span>
      </fieldset>
    </Modal>
  );
}

function WorkflowRow({ workflow: w, scoped, canAuthor, onChanged }: { workflow: ProductWorkflow; scoped: boolean; canAuthor: boolean; onChanged: () => void }) {
  const updated = catalogDate(w.updatedAt);
  const cells = scoped ? <>
    <td className="text-[13px]">Version {w.sequence}</td>
    <td className={`text-[13px] ${secondary}`}>{updated}</td>
  </> : <>
    <td className="text-[13px]">
      <Link to={productHref(w.productId)} className="hover:underline">{w.productName}</Link><span className={secondary}> / </span><Link to={areaHref(w.productId, w.areaId)} className="hover:underline">{w.areaName}</Link>
    </td>
    <td className="text-[13px]"><span className="block">Version {w.sequence}</span><span className={`block ${secondary}`}>Updated {updated}</span></td>
  </>;
  return (
    <RecordRow to={workflowHref(w.productId, w.id)} icon={<Workflow className="h-4 w-4" />} name={w.name} badge={<ArchivedBadge record={w} />} detail={scoped ? `Created by ${w.author}` : undefined}
      cells={cells} end={canAuthor && <WorkflowRowActions workflow={w} onSaved={onChanged} />} />
  );
}

/**
 * Workflow search within a product, or the workflow list of one area (`area`). Query, area filter, archive toggle and
 * cursor live in the URL (`query`, `areaId`, `includeArchived`, `cursor`) so searches are linkable.
 */
function WorkflowSearch({ product, area, canAuthor, toolbarOpen = true, toolbarId, revision, onChanged }: {
  product: Product; area?: ProductArea; canAuthor: boolean; toolbarOpen?: boolean; toolbarId?: string; revision: number; onChanged: () => void;
}) {
  const uid = useId(), [params, setParams] = useSearchParams();
  const query = params.get("query") ?? "", cursor = params.get("cursor"), includeArchived = params.get("includeArchived") === "true";
  const areaFilter = area ? area.id : params.get("areaId") ?? "";
  const [draft, setDraft] = useState(query), [choiceCursor, setChoiceCursor] = useState<string | null>(null), [local, setLocal] = useState(0);
  useEffect(() => setDraft(query), [query]);
  const results = useLoaded((signal) => catalogApi.listWorkflows(product.id, areaFilter || undefined, cursor, signal, includeArchived, query),
    [product.id, product.version, area?.version, areaFilter, query, cursor, includeArchived, revision, local]);
  const choices = useLoaded((signal) => area ? Promise.resolve(null) : catalogApi.listAreas(product.id, choiceCursor, signal, true), [product.id, area, choiceCursor, revision, local]);
  // An unknown filter area is reported by the workflow request itself.
  const filterArea = useLoaded((signal) => area || !areaFilter ? Promise.resolve(null) : catalogApi.getArea(areaFilter, product.id, signal).catch(() => null), [product.id, area, areaFilter, revision]).data;
  const list = results.data, options = choices.data;

  /** Applies filter changes to the URL; any change returns to the first workflow page. */
  function patch(changes: Record<string, string | null>) {
    const next = new URLSearchParams(params);
    if (!area) next.set("tab", "workflows");
    next.delete("cursor");
    if ("includeArchived" in changes) next.delete("areaCursor");
    Object.entries(changes).forEach(([key, value]) => value ? next.set(key, value) : next.delete(key));
    setParams(next);
  }
  const clear = () => { setDraft(""); patch({ query: null, areaId: null, includeArchived: null }); };
  const changed = () => { setLocal((n) => n + 1); onChanged(); };
  const parent = area ?? product, scopeArea = area ?? filterArea;
  const filtered = Boolean(query || (!area && areaFilter) || cursor || (!includeArchived && parent.workflowCount === 0 && parent.effectiveArchived));
  const hasFilters = Boolean(query || draft || (!area && areaFilter) || includeArchived || cursor);
  const areaOptions = [
    ...(filterArea && !options?.items.some((a) => a.id === filterArea.id) ? [{ value: filterArea.id, label: filterArea.name }] : []),
    ...(options?.items.map((a) => ({ value: a.id, label: a.effectiveArchived ? `${a.name} (inactive)` : a.name })) ?? [])
  ];
  const count = list && <span role="status">{plural(list.items.length, "workflow")} on this page</span>;
  const columns: Column[] = area
    ? [{ label: "Workflow" }, { label: "Saved version", width: "170px" }, { label: "Updated", width: "220px" }, { label: <span className="sr-only">Actions</span>, width: "64px" }]
    : [{ label: "Workflow" }, { label: "Location", width: "240px" }, { label: "Saved version", width: "220px" }, { label: <span className="sr-only">Actions</span>, width: "64px" }];

  let content: ReactNode;
  if (results.error) content = <LoadFailure what="Workflows" error={results.error} onRetry={results.retry} retryLabel="Retry workflows" extra={<Btn tone="ghost" onClick={clear}>Reset workflow search</Btn>} />;
  else if (!list) content = <Pending label="Loading workflows…" />;
  else if (list.items.length) content = <Table caption={`Workflows in ${scopeArea?.name ?? product.name}`} columns={columns}>{list.items.map((w) => <WorkflowRow key={`${w.id}:${w.version}`} workflow={w} scoped={Boolean(area)} canAuthor={canAuthor} onChanged={changed} />)}</Table>;
  else if (filtered) content = <Empty title="No matching workflows" description="Try different words, change the area, or include archived records."
    actions={<><Btn aria-label="Clear filters: reset workflow search" onClick={clear}>Clear filters</Btn>{!includeArchived && <Btn onClick={() => patch({ includeArchived: "true" })}>Include archived</Btn>}</>} />;
  else content = <Empty title={includeArchived ? "No workflows yet" : "No active workflows"} description="Include archived workflows to find inactive records, or describe behavior and its expected result to start." />;

  return (
    <section aria-label={area ? "Area workflows" : "Workflow search"} className="flex flex-col gap-4">
      <div hidden={!toolbarOpen} className={toolbarOpen ? "flex flex-col gap-3" : "hidden"}>
        <form id={toolbarId} role="search" className="flex flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); patch({ query: draft.trim() || null }); }}>
          <label htmlFor={`${uid}-query`} className="sr-only">Search workflows</label>
          <SearchField id={`${uid}-query`} className="w-[320px] shrink-0" maxLength={120} placeholder="Search workflows" value={draft} onChange={(event) => setDraft(event.target.value)} />
          <Btn type="submit">Search</Btn>
          {!area && <>
            <Choice id={`${uid}-area`} label="Filter by area" hideLabel value={areaFilter || null} placeholder="All areas" disabled={!options} options={areaOptions} onChoose={(value) => patch({ areaId: value })} />
            {choiceCursor && <Btn tone="ghost" onClick={() => setChoiceCursor(null)}>First area choices</Btn>}
            {options?.nextCursor && <Btn tone="ghost" onClick={() => setChoiceCursor(options.nextCursor)}>More area choices</Btn>}
          </>}
          <Toggle label={area ? "Include archived workflows" : "Include archived records"} checked={includeArchived} onToggle={(checked) => patch({ includeArchived: checked ? "true" : null, areaCursor: null })} />
          {hasFilters && <span className="ml-auto"><Btn tone="ghost" onClick={clear}>Clear filters</Btn></span>}
        </form>
        {choices.error && <Alert tone="critical" actions={<Btn tone="ghost" onClick={choices.retry}>Retry area choices</Btn>}><p>{choices.error}</p></Alert>}
        <div className={`flex items-center justify-between gap-4 text-[13px] leading-[18px] ${secondary}`}>
          <p>Searching current names and behavior in {product.name}{scopeArea ? ` / ${scopeArea.name}` : ""}</p>
          {count}
        </div>
      </div>
      {content}
      <Pager label="Workflow pagination"
        summary={area && !toolbarOpen ? count : filtered ? "Clear filters to browse all workflows in this product." : ""}
        first={cursor ? () => patch({}) : undefined}
        next={list?.nextCursor ? () => { const next = new URLSearchParams(params); next.set("cursor", list.nextCursor!); setParams(next); } : undefined} />
    </section>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Page
 * -------------------------------------------------------------------------------------------- */

type Task = "edit" | "new-area" | "new-workflow" | null;

export function ProductDetailPage({ canAuthor }: { canAuthor: boolean }) {
  const { productId = "", areaId } = useParams();
  // Product and area routes share this element; a fresh screen per record keeps dialogs and drafts from leaking across.
  return <ProductScreen key={`${productId}/${areaId ?? ""}`} productId={productId} areaId={areaId} canAuthor={canAuthor} />;
}

function ProductScreen({ productId, areaId, canAuthor }: { productId: string; areaId?: string; canAuthor: boolean }) {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [revision, setRevision] = useState(0), [task, setTask] = useState<Task>(null), [copyStatus, setCopyStatus] = useState("");
  const toolbarId = useId();
  const searchState = ["query", "includeArchived", "cursor"].some((key) => params.has(key));
  const [searchOpen, setSearchOpen] = useState(searchState);
  useEffect(() => { if (searchState) setSearchOpen(true); }, [searchState]);
  const loaded = useLoaded(async (signal) => {
    const [product, area] = await Promise.all([catalogApi.get(productId, signal), areaId ? catalogApi.getArea(areaId, productId, signal) : null]);
    return { product, area };
  }, [productId, areaId, revision], true);

  const refresh = () => setRevision((n) => n + 1);
  const product = loaded.data?.product ?? null, area = loaded.data?.area ?? null;
  const record: CatalogRecord | null = areaId ? area : product;
  const crumbs = [{ label: "Catalog" }, { label: "Products", to: "/next/products" }, { label: product?.name ?? "Product", to: areaId ? productHref(productId) : undefined }, ...(areaId ? [{ label: area?.name ?? "Area" }] : [])];

  if (!product || !record) {
    const failure = loaded.error && <LoadFailure what={areaId ? "This area" : "This product"} error={loaded.error} onRetry={loaded.retry} />;
    return <div className="flex flex-col gap-6 px-8 pb-6 pt-8"><ShellHeader crumbs={crumbs} />{failure || <Pending label={areaId ? "Loading area…" : "Loading product…"} />}</div>;
  }

  const editable = Boolean(canAuthor && (area ? area.capabilities.canUpdateArea : product.capabilities.canUpdateProduct));
  const workflowTab = !areaId && params.get("tab") !== "areas" && (params.get("tab") === "workflows" || ["query", "areaId", "cursor"].some((key) => params.get(key)));
  function selectTab(tab: string) { const next = new URLSearchParams(params); next.set("tab", tab); setParams(next); }
  function saved(id: string) {
    const created = task === "new-area";
    setTask(null);
    if (created) navigate(areaHref(productId, id)); else refresh();
  }
  const copyLink = <Btn icon={<Link2 className={smallIcon} />} onClick={async () => setCopyStatus(await copyCatalogLink(nextUrl(record.url)))}>Copy link</Btn>;
  const headingActions = <>
    {editable && <Btn icon={<Pencil className={smallIcon} />} onClick={() => setTask("edit")}>{area ? "Edit area" : "Edit product"}</Btn>}
    {canAuthor && <RecordLifecycle key={`${record.id}:${record.version}`} record={record} area={Boolean(area)} onSaved={refresh} />}
  </>;
  const meta = area
    ? <>An area in <Link to={productHref(product.id)} className="hover:underline">{product.name}</Link> · {plural(area.workflowCount, "active workflow")}</>
    : `${plural(product.areaCount, "area")} · ${plural(product.workflowCount, "active workflow")} · Updated ${catalogDate(product.updatedAt)} · Version ${product.version}`;
  const tabCount = (count: number) => <span className={`bugspray-next-mono text-xs ${secondary}`}>{count}</span>;

  return (
    <div className="bugspray-catalog-detail flex flex-col gap-6 px-8 pb-6 pt-8">
      <style>{catalogStyles}</style>
      <ShellHeader crumbs={crumbs} actions={copyLink} />
      <div className="flex flex-col gap-2">
        <PageHeading title={record.name} description={record.description || "No description added."} actions={headingActions} />
        <p className={`text-[13px] leading-[18px] ${secondary}`}>{meta}</p>
        {copyStatus && <p role="status" className={`text-[13px] leading-[18px] ${secondary}`}>{copyStatus}</p>}
      </div>
      {loaded.error && <LoadFailure what="Latest changes" error={loaded.error} onRetry={loaded.retry} />}
      <ArchiveNotice record={record} productId={product.id} />

      {area ? (
        <section aria-labelledby={`${toolbarId}-heading`} className="flex flex-col gap-4">
          <div className="flex items-center justify-between gap-4">
            <h2 id={`${toolbarId}-heading`} className="text-base font-medium leading-6">Workflows</h2>
            <div className="flex items-center gap-2">
              <Btn icon={<Search className={smallIcon} />} aria-label="Search workflows" aria-expanded={searchOpen} aria-controls={toolbarId} onClick={() => setSearchOpen((open) => !open)}>Search</Btn>
              {canAuthor && area.capabilities.canCreateWorkflow && <Btn tone="primary" icon={<Plus className={smallIcon} />} onClick={() => setTask("new-workflow")}>New workflow</Btn>}
            </div>
          </div>
          <WorkflowSearch product={product} area={area} canAuthor={canAuthor} toolbarOpen={searchOpen} toolbarId={toolbarId} revision={revision} onChanged={refresh} />
        </section>
      ) : (
        <acorn-tabs label="Product views" controlled={true} value={workflowTab ? "workflows" : "areas"} class="bugspray-catalog-tabs" ontabs-change-request={(event: Event) => selectTab((event as CustomEvent<{ value: string }>).detail.value)}>
          <div data-acorn-tabs-list>
            <button type="button" data-acorn-tabs-tab="areas">Areas {tabCount(product.areaCount)}</button>
            <button type="button" data-acorn-tabs-tab="workflows">Workflows {tabCount(product.workflowCount)}</button>
          </div>
          <div data-acorn-tabs-panels>
            <section data-acorn-tabs-panel="areas">{!workflowTab && <AreasPanel product={product} canAuthor={canAuthor} revision={revision} onNewArea={() => setTask("new-area")} onChanged={refresh} />}</section>
            <section data-acorn-tabs-panel="workflows">{workflowTab && <WorkflowSearch product={product} canAuthor={canAuthor} revision={revision} onChanged={refresh} />}</section>
          </div>
        </acorn-tabs>
      )}

      {!editable && !record.effectiveArchived && <p className={`text-[13px] leading-[18px] ${secondary}`}>You can browse products. Your current access does not allow editing.</p>}

      {task === "edit" && <EntityDialog record={record} areaProductId={area ? product.id : undefined} areaProductName={product.name} onClose={() => setTask(null)} onSaved={saved} />}
      {task === "new-area" && <EntityDialog areaProductId={product.id} areaProductName={product.name} onClose={() => setTask(null)} onSaved={saved} />}
      {task === "new-workflow" && area && <NewWorkflowDialog product={product} area={area} onClose={() => setTask(null)} />}
    </div>
  );
}

// Screen-local styling for Acorn elements whose defaults differ from the Paper artboards.
const catalogStyles = `
.bugspray-catalog-tabs > [data-acorn-tabs-list] { gap: 24px; padding-block-end: 0; border-block-end: 1px solid #e5e5e5; margin-block-end: 20px; }
.bugspray-catalog-tabs > [data-acorn-tabs-list] > [data-acorn-tabs-tab] { min-block-size: 40px; padding: 0; gap: 6px; border-radius: 0; margin-block-end: -1px; border-block-end: 2px solid transparent; background: transparent; color: #6b6b6b; font-weight: 400; }
.bugspray-catalog-tabs > [data-acorn-tabs-list] > [aria-selected='true'] { color: #171717; font-weight: 500; border-block-end-color: #171717; }
.bugspray-catalog-tabs > [data-acorn-tabs-indicator] { display: none; }
.bugspray-catalog-detail acorn-inline-alert, .bugspray-catalog-dialog acorn-inline-alert { --acorn-inline-alert-radius: 8px; font-size: 13px; line-height: 18px; }
/* Row dialogs live inside table cells; reset what they would otherwise inherit from th/td. */
.bugspray-catalog-dialog { text-align: start; font-size: 14px; font-weight: 400; line-height: 20px; white-space: normal; --acorn-dialog-max-inline-size: 36rem; --app-header-inset: 20px 24px 0; --app-footer-inset: 16px 24px; }
.bugspray-catalog-dialog-wide { --acorn-dialog-max-inline-size: 54rem; }
.bugspray-catalog-dialog [data-acorn-dialog-content] > header { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; }
.bugspray-catalog-dialog-heading { display: flex; align-items: center; gap: 8px; }
.bugspray-catalog-dialog [data-acorn-dialog-title] { flex: 1; margin: 0; font-size: 18px; line-height: 24px; font-weight: 600; letter-spacing: -0.01em; }
.bugspray-catalog-dialog [data-acorn-dialog-body] { padding: 16px 24px 20px; }
.bugspray-catalog-dialog [data-acorn-dialog-content] > footer { display: flex; align-items: center; gap: 8px; border-block-start: 1px solid #e5e5e5; background: #fafafa; }
`;
