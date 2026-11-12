import { createIconScope } from "@esconsulting-io/acorn-ui-core";
import searchInputIcons from "@esconsulting-io/acorn-ui-elements/search-input-icons.svg?url&no-inline";
import type { FindingStatus, ReproOutcome } from "@shared/types";
import { findingSeverityLevel, type FindingSeverityLevel } from "@shared/severity";
import { createContext, useContext, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { errorMessage } from "../api";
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
    <div className="flex items-end justify-between gap-6">
      <div className="flex min-w-0 flex-col gap-1">
        <acorn-heading size="2xl"><h1 className="tracking-[-0.02em]">{title}</h1></acorn-heading>
        <p className="text-sm text-[#6b6b6b]">{description}</p>
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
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
