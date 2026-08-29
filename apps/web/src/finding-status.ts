import type { FindingStatus } from "@shared/types";

export const findingStatuses = ["needs_review", "open", "in_progress", "fixed", "dismissed", "duplicate"] as const satisfies readonly FindingStatus[];

const labels: Record<FindingStatus, string> = {
  needs_review: "Untriaged",
  open: "Open",
  in_progress: "In progress",
  fixed: "Fixed",
  dismissed: "False positive",
  duplicate: "Duplicate"
};

const classes: Record<FindingStatus, string> = {
  needs_review: "!border-amber-200 !bg-amber-50 !text-amber-800",
  open: "!border-red-200 !bg-red-50 !text-red-800",
  in_progress: "!border-blue-200 !bg-blue-50 !text-blue-800",
  fixed: "!border-emerald-200 !bg-emerald-50 !text-emerald-800",
  dismissed: "!border-violet-200 !bg-violet-50 !text-violet-800",
  duplicate: "!border-sky-200 !bg-sky-50 !text-sky-800"
};

export function statusLabel(status: FindingStatus) {
  return labels[status];
}

export function statusColor(status: FindingStatus) {
  return classes[status];
}

export function findingStatusPresentation(value: string | null) {
  if (!value || !findingStatuses.includes(value as FindingStatus)) {
    return {
      label: value || "Unassigned",
      classes: "border-slate-200 bg-slate-50 text-slate-700"
    };
  }
  const status = value as FindingStatus;
  return {
    label: statusLabel(status),
    classes: statusColor(status)
  };
}
