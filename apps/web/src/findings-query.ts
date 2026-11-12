import type { Finding, FindingListResponse, FindingStatus, ReproOutcome } from "@shared/types";
import { findingSeverityBucket } from "@shared/severity";
import { api } from "./api";
import { findingStatuses } from "./finding-status";

export type FindingSortField = "status" | "severity" | "title" | "createdAt" | "updatedAt" | "lastResult" | "lastRepro";
export type SortDirection = "asc" | "desc";
export type ReproState = ReproOutcome | "queued" | "starting" | "running" | "not_run" | "no_test";

export const sideSortOptions: Array<{ value: string; label: string; sort: FindingSortField; direction: SortDirection }> = [
  { value: "newest", label: "Newest", sort: "createdAt", direction: "desc" },
  { value: "oldest", label: "Oldest", sort: "createdAt", direction: "asc" },
  { value: "severity_desc", label: "Severity high to low", sort: "severity", direction: "desc" },
  { value: "severity_asc", label: "Severity low to high", sort: "severity", direction: "asc" },
  { value: "status", label: "Status", sort: "status", direction: "asc" }
];
const findingSortFields: FindingSortField[] = ["status", "severity", "title", "createdAt", "updatedAt", "lastResult", "lastRepro"];

const reproStateLabels: Record<ReproState, string> = {
  reproduced: "Still failing",
  not_reproduced: "Passed",
  inconclusive: "Inconclusive",
  failed_to_run: "Failed to run",
  cancelled: "Cancelled",
  queued: "Queued",
  starting: "Starting",
  running: "Running",
  not_run: "Not run",
  no_test: "No test attached"
};

export function reproStateLabel(state: ReproState) {
  return reproStateLabels[state];
}

const lastReproFilterStates: ReproState[] = ["reproduced", "not_reproduced", "inconclusive", "failed_to_run", "cancelled", "queued", "running", "not_run", "no_test"];
export const lastReproFilterOptions = [
  { value: "", label: "All last repro" },
  ...lastReproFilterStates.map((state) => ({ value: state, label: reproStateLabels[state] }))
];

/** Returns the server sort requested by a findings-table header click. */
export function nextFindingsSort(field: FindingSortField, currentField: FindingSortField, currentDirection: SortDirection): { field: FindingSortField; direction: SortDirection } {
  const direction = field === currentField
    ? currentDirection === "asc" ? "desc" : "asc"
    : field === "createdAt" || field === "updatedAt" || field === "severity" || field === "lastRepro" ? "desc" : "asc";
  return { field, direction };
}

/** Updates the sort while preserving the finding list's other URL filters. */
export function writeFindingsSort(params: URLSearchParams, { field, direction }: { field: FindingSortField; direction: SortDirection }) {
  params.set("sort", field);
  params.set("direction", direction);
}

export function sideFindingsParams(sortMode: string, page: number, filters: { q?: string; status?: string } = {}) {
  const option = sideSortOptions.find(({ value }) => value === sortMode) || sideSortOptions[0];
  const params = new URLSearchParams({ sort: option.sort, direction: option.direction, page: String(page) });
  if (filters.q) params.set("q", filters.q);
  if (filters.status) params.set("status", filters.status);
  return params;
}

function readUrlTags(params: URLSearchParams, name: string) {
  const seen = new Set<string>();
  return params.getAll(name).flatMap((value) => {
    const tag = value.trim();
    const key = tag.toLowerCase();
    if (!tag || tag.length > 32 || /[\u0000-\u001f\u007f]/.test(tag) || seen.has(key) || seen.size === 50) return [];
    seen.add(key);
    return tag;
  });
}

export function writeUrlTags(params: URLSearchParams, name: string, tags: string[]) {
  params.delete(name);
  tags.forEach((tag) => params.append(name, tag));
}

export function readFindingsQuery(searchParams: URLSearchParams) {
  const requestedSort = searchParams.get("sort");
  const sortField = findingSortFields.includes(requestedSort as FindingSortField) ? requestedSort as FindingSortField : "createdAt";
  const sortDirection: SortDirection = searchParams.get("direction") === "asc" ? "asc" : "desc";
  const requestedStatus = searchParams.get("status");
  const status = findingStatuses.includes(requestedStatus as FindingStatus) ? requestedStatus! : "";
  const requestedSeverity = searchParams.get("severity");
  const severityFilter = findingSeverityBucket(requestedSeverity || "")?.level || "";
  const q = searchParams.get("q") || "";
  const includedTags = readUrlTags(searchParams, "includeTag");
  const excludedTags = readUrlTags(searchParams, "excludeTag");
  const requestedLastRepro = searchParams.get("lastRepro");
  const lastRepro = lastReproFilterOptions.some(({ value }) => value === requestedLastRepro) ? requestedLastRepro! : "";
  const requestedPage = Number(searchParams.get("page"));
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const canonicalParams = new URLSearchParams();
  if (sortField !== "createdAt") canonicalParams.set("sort", sortField);
  if (sortDirection !== "desc") canonicalParams.set("direction", sortDirection);
  if (status) canonicalParams.set("status", status);
  if (severityFilter) canonicalParams.set("severity", severityFilter);
  includedTags.forEach((tag) => canonicalParams.append("includeTag", tag));
  excludedTags.forEach((tag) => canonicalParams.append("excludeTag", tag));
  if (lastRepro) canonicalParams.set("lastRepro", lastRepro);
  if (q) canonicalParams.set("q", q);
  if (page !== 1) canonicalParams.set("page", String(page));
  return { sortField, sortDirection, status, severityFilter, q, includedTags, excludedTags, lastRepro, page, canonicalParams };
}

/** Copies the current URL query, applies an edit, and hands back the edited copy. */
export function editedSearchParams(current: URLSearchParams, update: (params: URLSearchParams) => void) {
  const next = new URLSearchParams(current);
  update(next);
  return next;
}

type FindingsListFilters = {
  sort: string;
  direction: SortDirection;
  page: number;
  status?: string;
  severityLevel?: string;
  includedTags?: string[];
  excludedTags?: string[];
  lastRepro?: string;
  q?: string;
};

/** Builds the GET /api/findings query for a filtered, sorted page of findings. */
export function findingsListParams(filters: FindingsListFilters) {
  const params = new URLSearchParams();
  params.set("sort", filters.sort);
  params.set("direction", filters.direction);
  if (filters.status) params.set("status", filters.status);
  if (filters.severityLevel) params.set("severityLevel", filters.severityLevel);
  filters.includedTags?.forEach((tag) => params.append("includeTag", tag));
  filters.excludedTags?.forEach((tag) => params.append("excludeTag", tag));
  if (filters.lastRepro) params.set("lastRepro", filters.lastRepro);
  if (filters.q?.trim()) params.set("q", filters.q.trim());
  params.set("page", String(filters.page));
  return params;
}

export function fetchFindings(params: URLSearchParams | Record<string, string>) {
  return api<FindingListResponse>(`/api/findings?${new URLSearchParams(params).toString()}`);
}

/** Merges a further page into the loaded findings; a finding seen twice keeps its first position and its latest data. */
export function mergeFindingPages(current: Finding[], page: Finding[], append: boolean) {
  return append ? [...new Map([...current, ...page].map((finding) => [finding.id, finding])).values()] : page;
}
