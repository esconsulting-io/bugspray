import { createIconScope } from "@esconsulting-io/acorn-ui-core";
import searchInputIcons from "@esconsulting-io/acorn-ui-elements/search-input-icons.svg?url&no-inline";
import type { FindingStatus, ReproOutcome } from "@shared/types";
import { findingSeverityLevel, type FindingSeverityLevel } from "@shared/severity";
import { ArrowRight, ChevronRight, MoreHorizontal, X } from "lucide-react";
import { createContext, useContext, useEffect, useId, useRef, useState, type DependencyList, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { ApiError, errorMessage } from "../api";
import { isVersionConflict, requestIdFor } from "../catalog-workflow-state";
import { statusLabel } from "../finding-status";

/**
 * SearchInput resolves its default sprite relative to its own module URL, which Vite's dependency pre-bundling
 * relocates. Pass this as `iconScope` on every `acorn-search-input` so its icons load from the exported sprite.
 */
export const acornIconScope = createIconScope({
  "search-input.search": { kind: "symbol", href: `${searchInputIcons}#search`, viewBox: [0, 0, 20, 20] },
  "search-input.clear": { kind: "symbol", href: `${searchInputIcons}#clear`, viewBox: [0, 0, 20, 20] }
});

export type BadgeTone ="neutral" | "info" | "success" | "warning" | "danger";

const statusTones: Record<FindingStatus, BadgeTone> = {
  needs_review: "neutral",
  open: "neutral",
  in_progress: "info",
  fixed: "success",
  dismissed: "neutral",
  duplicate: "neutral"
};

const severityTones: Record<FindingSeverityLevel, BadgeTone> = {
  Negligible: "neutral",
  Low: "neutral",
  Medium: "neutral",
  High: "warning",
  Critical: "danger"
};

export function FindingStatusBadge({ status }: { status: FindingStatus }) {
  return (
    <acorn-badge variant="dot" tone={statusTones[status]}>
      <span data-acorn-badge-label>{statusLabel(status)}</span>
    </acorn-badge>
  );
}

export function SeverityBadge({ severity }: { severity: number }) {
  const level = findingSeverityLevel(severity);
  return (
    <acorn-badge tone={severityTones[level]}>
      <span data-acorn-badge-label>{level}</span>
    </acorn-badge>
  );
}

export type ReproPresentation = { label: string; className: string };

const reproPresentations: Record<ReproOutcome, ReproPresentation> = {
  reproduced: { label: "Still failing", className: "font-medium text-red-700" },
  not_reproduced: { label: "Passed", className: "font-medium text-green-800" },
  inconclusive: { label: "Inconclusive", className: "font-medium text-amber-800" },
  failed_to_run: { label: "Failed to run", className: "font-medium text-amber-800" },
  cancelled: { label: "Cancelled", className: "text-[#6b6b6b]" },
  not_run: { label: "Not run", className: "text-[#6b6b6b]" }
};

export function reproPresentation(outcome: ReproOutcome | null | undefined, hasReproScript = true): ReproPresentation {
  if (!outcome) return { label: "Not run", className: "text-[#6b6b6b]" };
  if (outcome === "not_run" && !hasReproScript) return { label: "No test attached", className: "text-[#6b6b6b]" };
  return reproPresentations[outcome];
}

export { formatRelativeTime } from "../format";
export { classicPathFor, nextPathFor } from "./paths";

export type Crumb = { label: string; to?: string };

type HeaderSlots = { breadcrumbs: HTMLElement | null; actions: HTMLElement | null };
export const ShellHeaderContext = createContext<HeaderSlots>({ breadcrumbs: null, actions: null });

/** Each new-view page declares its breadcrumb trail and header actions; the shell renders them in its SurfaceHeader. */
export function ShellHeader({ crumbs, actions }: { crumbs: Crumb[]; actions?: ReactNode }) {
  const slots = useContext(ShellHeaderContext);
  return (
    <>
      {slots.breadcrumbs && createPortal(
        <ol className="flex items-center gap-2 text-sm">
          {crumbs.map((crumb, index) => (
            <li key={`${crumb.label}-${index}`}>
              {crumb.to && index < crumbs.length - 1
                ? <Link className="text-[#6b6b6b] hover:text-[#171717]" to={crumb.to}>{crumb.label}</Link>
                : <span aria-current={index === crumbs.length - 1 ? "page" : undefined} className={index === crumbs.length - 1 ? "font-medium" : "text-[#6b6b6b]"}>{crumb.label}</span>}
            </li>
          ))}
        </ol>,
        slots.breadcrumbs
      )}
      {slots.actions && actions && createPortal(actions, slots.actions)}
    </>
  );
}

/** Page title block shared by the new view's collection pages. */
export function PageHeading({ title, description, actions }: { title: string; description: ReactNode; actions?: ReactNode }) {
  return (
    // Actions move below the title only when the two cannot share a row (narrow viewports).
    <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
      <div className="flex min-w-0 flex-[1_1_320px] flex-col gap-1">
        <acorn-heading size="2xl"><h1 className="tracking-[-0.02em]">{title}</h1></acorn-heading>
        <p className="text-sm text-[#6b6b6b]">{description}</p>
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function ErrorAlert({ message }: { message: string }) {
  return (
    <acorn-inline-alert tone="critical">
      <div data-acorn-inline-alert-message><p>{message}</p></div>
    </acorn-inline-alert>
  );
}

/** The native `<select>` inside an Acorn select: any leading `children` options, then one option per entry. */
export function SelectControl({ options, children, ...select }: { options: Array<{ value: string; label: string }> } & SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select data-acorn-select-control {...select}>
      {children}
      {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  );
}

/** Acorn search box; the input's own attributes (label, value, handlers) pass straight through. */
export function SearchField({ className, ...input }: { className?: string } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <acorn-search-input class={className} iconScope={acornIconScope}>
      <acorn-input size="sm">
        <input type="text" role="searchbox" {...input} />
      </acorn-input>
    </acorn-search-input>
  );
}

/** Runs an action and reports its failure through `setError` instead of throwing. */
export async function reportFailure(work: () => Promise<unknown>, setError: (message: string) => void) {
  try {
    await work();
  } catch (err) {
    setError(errorMessage(err));
  }
}

/** Flags `setBusy` while an action runs and reports its failure through `setError`. */
export async function runBusy(setBusy: (busy: boolean) => void, setError: (message: string) => void, work: () => Promise<unknown>) {
  setBusy(true);
  await reportFailure(work, setError);
  setBusy(false);
}

/* ----------------------------------------------------------------------------------------------
 * Controls shared by Settings and the design rule pages
 * -------------------------------------------------------------------------------------------- */

export const secondaryText = "text-[#6b6b6b]";

/** The trailing chevron of a table row that opens a detail page. */
export const RowChevron = () => <ChevronRight aria-hidden="true" className="ml-auto h-4 w-4 text-[#6b6b6b]" />;
export const disabledText = "text-[#9e9e9e]";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "destructive" | "link";

export function AcornButton({ id, children, variant = "secondary", size = "sm", disabled, loading, type = "button", form, label, icon, onClick }: {
  id?: string;
  children?: ReactNode;
  variant?: ButtonVariant;
  size?: "xs" | "sm" | "md" | "lg" | "icon-sm";
  disabled?: boolean;
  loading?: boolean;
  type?: "button" | "submit";
  /** The id of the form a submit button belongs to. */
  form?: string;
  /** Accessible name, required for icon-only buttons. */
  label?: string;
  icon?: ReactNode;
  onClick?: () => void;
}) {
  const leading = icon ? <span aria-hidden="true" data-acorn-button-icon="start">{icon}</span> : null;
  const title = size === "icon-sm" ? label : undefined;
  return (
    <acorn-button variant={variant} size={size} loading={Boolean(loading)}>
      <button id={id} type={type} form={form} aria-label={label} title={title} disabled={disabled || loading} onClick={onClick}>{leading}{children}</button>
    </acorn-button>
  );
}

export function StatusBadge({ tone, label }: { tone: BadgeTone; label: string }) {
  return (
    <acorn-badge variant="dot" tone={tone}>
      <span data-acorn-badge-label>{label}</span>
    </acorn-badge>
  );
}

/** A neutral or toned Acorn badge without a status dot. */
export const Tag = ({ tone = "neutral", children }: { tone?: BadgeTone; children: ReactNode }) => <acorn-badge tone={tone}><span data-acorn-badge-label>{children}</span></acorn-badge>;

/** A compact Acorn select for filter bars; an option with value "" ("All …") clears the filter. */
export function FilterSelect({ label, value, options, onChange }: { label: string; value: string; options: Array<{ value: string; label: string }>; onChange: (value: string) => void }) {
  // Acorn names its trigger from label elements or aria-labelledby, not aria-label.
  const labelId = useId();
  return (
    <>
    <span id={labelId} className="sr-only">{label}</span>
    <acorn-select size="sm" fitContent controlled value={value || null} onselect-change-request={(event: Event) => {
      const next = (event as CustomEvent<{ value: string | null }>).detail.value ?? "";
      if (next !== value) onChange(next);
    }}>
      <SelectControl aria-labelledby={labelId} options={options} />
    </acorn-select>
    </>
  );
}

/** Page footer row: a summary on the left and cursor navigation on the right. */
export function Pager({ summary, label, first, next }: { summary: ReactNode; label: string; first?: () => void; next?: () => void }) {
  return (
    <nav aria-label={label} className="flex min-h-8 flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <span className={`text-[13px] leading-[18px] ${secondaryText}`}>{summary}</span>
      <div className="flex flex-wrap gap-2">
        {first && <AcornButton onClick={first}>First page</AcornButton>}
        {next && <AcornButton onClick={next} icon={<ArrowRight className="h-3.5 w-3.5" />}>Next page</AcornButton>}
      </div>
    </nav>
  );
}

export function WarningAlert({ children }: { children: ReactNode }) {
  return (
    <acorn-inline-alert tone="warning">
      <div data-acorn-inline-alert-message><p>{children}</p></div>
    </acorn-inline-alert>
  );
}

/** An inline alert with an optional bold lead-in and trailing actions. */
export function Callout({ tone, title, children, actions }: { tone: "neutral" | "warning" | "critical"; title?: string; children?: ReactNode; actions?: ReactNode }) {
  const lead = title ? <p><strong>{title}</strong></p> : null;
  // Acorn InlineAlert carries warnings and failures; neutral information uses the new view's quiet blue surface.
  const trailing = actions ? <span className="flex shrink-0 gap-2">{actions}</span> : null;
  if (tone === "neutral") return <section role="status" className="bugspray-next-info"><div className="min-w-0">{lead}{children}</div>{trailing}</section>;
  return (
    <acorn-inline-alert tone={tone} announcement="polite" class="bugspray-next-callout">
      <div data-acorn-inline-alert-message>{lead}{children}</div>
      {actions ? <div data-acorn-inline-alert-actions>{actions}</div> : null}
    </acorn-inline-alert>
  );
}

/** Label/description on the left, control on the right — the row layout used throughout the design. */
export function SettingRow({ id, label, description, disabled, wide = true, children }: {
  id: string;
  label: string;
  description?: ReactNode;
  disabled?: boolean;
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-6">
      <div className="flex min-w-0 flex-col gap-0.5">
        <label id={`${id}-label`} htmlFor={id} className={`text-sm font-medium leading-5 ${disabled ? disabledText : ""}`}>{label}</label>
        {description && <span id={`${id}-help`} className={`text-[13px] leading-[18px] ${disabled ? disabledText : secondaryText}`}>{description}</span>}
      </div>
      <div className={wide ? "w-[260px] shrink-0" : "flex shrink-0"}>{children}</div>
    </div>
  );
}

export type MenuOption = { value: string; label: string; destructive?: boolean };

/** An icon-only overflow trigger opening an Acorn menu; the chosen option's value is reported to `onChoose`. */
export function OverflowMenu({ label, options, onChoose }: { label: string; options: MenuOption[]; onChoose: (value: string) => void }) {
  return (
    <acorn-menu label={label} onmenu-select={(event: Event) => onChoose((event as CustomEvent<{ value: string }>).detail.value)}>
      <acorn-button variant="ghost" size="icon-sm">
        <button type="button" data-acorn-menu-trigger="" aria-label={label} title={label}><MoreHorizontal aria-hidden="true" className="h-4 w-4" /></button>
      </acorn-button>
      <div data-acorn-menu-content>{options.map(({ value, label: text, destructive }) => <acorn-menu-item key={value} value={value} destructive={Boolean(destructive)}>{text}</acorn-menu-item>)}</div>
    </acorn-menu>
  );
}

export type TableColumn = { label: ReactNode; width?: string; end?: boolean; hidden?: boolean };

/** The new view's bordered management table; cell geometry lives in next.css under `.bugspray-next-table`. */
export function ManagementTable({ caption, columns, busy, minWidth, children }: { caption: string; columns: TableColumn[]; busy?: boolean; minWidth?: string; children: ReactNode }) {
  const headings = columns.map((column, index) => (
    <th key={index} scope="col" data-end={column.end || undefined}>{column.hidden ? <span className="sr-only">{column.label}</span> : column.label}</th>
  ));
  return (
    <div className="bugspray-next-table">
      <acorn-table variant="management">
        <table aria-busy={busy || undefined} style={minWidth ? { minWidth } : undefined}>
          <caption className="sr-only">{caption}</caption>
          <colgroup>{columns.map((column, index) => <col key={index} style={column.width ? { width: column.width } : undefined} />)}</colgroup>
          <thead><tr>{headings}</tr></thead>
          <tbody>{children}</tbody>
        </table></acorn-table></div>
  );
}

/** Loads data for the current dependencies, aborting the previous read; `retry()` reads again. Earlier data stays while reloading. */
export function useLoad<T>(load: (signal: AbortSignal) => Promise<T>, deps: DependencyList) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const settle = async () => {
      try {
        const value = await load(controller.signal);
        if (!controller.signal.aborted) setData(() => value);
      } catch (failure) {
        if (!controller.signal.aborted) setError(errorMessage(failure));
      }
    };
    setError("");
    void settle();
    return () => controller.abort();
    // The caller's dependencies decide when to read again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, attempt]);
  return { data, error, retry: () => setAttempt((n) => n + 1) };
}

/* ----------------------------------------------------------------------------------------------
 * Modal tasks
 * -------------------------------------------------------------------------------------------- */

type TaskFrame = {
  title: string;
  description?: ReactNode;
  /** 540px forms by default; 860px for wide editors (catalog contract). */
  size?: "default" | "wide";
  busy: boolean;
  onClose: () => void;
};

/**
 * A modal task mounted only while open. Acorn traps focus, closes on Escape and returns focus to the opener;
 * close requests are ignored while `busy` so a pending save is never abandoned.
 */
export function ModalTask({ title, description, size = "default", busy, onClose, footer, children }: TaskFrame & { footer: ReactNode; children: ReactNode }) {
  // Acorn reports a close while React removes the dialog; requests after unmount are not the user's.
  const unmounted = useRef(false);
  useEffect(() => {
    unmounted.current = false;
    return () => { unmounted.current = true; };
  }, []);
  const onOpenChange = (event: Event) => {
    const wantsOpen = (event as CustomEvent<{ open: boolean }>).detail.open;
    if (!wantsOpen && !busy && !unmounted.current) onClose();
  };
  return (
    <acorn-dialog class={`bugspray-next-dialog bugspray-next-dialog-${size}`} controlled={true} open={true} ondialog-open-change={onOpenChange}>
      <section data-acorn-dialog-content>
        <header>
          <div className="flex items-center justify-between gap-2">
            <h2 data-acorn-dialog-title>{title}</h2>
            <acorn-button variant="ghost" size="icon-sm">
              <button type="button" data-acorn-dialog-close="" aria-label={`Close ${title.toLowerCase()}`} title="Close" disabled={busy}><X aria-hidden="true" className="h-4 w-4" /></button>
            </acorn-button>
          </div>
          {description ? <div data-acorn-dialog-description className={`text-[13px] leading-[18px] ${secondaryText}`}>{description}</div> : null}
        </header>
        <div data-acorn-dialog-body className="flex flex-col gap-4">{children}</div><footer>{footer}</footer>
      </section></acorn-dialog>
  );
}

type SubmissionView = { busy: boolean; error: string; conflict: boolean };

/**
 * A modal task whose body is one form submitted by the footer's primary action. It shows the submission's error,
 * and, after a version conflict, a notice whose action reloads the saved record while the draft is kept.
 */
export function ModalForm({ submission, submitLabel, submitVariant = "primary", blocked, note, conflict, onSubmit, children, ...frame }: Omit<TaskFrame, "busy"> & {
  submission: SubmissionView;
  submitLabel: string;
  submitVariant?: ButtonVariant;
  /** Disables submitting for a reason other than a pending conflict. */
  blocked?: boolean;
  note?: ReactNode;
  conflict?: { noun: string; message: string; onReload: () => void };
  /** May be async: the submission reports its own failures. */
  onSubmit: () => void | Promise<unknown>;
  children: ReactNode;
}) {
  const id = useId();
  const { busy } = submission;
  const actions = (
    <>
      <p className={`mr-auto text-[13px] leading-[18px] ${secondaryText}`}>{note}</p>
      <AcornButton disabled={busy} onClick={frame.onClose}>Cancel</AcornButton>
      <AcornButton variant={submitVariant} type="submit" form={id} loading={busy} disabled={blocked || submission.conflict}>{submitLabel}</AcornButton>
    </>
  );
  return (
    <ModalTask {...frame} busy={busy} footer={actions}>
      {submission.error ? <ErrorAlert message={submission.error} /> : null}
      {conflict && submission.conflict ? (
        <Callout tone="warning" title={`This ${conflict.noun} changed.`} actions={<AcornButton disabled={busy} onClick={conflict.onReload}>{`Reload saved ${conflict.noun}`}</AcornButton>}>
          <p>{conflict.message}</p>
        </Callout>
      ) : null}
      <acorn-form layout="vertical" controlSize="sm">
        <form id={id} noValidate aria-label={frame.title} className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void onSubmit(); }}>{children}</form>
      </acorn-form>
    </ModalTask>
  );
}

/** The latest saved record, shown read-only beside a preserved draft after a conflict reload. */
export function SavedSnapshot({ label, heading, children }: { label: string; heading: string; children: ReactNode }) {
  return (
    <section aria-label={label} className="flex flex-col gap-1 rounded-lg border border-[#e5e5e5] bg-[#fafafa] p-3 text-[13px] leading-[18px]">
      <p className="font-medium">{heading}</p>
      {children}
      <p className={secondaryText}>Your draft below is unchanged.</p>
    </section>
  );
}

type FieldShape = { id: string; label: ReactNode; help?: ReactNode; error?: string };

/**
 * Every form field shares one shape so fields in a row line up: label, control, then help or error below.
 * The note is the control's description, and an error replaces the help while it applies.
 */
function FieldFrame({ id, label, help, error, children }: FieldShape & { children: ReactNode }) {
  const note = error || help;
  return (
    <div className="bugspray-next-field">
      <label className="text-sm font-medium leading-5" htmlFor={id}>{label}</label>
      {children}
      {note ? <div id={`${id}-note`} role={error ? "alert" : undefined} className={`text-xs leading-4 ${error ? "text-red-700" : secondaryText}`}>{note}</div> : null}
    </div>
  );
}

/** A labelled Acorn text input or text area, with help or error text below it. */
export function FormText({ id, label, help, error, value, onChange, rows, mono, ...input }: FieldShape & {
  value: string;
  onChange: (value: string) => void;
  /** Renders a text area with this many rows. */
  rows?: number;
  mono?: boolean;
} & Pick<InputHTMLAttributes<HTMLInputElement>, "placeholder" | "maxLength" | "disabled" | "readOnly" | "required" | "type" | "min" | "max" | "step" | "inputMode">) {
  const shared = {
    id,
    value,
    placeholder: input.placeholder,
    maxLength: input.maxLength,
    disabled: input.disabled,
    readOnly: input.readOnly,
    required: input.required,
    "aria-invalid": error ? true : undefined,
    "aria-describedby": error || help ? `${id}-note` : undefined,
    className: mono ? "bugspray-next-mono" : undefined
  };
  return (
    <FieldFrame id={id} label={label} help={help} error={error}>
      {rows
        ? <acorn-textarea class="block" size="sm"><textarea {...shared} rows={rows} onChange={(event) => onChange(event.target.value)} /></acorn-textarea>
        : <acorn-input class="block" size="sm"><input {...shared} type={input.type ?? "text"} min={input.min} max={input.max} step={input.step} inputMode={input.inputMode} onChange={(event) => onChange(event.target.value)} /></acorn-input>}
    </FieldFrame>
  );
}

/** A labelled, app-controlled Acorn Select inside a form, with help or error text below it. */
export function FormSelect({ id, label, help, error, value, options, onChange, disabled }: FieldShape & {
  value: string;
  options: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <FieldFrame id={id} label={label} help={help} error={error}>
      <acorn-select class="block w-full" size="sm" controlled={true} value={value || null} onselect-change-request={(event: Event) => {
        const next = (event as CustomEvent<{ value: string | null }>).detail.value;
        if (next !== null) onChange(next);
      }}>
        <SelectControl id={id} disabled={disabled} aria-invalid={error ? true : undefined} aria-describedby={error || help ? `${id}-note` : undefined} options={options} />
      </acorn-select>
    </FieldFrame>
  );
}

/** A small labelled Acorn checkbox. */
export function FormCheckbox({ label, checked, onChange, disabled }: { label: string; checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean }) {
  return (
    <acorn-checkbox size="sm">
      <label className="text-[13px] leading-4"><input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />{label}</label>
    </acorn-checkbox>
  );
}

export type FieldErrors = Record<string, string[]>;

/**
 * Client-side field errors merged over the server's (which stay the source of truth once a save is attempted).
 * `accept(errors)` records them and focuses the first invalid field, returning whether the form may be sent.
 */
export function useFieldErrors(fieldId: (key: string) => string, server: FieldErrors) {
  const [local, setLocal] = useState<FieldErrors>({});
  const fields: FieldErrors = { ...server, ...local };
  function accept(errors: FieldErrors) {
    setLocal(errors);
    const first = Object.keys(errors)[0];
    if (first) document.getElementById(fieldId(first))?.focus();
    return first === undefined;
  }
  /** Drops a field's client-side error once the user has corrected it. */
  const clear = (key: string) => setLocal((current) => { const { [key]: _, ...rest } = current; return rest; });
  return { fields, accept, clear, message: (key: string) => fields[key]?.join(" ") };
}

/**
 * Submission state for one mutating task: the idempotency key is reused while the submitted content is unchanged,
 * so retrying an ambiguous failure replays instead of duplicating; a 409 `version_conflict` sets `conflict`
 * and keeps the draft until `reload()` has fetched the saved record again.
 */
export function useSubmission(failure: string) {
  const request = useRef<Parameters<typeof requestIdFor>[0]["current"]>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [conflict, setConflict] = useState(false);

  async function submit<T>(content: unknown, send: (requestId: string) => Promise<T>): Promise<T | undefined> {
    if (pending.current) return undefined;
    const requestId = requestIdFor(request, JSON.stringify(content));
    pending.current = true;
    setBusy(true);
    setError("");
    setFieldErrors({});
    try {
      return await send(requestId);
    } catch (err) {
      const known = err instanceof ApiError ? err : null;
      setError(known && known.status < 500 ? known.message : `${failure} Your draft is preserved. Try again.`);
      if (known?.response.fieldErrors) setFieldErrors(known.response.fieldErrors);
      if (isVersionConflict(err)) setConflict(true);
      return undefined;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  /** Re-reads the saved record after a conflict; on success the conflict clears and the next save uses a fresh request ID. */
  async function reload(read: () => Promise<void>) {
    setBusy(true);
    try {
      await read();
      request.current = null;
      setConflict(false);
      setError("");
    } catch (failure) {
      setError(errorMessage(failure));
    }
    setBusy(false);
  }

  return { submit, reload, busy, error, fieldErrors, conflict };
}
