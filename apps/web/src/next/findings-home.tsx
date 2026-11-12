import type { Finding, FindingListResponse, FindingStatus, Settings } from "@shared/types";
import { findingPath } from "@shared/findings";
import { FINDING_SEVERITY_BUCKETS, findingSeverityBucket } from "@shared/severity";
import { MoreHorizontal, Play, Plus, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { api } from "../api";
import { runBulkAction, type BulkActionResult } from "../bulk-findings";
import { findingStatuses, statusLabel } from "../finding-status";
import { editedSearchParams, fetchFindings, findingsListParams, lastReproFilterOptions, nextFindingsSort, writeFindingsSort, type FindingSortField } from "../findings-query";
import { loadLatest } from "../request-guards";
import {
  ErrorAlert,
  FindingStatusBadge,
  formatRelativeTime,
  nextPathFor,
  reportFailure,
  reproPresentation,
  runBusy,
  SearchField,
  SelectControl,
  SeverityBadge,
  ShellHeader
} from "./shared";

// ---------------------------------------------------------------------------------------------
// URL query: the same parameter names as the classic dashboard so links work in both views.
// ---------------------------------------------------------------------------------------------

type SortField = FindingSortField;
type SortDirection = "asc" | "desc";

const sortOptions: Array<{ value: string; label: string; sort: SortField; direction: SortDirection }> = [
  { value: "newest", label: "Newest first", sort: "createdAt", direction: "desc" },
  { value: "oldest", label: "Oldest first", sort: "createdAt", direction: "asc" },
  { value: "updated", label: "Recently updated", sort: "updatedAt", direction: "desc" },
  { value: "severity", label: "Highest severity", sort: "severity", direction: "desc" },
  { value: "repro", label: "Latest repro", sort: "lastRepro", direction: "desc" },
  { value: "title", label: "Title A–Z", sort: "title", direction: "asc" },
  { value: "title_desc", label: "Title Z–A", sort: "title", direction: "desc" },
  { value: "status", label: "Status ascending", sort: "status", direction: "asc" },
  { value: "status_desc", label: "Status descending", sort: "status", direction: "desc" },
  { value: "severity_asc", label: "Lowest severity", sort: "severity", direction: "asc" },
  { value: "updated_asc", label: "Least recently updated", sort: "updatedAt", direction: "asc" },
  { value: "repro_asc", label: "Oldest repro", sort: "lastRepro", direction: "asc" }
];

const lastReproLabels: Record<string, string> = Object.fromEntries(lastReproFilterOptions
  .filter(({ value }) => value && value !== "queued")
  .map(({ value, label }) => [value, label]));

/** Statuses that have their own tab; any other status filter shows as an active chip under "All findings". */
const tabStatuses = ["open", "in_progress", "fixed", "dismissed"] as const;
type TabValue = "all" | (typeof tabStatuses)[number];

function readQuery(params: URLSearchParams) {
  const requestedStatus = params.get("status");
  const status: FindingStatus | "" = (findingStatuses as readonly string[]).includes(requestedStatus || "") ? requestedStatus as FindingStatus : "";
  const severity = findingSeverityBucket(params.get("severity") || "")?.level || "";
  const requestedLastRepro = params.get("lastRepro") || "";
  const lastRepro = requestedLastRepro in lastReproLabels ? requestedLastRepro : "";
  const q = params.get("q") || "";
  const requestedPage = Number(params.get("page"));
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const sort = params.get("sort") || "createdAt";
  const direction = params.get("direction") === "asc" ? "asc" : "desc";
  const sortOption = sortOptions.find((option) => option.sort === sort && option.direction === direction) || sortOptions[0];
  return { status, severity, lastRepro, q, page, sortOption };
}

function canonicalParams(query: ReturnType<typeof readQuery>) {
  const params = new URLSearchParams();
  if (query.sortOption.sort !== "createdAt") params.set("sort", query.sortOption.sort);
  if (query.sortOption.direction !== "desc") params.set("direction", query.sortOption.direction);
  if (query.status) params.set("status", query.status);
  if (query.severity) params.set("severity", query.severity);
  if (query.lastRepro) params.set("lastRepro", query.lastRepro);
  if (query.q) params.set("q", query.q);
  if (query.page !== 1) params.set("page", String(query.page));
  return params;
}

// ---------------------------------------------------------------------------------------------
// Metrics: every figure is a server total from GET /api/findings?page=1 with the matching filter.
// ---------------------------------------------------------------------------------------------

type Counts = {
  all: number;
  open: number;
  openThisWeek: number;
  inProgress: number;
  dismissed: number;
  fixed: number;
};

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

async function countFindings(filters: Record<string, string>) {
  const data = await fetchFindings({ ...filters, page: "1" });
  return data.pagination?.total ?? data.findings.length;
}

async function loadCounts(): Promise<Counts> {
  const [all, open, inProgress, dismissed, fixed, openFindings] = await Promise.all([
    countFindings({}),
    countFindings({ status: "open" }),
    countFindings({ status: "in_progress" }),
    countFindings({ status: "dismissed" }),
    countFindings({ status: "fixed" }),
    // Unpaginated (server caps at 500): needed to count open findings reported in the last 7 days.
    fetchFindings({ status: "open", sort: "createdAt", direction: "desc" })
  ]);
  const weekAgo = Date.now() - WEEK_MS;
  const openThisWeek = openFindings.findings.filter((finding) => Date.parse(finding.createdAt) >= weekAgo).length;
  return { all, open, openThisWeek, inProgress, dismissed, fixed };
}

// ---------------------------------------------------------------------------------------------
// Presentation helpers
// ---------------------------------------------------------------------------------------------

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
const dateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

function formatReproTime(value: string) {
  const date = new Date(value);
  const today = new Date();
  const yesterday = new Date(today.getTime() - 86_400_000);
  const day = date.toDateString() === today.toDateString()
    ? "Today"
    : date.toDateString() === yesterday.toDateString() ? "Yesterday" : dateFormat.format(date);
  return `${day}, ${timeFormat.format(date)}`;
}

function lastReproCell(finding: Finding) {
  const running = finding.latestRunnerStatus && finding.latestRunnerStatus !== "finished";
  if (running) return { label: "Running", className: "font-medium text-[#1d4ed8]", detail: finding.latestReproAt ? `Started ${formatReproTime(finding.latestReproAt)}` : "Queued" };
  const presentation = reproPresentation(finding.latestOutcome, finding.hasReproScript ?? false);
  const detail = finding.latestReproAt
    ? formatReproTime(finding.latestReproAt)
    : finding.hasReproScript ? "Never run" : "No test attached";
  // "Not run" + "No test attached" mirrors the design's two-line treatment.
  const label = !finding.latestOutcome ? "Not run" : presentation.label;
  return { label, className: presentation.className, detail };
}

function nextFindingPath(finding: Finding) {
  return nextPathFor(findingPath(finding.publicNumber));
}

function ignoreRowClick(event: MouseEvent) {
  const target = event.target as HTMLElement;
  return Boolean(target.closest("a, button, input, label, acorn-menu, acorn-checkbox, [data-row-control]"));
}

// ---------------------------------------------------------------------------------------------
// Small composed controls
// ---------------------------------------------------------------------------------------------

function MetricTile({ label, value, detail, detailClassName = "text-[#6b6b6b]", to, actionLabel }: {
  label: string;
  value: number | null;
  detail?: string | null;
  detailClassName?: string;
  to: string;
  actionLabel: string;
}) {
  return (
    <acorn-metric-tile className="min-w-0 flex-1 basis-0">
      <acorn-metric>
        <dl>
          <dt>{label}</dt>
          <dd className="flex items-baseline gap-2">
            <span data-acorn-metric-value className="text-[#171717]"><bdi>{value ?? "–"}</bdi></span>
            {detail && <span className={`text-xs leading-4 ${detailClassName}`}>{detail}</span>}
          </dd>
        </dl>
      </acorn-metric>
      <Link slot="action" to={to} aria-disabled={value === null || undefined}>{actionLabel}</Link>
    </acorn-metric-tile>
  );
}

function FilterMenu({ label, options, onSelect }: { label: string; options: Array<{ value: string; label: string }>; onSelect: (value: string) => void }) {
  return (
    <acorn-menu label={`${label} filter`} onmenu-select={(event: Event) => onSelect((event as CustomEvent<{ value: string }>).detail.value)}>
      <button
        type="button"
        data-acorn-menu-trigger
        className="flex h-7 items-center gap-1.5 rounded-md border border-dashed border-[#d4d4d4] px-2.5 text-[13px] leading-4 text-[#6b6b6b] hover:bg-[#f4f4f5]"
      >
        <Plus aria-hidden="true" className="h-3 w-3" />
        {label}
      </button>
      <div data-acorn-menu-content>
        {options.map((option) => <acorn-menu-item key={option.value} value={option.value}>{option.label}</acorn-menu-item>)}
      </div>
    </acorn-menu>
  );
}

function ActiveChip({ children, onRemove, removeLabel }: { children: ReactNode; onRemove: () => void; removeLabel: string }) {
  return (
    <span className="flex h-7 items-center gap-1.5 rounded-md border border-[#d4d4d4] bg-[#f4f4f5] pl-2.5 pr-1.5 text-[13px] leading-4 text-[#171717]">
      {children}
      <button type="button" aria-label={removeLabel} onClick={onRemove} className="rounded text-[#6b6b6b] hover:text-[#171717]">
        <X aria-hidden="true" className="h-3 w-3" />
      </button>
    </span>
  );
}

function RowCheckbox({ label, checked, indeterminate = false, disabled = false, onChange }: {
  label: string;
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <acorn-checkbox size="sm">
      <label className="flex">
        <input
          type="checkbox"
          aria-label={label}
          checked={checked}
          disabled={disabled}
          ref={(input) => { if (input) input.indeterminate = indeterminate; }}
          onChange={(event) => onChange(event.target.checked)}
        />
      </label>
    </acorn-checkbox>
  );
}

function RowMenu({ finding, reproUnavailable, canContribute, onAction }: { finding: Finding; reproUnavailable: string | null; canContribute: boolean; onAction: (action: string, finding: Finding) => void }) {
  return (
    <acorn-menu label={`Actions for #${finding.publicNumber}`} onmenu-select={(event: Event) => onAction((event as CustomEvent<{ value: string }>).detail.value, finding)}>
      <acorn-button variant="ghost" size="icon-xs">
        <button type="button" data-acorn-menu-trigger aria-label={`Actions for ${finding.title}`}>
          <span data-acorn-button-icon="start" aria-hidden="true"><MoreHorizontal className="h-4 w-4 text-[#6b6b6b]" /></span>
        </button>
      </acorn-button>
      <div data-acorn-menu-content>
        <acorn-menu-item value="copy">Copy link</acorn-menu-item>
        <acorn-menu-item value="repro" disabled={!canContribute || Boolean(reproUnavailable)}>{reproUnavailable ? `Run repro (${reproUnavailable})` : "Run repro"}</acorn-menu-item>
        <hr />
        <acorn-menu-item value="archive" disabled={!canContribute} destructive>Archive finding</acorn-menu-item>
      </div>
    </acorn-menu>
  );
}

function reproUnavailableReason(finding: Finding, settings: Settings | null) {
  if (!settings) return "checking availability";
  if (!settings.reproExecutionAvailable) return "disabled for this deployment";
  if (!finding.hasReproScript) return "no test attached";
  if (finding.latestRunnerStatus && finding.latestRunnerStatus !== "finished") return "already running";
  return null;
}

// Scoped refinements that align Acorn's defaults with the Paper design for this screen.
// (Could move to next.css if other collection screens adopt the same treatment.)
const pageStyles = `
.findings-home acorn-metric-grid { border: 1px solid #e5e5e5; border-radius: 8px; }
.findings-home acorn-metric-tile[data-acorn-metric-tile-ready] { min-block-size: 0; padding: 16px; }
.findings-home acorn-metric[data-acorn-metric-ready] > dl { gap: 6px; }
.findings-home acorn-metric[data-acorn-metric-ready] > dl > dt { font-size: 13px; line-height: 18px; color: #6b6b6b; }
.findings-home acorn-metric[data-acorn-metric-ready] > dl > dd > span[data-acorn-metric-value] { display: inline; font-size: 24px; line-height: 32px; font-weight: 500; }
.findings-home-tabs > [data-acorn-tabs-list] { gap: 20px; padding: 0; border-block-end: 1px solid #e5e5e5; }
.findings-home-tabs > [data-acorn-tabs-indicator] { display: none; }
.findings-home-tabs > [data-acorn-tabs-list] > [data-acorn-tabs-tab] { min-block-size: 36px; padding: 0; border-radius: 0; border-block-end: 2px solid transparent; background: transparent; color: #6b6b6b; font-size: 14px; line-height: 18px; font-weight: 400; }
.findings-home-tabs > [data-acorn-tabs-list] > [aria-selected='true'] { background: transparent; color: #171717; font-weight: 500; border-block-end-color: #171717; border-radius: 0; }
.findings-home-tabs > [data-acorn-tabs-panels] { display: none; }
.findings-home acorn-filter-bar { --acorn-space-md: 8px; }
.findings-home-table { border: 1px solid #e5e5e5; border-radius: 8px; overflow: clip; }
.findings-home-table table { border-collapse: collapse; }
.findings-home-table :is(th, td) { padding: 0; white-space: nowrap; vertical-align: middle; }
.findings-home-table thead :is(th, td) { block-size: 36px; font-size: 13px; line-height: 16px; font-weight: 500; color: #6b6b6b; border-block-end: 1px solid #e5e5e5; }
.findings-home-table tbody :is(th, td) { block-size: 56px; font-size: 13px; line-height: 16px; border-block-end: 1px solid #e5e5e5; }
.findings-home-table tbody tr:last-child :is(th, td) { border-block-end: 0; }
.findings-home-table tbody tr:hover :is(th, td) { background: #fafafa; }
.findings-home-table tr > :first-child { padding-inline-start: 12px; }
.findings-home-table tr > :last-child { padding-inline-end: 12px; }
.findings-home-table tr > :nth-child(2) { padding-inline-end: 16px; }
.findings-home-table acorn-checkbox label { padding: 0; min-block-size: 0; background: transparent; border-radius: 0; }
`;

// ---------------------------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------------------------

type Pagination = NonNullable<FindingListResponse["pagination"]>;

export function FindingsHomePage({ canContribute }: { canContribute: boolean }) {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const query = readQuery(searchParams);
  const { status, severity, lastRepro, q, page, sortOption } = query;
  const listKey = canonicalParams({ ...query }).toString();

  const [findings, setFindings] = useState<Finding[]>([]);
  const [pagination, setPagination] = useState<Pagination>({ page, pageSize: 50, total: 0, totalPages: 1 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [counts, setCounts] = useState<Counts | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [selecting, setSelecting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [bulkResult, setBulkResult] = useState<(BulkActionResult & { label: string }) | null>(null);
  const [searchDraft, setSearchDraft] = useState(q);
  const loadRequest = useRef(0);

  const updateQuery = useCallback((update: (params: URLSearchParams) => void, resetPage = true) => {
    setSelected(new Set());
    setSearchParams((current) => canonicalParams(readQuery(editedSearchParams(current, (params) => {
      update(params);
      if (resetPage) params.delete("page");
    }))), { replace: true });
  }, [setSearchParams]);

  const setParam = useCallback((name: string, value: string) => {
    updateQuery((params) => value ? params.set(name, value) : params.delete(name));
  }, [updateQuery]);

  const loadFindings = useCallback(async () => {
    setError("");
    const params = findingsListParams({ sort: sortOption.sort, direction: sortOption.direction, status, severityLevel: severity, lastRepro, q, page });
    await loadLatest(loadRequest, { setLoading, setError }, () => fetchFindings(params), (data) => {
      setFindings(data.findings);
      if (data.pagination) {
        setPagination(data.pagination);
        // The server clamps out-of-range pages; keep the URL in step with what is shown.
        if (data.pagination.page !== page) updateQuery((next) => next.set("page", String(data.pagination!.page)), false);
      }
    });
  // listKey captures every query input.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listKey]);

  function refreshCounts() {
    void loadCounts().then(setCounts).catch(() => setCounts(null));
  }

  useEffect(() => { void loadFindings(); }, [loadFindings]);
  useEffect(() => {
    refreshCounts();
    void api<Settings>("/api/settings").then(setSettings).catch(() => setSettings(null));
  }, []);

  // Keep the search box in step with back/forward navigation, and debounce typing into the URL.
  useEffect(() => { setSearchDraft(q); }, [q]);
  useEffect(() => {
    if (searchDraft.trim() === q.trim()) return;
    const timer = window.setTimeout(() => setParam("q", searchDraft.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [searchDraft, q, setParam]);

  async function refreshAfterMutation() {
    await loadFindings();
    refreshCounts();
  }

  async function mutate(request: () => Promise<unknown>) {
    await reportFailure(async () => {
      await request();
      await refreshAfterMutation();
    }, setError);
  }

  async function handleRowAction(action: string, finding: Finding) {
    const path = nextFindingPath(finding);
    if (action === "copy") await reportFailure(() => navigator.clipboard.writeText(new URL(path, window.location.origin).toString()), setError);
    else if (action === "repro") await mutate(() => api(`/api/findings/${finding.id}/repro`, { method: "POST" }));
    else if (action === "archive") {
      if (!window.confirm(`Archive "${finding.title}"? It will be hidden from findings.`)) return;
      await mutate(() => api(`/api/findings/${finding.id}`, { method: "DELETE" }));
    }
  }

  const selectedFindings = findings.filter((finding) => selected.has(finding.id));
  const reproEligible = selectedFindings.filter((finding) => !reproUnavailableReason(finding, settings));

  async function archiveSelected() {
    if (!selectedFindings.length || !window.confirm(`Archive ${selectedFindings.length} selected findings? They will be hidden from findings.`)) return;
    setBulkResult(null);
    await runBusy(setBusy, setError, async () => {
      const result = await runBulkAction(selectedFindings, () => null, (finding) => api(`/api/findings/${finding.id}`, { method: "DELETE" }));
      setBulkResult({ label: "Findings archived", ...result });
      setSelected(new Set(result.failed.map(({ id }) => id)));
      await refreshAfterMutation();
    });
  }

  function sortHeader(field: SortField, label: string) {
    const active = sortOption.sort === field;
    return <th scope="col" aria-sort={active ? sortOption.direction === "asc" ? "ascending" : "descending" : undefined}>
      <button type="button" className={`flex w-full items-center gap-1 py-2 ${field === "updatedAt" ? "justify-end text-right" : "text-left"}`} onClick={() => {
        const next = nextFindingsSort(field, sortOption.sort, sortOption.direction);
        updateQuery((params) => writeFindingsSort(params, next));
      }}>{label}{active && <span aria-hidden="true">{sortOption.direction === "asc" ? "↑" : "↓"}</span>}</button>
    </th>;
  }

  async function runSelectedRepros() {
    if (!reproEligible.length || !window.confirm(`Run repros for ${reproEligible.length} selected finding${reproEligible.length === 1 ? "" : "s"}?`)) return;
    setBulkResult(null);
    await runBusy(setBusy, setError, async () => {
      const result = await runBulkAction(
        selectedFindings,
        (finding) => reproUnavailableReason(finding, settings),
        (finding) => api(`/api/findings/${finding.id}/repro`, { method: "POST" })
      );
      setBulkResult({ label: "Repro runs started", ...result });
      setSelected(new Set());
      await refreshAfterMutation();
    });
  }

  function toggleSelected(id: string, checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id); else next.delete(id);
      return next;
    });
  }

  const tabValue: TabValue = (tabStatuses as readonly string[]).includes(status) ? status as TabValue : "all";
  const tabs: Array<{ value: TabValue; label: string; count: number | undefined }> = [
    { value: "all", label: "All findings", count: counts?.all },
    { value: "open", label: "Open", count: counts?.open },
    { value: "in_progress", label: "In progress", count: counts?.inProgress },
    { value: "fixed", label: "Fixed", count: counts?.fixed },
    { value: "dismissed", label: "False positive", count: counts?.dismissed }
  ];
  const statusChip: FindingStatus | "" = status && tabValue === "all" ? status : "";
  const allSelected = findings.length > 0 && selectedFindings.length === findings.length;
  const firstShown = pagination.total === 0 ? 0 : (pagination.page - 1) * pagination.pageSize + 1;
  const lastShown = Math.min(pagination.page * pagination.pageSize, pagination.total);
  const filtered = Boolean(status || severity || lastRepro || q);
  const runLabel = `Run ${selectedFindings.length} selected repro${selectedFindings.length === 1 ? "" : "s"}`;
  const runTitle = !reproEligible.length
    ? "None of the selected findings can run a repro (no test attached or execution unavailable)" : undefined;

  return (
    <>
      <ShellHeader crumbs={[{ label: "Workspace" }, { label: "Findings" }]} />
      <style>{pageStyles}</style>
      <div className="findings-home flex shrink-0 flex-col gap-6 px-8 pb-8 pt-8">
        <h1 className="sr-only">Findings</h1>

        {/* Metrics */}
        <acorn-metric-grid role="group" aria-label="Findings summary" className="shrink-0">
          <MetricTile
            label="Open"
            value={counts?.open ?? null}
            detail={counts?.openThisWeek ? `+${counts.openThisWeek} this week` : null}
            detailClassName="text-[#b91c1c]"
            to="/next?status=open"
            actionLabel="View open findings"
          />
          <MetricTile
            label="In progress"
            value={counts?.inProgress ?? null}
            to="/next?status=in_progress"
            actionLabel="View findings in progress"
          />
          <MetricTile
            label="False positive"
            value={counts?.dismissed ?? null}
            to="/next?status=dismissed"
            actionLabel="View false positives"
          />
          <MetricTile
            label="Fixed"
            value={counts?.fixed ?? null}
            to="/next?status=fixed"
            actionLabel="View fixed findings"
          />
        </acorn-metric-grid>

        {/* Collection */}
        <div className="flex min-h-0 flex-1 flex-col gap-3">
          <acorn-tabs
            label="Finding status"
            controlled
            value={tabValue}
            className="findings-home-tabs"
            ontabs-change-request={(event: Event) => {
              const value = (event as CustomEvent<{ value: TabValue }>).detail.value;
              setParam("status", value === "all" ? "" : value);
            }}
          >
            <div data-acorn-tabs-list>
              {tabs.map((tab) => (
                <button key={tab.value} type="button" data-acorn-tabs-tab={tab.value}>
                  <span className="flex items-center gap-1.5">
                    <span>{tab.label}</span>
                    <span className="bugspray-next-mono text-xs leading-4 text-[#6b6b6b]">{tab.count ?? ""}</span>
                  </span>
                </button>
              ))}
            </div>
            <div data-acorn-tabs-panels hidden>
              {tabs.map((tab) => <section key={tab.value} data-acorn-tabs-panel={tab.value} />)}
            </div>
          </acorn-tabs>

          <acorn-filter-bar>
            <SearchField
              id="bugspray-next-search"
              className="w-[280px] shrink-0"
              name="q"
              aria-label="Search findings or tags"
              placeholder="Search findings or tags"
              value={searchDraft}
              onChange={(event) => setSearchDraft(event.target.value)}
            />
            {statusChip
              ? <ActiveChip removeLabel="Clear status filter" onRemove={() => setParam("status", "")}>Status: {statusLabel(statusChip)}</ActiveChip>
              : <FilterMenu label="Status" options={findingStatuses.map((value) => ({ value, label: statusLabel(value) }))} onSelect={(value) => setParam("status", value)} />}
            {severity
              ? <ActiveChip removeLabel="Clear severity filter" onRemove={() => setParam("severity", "")}>Severity: {severity}</ActiveChip>
              : <FilterMenu label="Severity" options={[...FINDING_SEVERITY_BUCKETS].reverse().map(({ level }) => ({ value: level, label: level }))} onSelect={(value) => setParam("severity", value)} />}
            {lastRepro && (
              <ActiveChip removeLabel="Clear last repro filter" onRemove={() => setParam("lastRepro", "")}>Last repro: {lastReproLabels[lastRepro]}</ActiveChip>
            )}
            <span id="findings-sort-label" className="sr-only">Sort findings</span>
            {canContribute && <div slot="actions" className="ml-auto flex items-center gap-2">
              {selectedFindings.length > 0 && <>
                <acorn-button variant="secondary" size="sm" title={runTitle}><button type="button" disabled={busy || !reproEligible.length} onClick={() => void runSelectedRepros()}><span data-acorn-button-icon="start"><Play aria-hidden="true" className="h-3.5 w-3.5" /></span>{runLabel}</button></acorn-button>
                <acorn-button variant="secondary" size="sm"><button type="button" disabled={busy} onClick={() => void archiveSelected()}>Archive selected</button></acorn-button>
              </>}
              <acorn-button variant="secondary" size="sm"><button type="button" disabled={busy} aria-pressed={selecting} onClick={() => { setSelecting(!selecting); setSelected(new Set()); }}>{selecting ? "Cancel selection" : "Select"}</button></acorn-button>
            </div>}
            <acorn-select slot="actions" size="sm" fitContent controlled value={sortOption.value} onselect-change-request={(event: Event) => {
              const option = sortOptions.find(({ value }) => value === (event as CustomEvent<{ value: string }>).detail.value) || sortOptions[0];
              updateQuery((params) => writeFindingsSort(params, { field: option.sort, direction: option.direction }));
            }}>
              <SelectControl aria-labelledby="findings-sort-label" options={sortOptions} />
            </acorn-select>
          </acorn-filter-bar>

          {error && <ErrorAlert message={error} />}
          {bulkResult && (
            <acorn-inline-alert>
              <div data-acorn-inline-alert-message>
                <p><strong>{bulkResult.label}: {bulkResult.succeeded} succeeded, {bulkResult.skipped.length} skipped, {bulkResult.failed.length} failed.</strong></p>
                {[...bulkResult.skipped, ...bulkResult.failed].map((item) => <p key={item.id}>{item.title}: {item.reason}</p>)}
              </div>
            </acorn-inline-alert>
          )}

          <acorn-table variant="management" className="findings-home-table">
            <table aria-label="Findings" aria-busy={loading || undefined} className="w-full table-fixed">
              <colgroup>
                {selecting && <col className="w-10" />}
                <col />
                <col className="w-[120px]" />
                <col className="w-[100px]" />
                <col className="w-[160px]" />
                <col className="w-[96px]" />
                <col className="w-11" />
              </colgroup>
              <thead>
                <tr>
                  {selecting && <td>
                    <RowCheckbox
                      label="Select all findings on this page"
                      checked={allSelected}
                      indeterminate={selectedFindings.length > 0 && !allSelected}
                      disabled={busy || !findings.length}
                      onChange={(checked) => setSelected(checked ? new Set(findings.map(({ id }) => id)) : new Set())}
                    />
                  </td>}
                  {sortHeader("title", "Finding")}
                  {sortHeader("status", "Status")}
                  {sortHeader("severity", "Severity")}
                  {sortHeader("lastRepro", "Last repro")}
                  {sortHeader("updatedAt", "Updated")}
                  <td><span className="sr-only">Actions</span></td>
                </tr>
              </thead>
              <tbody>
                {findings.map((finding) => {
                  const repro = lastReproCell(finding);
                  const tags = finding.tags.filter((tag) => tag !== "demo").slice(0, 3);
                  return (
                    <tr
                      key={finding.id}
                      className="cursor-pointer"
                      aria-selected={selected.has(finding.id)}
                      tabIndex={selecting ? 0 : undefined}
                      onClick={(event) => {
                        if (ignoreRowClick(event)) return;
                        if (selecting) { if (!busy) toggleSelected(finding.id, !selected.has(finding.id)); }
                        else navigate(nextFindingPath(finding));
                      }}
                      onKeyDown={(event) => {
                        if (!selecting || busy || event.target !== event.currentTarget || !["Enter", " "].includes(event.key)) return;
                        event.preventDefault();
                        toggleSelected(finding.id, !selected.has(finding.id));
                      }}
                    >
                      {selecting && <td>
                        <RowCheckbox label={`Select ${finding.title}`} checked={selected.has(finding.id)} disabled={busy} onChange={(checked) => toggleSelected(finding.id, checked)} />
                      </td>}
                      <th scope="row">
                        <div className="flex min-w-0 flex-col gap-0.5">
                          {selecting
                            ? <span className="truncate text-sm font-medium leading-5 text-[#171717]">{finding.title}</span>
                            : <Link to={nextFindingPath(finding)} className="truncate text-sm font-medium leading-5 text-[#171717] hover:underline">{finding.title}</Link>}
                          <span className="truncate text-xs font-normal leading-4 text-[#6b6b6b]">
                            <span className="bugspray-next-mono">#{finding.publicNumber}</span>
                            {tags.length > 0 && <><span aria-hidden="true" className="mx-1.5">·</span>{tags.join(", ")}</>}
                          </span>
                        </div>
                      </th>
                      <td><FindingStatusBadge status={finding.status} /></td>
                      <td><SeverityBadge severity={finding.severity} /></td>
                      <td>
                        <div className="flex flex-col gap-0.5">
                          <span className={`text-[13px] leading-[18px] ${repro.className}`}>{repro.label}</span>
                          <span className="text-xs leading-4 text-[#6b6b6b]">{repro.detail}</span>
                        </div>
                      </td>
                      <td className="!text-right text-[13px] text-[#6b6b6b]">
                        <time dateTime={finding.updatedAt} title={new Date(finding.updatedAt).toLocaleString()}>{formatRelativeTime(finding.updatedAt)}</time>
                      </td>
                      <td data-row-control>
                        <div className="flex justify-end">
                          <RowMenu finding={finding} reproUnavailable={reproUnavailableReason(finding, settings)} canContribute={canContribute} onAction={(action, row) => void handleRowAction(action, row)} />
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {!findings.length && (
                  <tr>
                    <td colSpan={selecting ? 7 : 6} className="!py-10 text-center text-sm text-[#6b6b6b]">
                      {loading ? "Loading findings…" : filtered ? "No findings match the current filters." : "No findings yet."}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </acorn-table>

          <div className="flex h-7 shrink-0 items-center justify-between">
            <span className="text-[13px] leading-4 text-[#6b6b6b]" aria-live="polite">
              {pagination.total ? `Showing ${firstShown}–${lastShown} of ${pagination.total} findings` : loading ? "" : "No findings"}
              {selectedFindings.length > 0 && ` · ${selectedFindings.length} selected`}
            </span>
            {pagination.totalPages > 1 && (
              <acorn-pagination
                label="Findings pagination"
                size="sm"
                page={Math.min(pagination.page, pagination.totalPages)}
                pageCount={pagination.totalPages}
                busy={loading}
                onpagination-page-request={(event: Event) => {
                  const next = (event as CustomEvent<{ page: number }>).detail.page;
                  updateQuery((params) => params.set("page", String(next)), false);
                }}
              />
            )}
          </div>
        </div>
      </div>
    </>
  );
}
