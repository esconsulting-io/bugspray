import type {
  AgentFeedback,
  AgentFeedbackStatus,
  Artifact,
  AuthProfile,
  Finding,
  FindingDetail,
  FindingListResponse,
  FindingStatus,
  GitHubIssueLink,
  GitHubPullRequestStatus,
  GitHubRepository,
  IngestionEvent,
  IngestionOutcome,
  IngestionStats,
  LinearIssueLink,
  LinearTeam,
  McpActivity,
  McpActivityResponse,
  PrRunDetail,
  PrRunReplayOutcome,
  ReproRun,
  ReproOutcome,
  ReproRunStatus,
  ReproStepTiming,
  SlackChannel,
  Settings,
  TenantRole
} from "@shared/types";
import { descriptionSectionLabel } from "@shared/descriptions";
import { prRunReplayOutcomeLabel } from "@shared/pr-gate";
import {
  ArrowUpDown,
  BugOff,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleUserRound,
  Download,
  Ellipsis,
  ExternalLink,
  LoaderCircle,
  LogOut,
  Maximize2,
  Minimize2,
  Pause,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Search,
  Square,
  Trash2,
  Volume2,
  VolumeX,
  X
} from "lucide-react";
import { Link, NavLink, Route, Routes, useLocation, useNavigate, useNavigationType, useParams, useSearchParams } from "react-router-dom";
import { flushSync } from "react-dom";
import type { FormEvent, KeyboardEvent, ReactNode } from "react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { api } from "./api";
import { buildAgentHandoff } from "./agent-handoff";
import { runBulkAction, type BulkActionResult } from "./bulk-findings";
import { AgentHandoffMenu } from "./components/agent-handoff-menu";
import { McpSetupCard } from "./components/mcp-setup-card";
import { TenantAccessCard } from "./components/tenant-access-card";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, EmptyState, Input, MenuSelect, Skeleton, Table, Td, Th, cn } from "./components/ui";
import { activeReproStepIndex, formatVideoTime, nextVideoPlaybackRate, videoShortcut } from "@shared/video";

const statuses: FindingStatus[] = ["needs_review", "open", "in_progress", "fixed", "dismissed", "duplicate"];
const theaterModeStorageKey = "bugspray:theater-mode";
type FindingSortField = "status" | "severity" | "title" | "url" | "createdAt" | "updatedAt" | "agent" | "lastResult" | "lastRepro";
type SortDirection = "asc" | "desc";
const sideSortOptions: Array<{ value: string; label: string; sort: FindingSortField; direction: SortDirection }> = [
  { value: "newest", label: "Newest", sort: "createdAt", direction: "desc" },
  { value: "oldest", label: "Oldest", sort: "createdAt", direction: "asc" },
  { value: "severity_desc", label: "Severity high to low", sort: "severity", direction: "desc" },
  { value: "severity_asc", label: "Severity low to high", sort: "severity", direction: "asc" },
  { value: "status", label: "Status", sort: "status", direction: "asc" }
];
const findingSortFields: FindingSortField[] = ["status", "severity", "title", "url", "createdAt", "updatedAt", "agent", "lastResult", "lastRepro"];

export function sideFindingsParams(sortMode: string, page: number) {
  const option = sideSortOptions.find(({ value }) => value === sortMode) || sideSortOptions[0];
  return new URLSearchParams({ sort: option.sort, direction: option.direction, page: String(page) });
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

function writeUrlTags(params: URLSearchParams, name: string, tags: string[]) {
  params.delete(name);
  tags.forEach((tag) => params.append(name, tag));
}

export function readFindingsQuery(searchParams: URLSearchParams) {
  const requestedSort = searchParams.get("sort");
  const sortField = findingSortFields.includes(requestedSort as FindingSortField) ? requestedSort as FindingSortField : "createdAt";
  const sortDirection: SortDirection = searchParams.get("direction") === "asc" ? "asc" : "desc";
  const requestedStatus = searchParams.get("status");
  const status = statuses.includes(requestedStatus as FindingStatus) ? requestedStatus! : "";
  const requestedSeverity = searchParams.get("severity");
  const severityFilter = ["Low", "Medium", "High", "Critical"].includes(requestedSeverity || "") ? requestedSeverity! : "";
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
const statusMenuOptions = statuses.map((status) => ({
  value: status,
  label: statusLabel(status),
  className: statusColor(status)
}));
const statusFilterOptions = [{ value: "", label: "All statuses" }, ...statusMenuOptions];
const lastReproFilterOptions = [
  { value: "", label: "All last repro" },
  { value: "reproduced", label: "Still failing" },
  { value: "not_reproduced", label: "Passed" },
  { value: "inconclusive", label: "Inconclusive" },
  { value: "failed_to_run", label: "Failed to run" },
  { value: "cancelled", label: "Cancelled" },
  { value: "queued", label: "Queued" },
  { value: "running", label: "Running" },
  { value: "not_run", label: "Not run" },
  { value: "no_test", label: "No test attached" }
];
const playbackRates = [0.5, 1, 1.5, 2, 2.5, 3] as const;
const MILLISECONDS_PER_SECOND = 1000;
const MCP_SCRIPT_HASH_PREVIEW_LENGTH = 10;
const relativeTimeFormatter = new Intl.RelativeTimeFormat(undefined, { numeric: "always" });
type VideoFeedbackValue = "play" | "pause" | "mute" | "unmute" | `${number}x` | number;
const scrollPositions = new Map<string, number>();

type Session = {
  accessControl: boolean;
  authenticated: boolean;
  authMode?: "cloudflare-access";
  user?: { email: string; name: string | null; role?: TenantRole } | null;
};
type EvidenceGroup = { id: string; artifacts: Artifact[]; run: ReproRun | null; timestamp: string };

function App() {
  const [session, setSession] = useState<Session | null>(null);

  useEffect(() => {
    const unauthenticated = () => setSession((current) => ({
      ...current,
      accessControl: current?.accessControl ?? true,
      authenticated: false,
      user: null
    }));
    window.addEventListener("bugspray:unauthorized", unauthenticated);
    void fetch("/api/session")
      .then(async (response) => {
        if (!response.ok) throw new Error("Could not check the bugspray session.");
        return response.json() as Promise<Session>;
      })
      .then(setSession)
      .catch(() => setSession({ accessControl: true, authenticated: false }));
    return () => window.removeEventListener("bugspray:unauthorized", unauthenticated);
  }, []);

  if (!session) {
    return <div role="status" aria-live="polite" className="flex min-h-screen items-center justify-center text-sm text-slate-500">Loading bugspray…</div>;
  }
  if (!session.authenticated) {
    return <LoginPage authMode={session.authMode} onAuthenticated={() => setSession({ ...session, authenticated: true })} />;
  }
  return <AuthenticatedApp
    session={session}
    onSignOut={session.accessControl ? () => setSession({ ...session, authenticated: false }) : null}
  />;
}

function AuthenticatedApp({ session, onSignOut }: { session: Session; onSignOut: (() => void) | null }) {
  const pathname = useLocation().pathname;
  const fullWidthPage = pathname === "/" || pathname.startsWith("/findings/");

  async function signOut() {
    const response = await fetch("/api/session", { method: "DELETE" });
    const result = await response.json() as { logoutUrl?: string };
    if (result.logoutUrl) {
      window.location.assign(result.logoutUrl);
      return;
    }
    onSignOut?.();
  }

  return (
    <div className="min-h-screen">
      <RouteScrollManager />
      <header className="border-b border-slate-200 bg-white">
        <div className="flex h-14 items-center justify-between px-4">
          <Link viewTransition to="/" className="flex items-center gap-2 text-base font-semibold text-slate-950">
            <BugOff className="h-6 w-6 text-red-600" />
            bugspray
          </Link>
          <div className="flex items-center gap-2">
            <AppNavigation />
            {onSignOut && (
              <Button variant="ghost" className="!w-9 !px-0" title="Sign out" aria-label="Sign out" onClick={() => void signOut()}>
                <LogOut className="h-4 w-4" aria-hidden="true" />
              </Button>
            )}
          </div>
        </div>
      </header>
      <main className={cn("mx-auto px-4 py-6", fullWidthPage ? "max-w-none" : "max-w-[1800px]")}>
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/findings/:id" element={<FindingPage />} />
          <Route path="/pr-runs/:id" element={<PrRunPage />} />
          <Route path="/sessions" element={<SessionsPage />} />
          <Route path="/settings" element={<SettingsPage session={session} />} />
        </Routes>
      </main>
    </div>
  );
}

function LoginPage({
  authMode,
  onAuthenticated
}: {
  authMode?: "cloudflare-access";
  onAuthenticated: () => void;
}) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password })
      });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error || "Could not sign in.");
      setPassword("");
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  if (authMode === "cloudflare-access") {
    return (
      <main className="flex min-h-screen items-center justify-center bg-slate-50 px-4">
        <Card className="w-full max-w-sm">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-lg">
              <BugOff aria-hidden="true" className="h-6 w-6 text-red-600" /> bugspray
            </CardTitle>
            <p className="pt-1 text-sm text-slate-600">Cloudflare Access did not provide an authorized tenant identity.</p>
          </CardHeader>
          <CardContent>
            <Button className="w-full" onClick={() => window.location.reload()}>Try sign-in again</Button>
          </CardContent>
        </Card>
      </main>
    );
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-50 px-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg">
            <BugOff className="h-6 w-6 text-red-600" /> bugspray
          </CardTitle>
          <p className="pt-1 text-sm text-slate-600">Sign in to review findings and manage repro sessions.</p>
        </CardHeader>
        <CardContent>
          <form className="space-y-4" onSubmit={(event) => void submit(event)}>
            <label className="block space-y-2">
              <span className="block text-sm font-medium text-slate-700">Password</span>
              <Input
                autoFocus
                autoComplete="current-password"
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </label>
            {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
            <Button className="w-full" type="submit" disabled={busy || !password}>
              {busy ? "Signing in…" : "Sign in"}
            </Button>
          </form>
        </CardContent>
      </Card>
    </main>
  );
}

function RouteScrollManager() {
  const location = useLocation();
  const navigationType = useNavigationType();

  useEffect(() => {
    const previousBehavior = window.history.scrollRestoration;
    window.history.scrollRestoration = "manual";
    return () => {
      window.history.scrollRestoration = previousBehavior;
    };
  }, []);

  useLayoutEffect(() => {
    const locationKey = location.key;
    const preserveScroll = Boolean((location.state as { preserveScroll?: boolean } | null)?.preserveScroll);
    const target = navigationType === "POP" ? scrollPositions.get(locationKey) || 0 : preserveScroll ? window.scrollY : 0;
    const deadline = performance.now() + 1200;
    let retryTimer = 0;

    function restore() {
      window.scrollTo(0, target);
      if (target > 0 && Math.abs(window.scrollY - target) > 1 && performance.now() < deadline) {
        retryTimer = window.setTimeout(restore, 50);
      }
    }

    restore();
    return () => {
      window.clearTimeout(retryTimer);
      scrollPositions.set(locationKey, window.scrollY);
    };
  }, [location.key, navigationType]);

  return null;
}

function prepareFindingTransition(id: string) {
  document.getElementById(`finding-title-${id}`)?.classList.add("finding-transition-source");
}

export function theaterPanelTransform(from: DOMRect, to: DOMRect) {
  return `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})`;
}

function AppNavigation() {
  const settingsActive = useLocation().pathname === "/settings";

  return (
    <nav className="relative grid grid-cols-2 text-sm">
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute inset-y-0 left-0 w-1/2 rounded-md bg-slate-100 transition-transform duration-200 ease-out motion-reduce:transition-none",
          settingsActive && "translate-x-full"
        )}
      />
      <Link aria-current={settingsActive ? undefined : "page"} className={navClass} to="/">Findings</Link>
      <Link aria-current={settingsActive ? "page" : undefined} className={navClass} to="/settings">Settings</Link>
    </nav>
  );
}

const navClass = "relative z-10 flex justify-center rounded-md px-3 py-2 text-slate-600 hover:text-slate-950 aria-[current=page]:text-slate-950";

function Dashboard() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { sortField, sortDirection, status, severityFilter, q, includedTags, excludedTags, lastRepro, page, canonicalParams } =
    readFindingsQuery(searchParams);
  const queryString = searchParams.toString();
  const canonicalQuery = canonicalParams.toString();
  const [findings, setFindings] = useState<Finding[]>([]);
  const [availableTags, setAvailableTags] = useState<string[]>([]);
  const [pagination, setPagination] = useState({ page, pageSize: 0, total: 0, totalPages: 1 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const lastSearch = useRef(q);
  const loadRequest = useRef(0);
  const [falsePositiveFinding, setFalsePositiveFinding] = useState<Finding | null>(null);
  const [integrationSettings, setIntegrationSettings] = useState<Settings | null>(null);
  const [authProfiles, setAuthProfiles] = useState<AuthProfile[]>([]);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedFindingIds, setSelectedFindingIds] = useState<Set<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkResult, setBulkResult] = useState<(BulkActionResult & { label: string }) | null>(null);
  const navigate = useNavigate();

  function updateUrl(update: (params: URLSearchParams) => void, resetPage = true) {
    if (selectedFindingIds.size) setSelectedFindingIds(new Set());
    if (bulkResult) setBulkResult(null);
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      update(next);
      if (resetPage) next.set("page", "1");
      return readFindingsQuery(next).canonicalParams;
    }, { replace: true });
  }

  function updateParam(name: string, value: string) {
    updateUrl((params) => value ? params.set(name, value) : params.delete(name));
  }

  function updateTags(name: "includeTag" | "excludeTag", tags: string[]) {
    updateUrl((params) => writeUrlTags(params, name, tags));
  }

  async function load(requestedPage = page) {
    const requestId = ++loadRequest.current;
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams();
      params.set("sort", sortField);
      params.set("direction", sortDirection);
      if (status) params.set("status", status);
      if (severityFilter) params.set("severityLevel", severityFilter);
      includedTags.forEach((tag) => params.append("includeTag", tag));
      excludedTags.forEach((tag) => params.append("excludeTag", tag));
      if (lastRepro) params.set("lastRepro", lastRepro);
      if (q.trim()) params.set("q", q.trim());
      params.set("page", String(requestedPage));
      const data = await api<FindingListResponse>(`/api/findings?${params.toString()}`);
      if (requestId !== loadRequest.current) return;
      setFindings(data.findings);
      if (data.tags) setAvailableTags(data.tags);
      if (data.pagination) {
        setPagination(data.pagination);
        if (data.pagination.page !== requestedPage) {
          updateUrl((params) => params.set("page", String(data.pagination!.page)), false);
        }
      }
    } catch (err) {
      if (requestId === loadRequest.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (requestId === loadRequest.current) setLoading(false);
    }
  }

  useEffect(() => {
    if (queryString !== canonicalQuery) {
      setSearchParams(canonicalParams, { replace: true });
      return;
    }
    const delay = q === lastSearch.current ? 0 : 500;
    lastSearch.current = q;
    const timer = window.setTimeout(() => void load(page), delay);
    return () => window.clearTimeout(timer);
  }, [canonicalQuery, queryString]);

  useEffect(() => {
    const loadSettings = () => void Promise.all([
      api<Settings>("/api/settings"),
      api<{ authProfiles: AuthProfile[] }>("/api/auth-profiles")
    ]).then(([settings, profiles]) => {
      setIntegrationSettings(settings);
      setAuthProfiles(profiles.authProfiles);
    }).catch((err) => setError(err instanceof Error ? err.message : String(err)));
    loadSettings();
    window.addEventListener("focus", loadSettings);
    return () => window.removeEventListener("focus", loadSettings);
  }, []);

  async function updateStatus(finding: Finding, nextStatus: FindingStatus) {
    if (nextStatus === "dismissed") {
      setFalsePositiveFinding(finding);
      return;
    }
    await api<Finding>(`/api/findings/${finding.id}`, {
      method: "PATCH",
      body: JSON.stringify({ status: nextStatus })
    });
    await load();
  }

  async function updateSeverity(finding: Finding, severity: number) {
    await api<Finding>(`/api/findings/${finding.id}`, {
      method: "PATCH",
      body: JSON.stringify({ severity })
    });
    await load();
  }

  async function runRepro(finding: Finding) {
    await api<{ reproRunId: string }>(`/api/findings/${finding.id}/repro`, { method: "POST" });
    await load();
  }

  async function archiveFinding(finding: Finding) {
    if (!window.confirm(`Archive "${finding.title}"? It will be hidden from the inbox.`)) return;
    try {
      await api<{ archived: boolean }>(`/api/findings/${finding.id}`, { method: "DELETE" });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function exitSelectionMode() {
    setSelectionMode(false);
    setSelectedFindingIds(new Set());
  }

  function toggleFindingSelection(findingId: string) {
    setSelectedFindingIds((current) => {
      const next = new Set(current);
      next.has(findingId) ? next.delete(findingId) : next.add(findingId);
      return next;
    });
  }

  async function performBulkAction(
    label: string,
    action: (finding: Finding) => Promise<unknown>,
    skipReason: (finding: Finding) => string | null = () => null,
    confirmMessage?: (count: number) => string
  ) {
    const selected = findings.filter((finding) => selectedFindingIds.has(finding.id));
    if (!selected.length || (confirmMessage && !window.confirm(confirmMessage(selected.length)))) return;
    setBulkBusy(true);
    setBulkResult(null);
    setError("");
    try {
      const result = await runBulkAction(selected, skipReason, action);
      setBulkResult({ label, ...result });
      exitSelectionMode();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBulkBusy(false);
    }
  }

  function bulkUpdateStatus(nextStatus: FindingStatus) {
    void performBulkAction(
      `Status changed to ${statusLabel(nextStatus)}`,
      (finding) => api<Finding>(`/api/findings/${finding.id}`, {
        method: "PATCH",
        body: JSON.stringify({ status: nextStatus, ...(nextStatus === "dismissed" ? { bulkDismiss: true } : {}) })
      }),
      undefined,
      nextStatus === "dismissed"
        ? (count) => `Mark ${count} selected ${count === 1 ? "finding" : "findings"} as false positive? No feedback will be collected.`
        : undefined
    );
  }

  function bulkUpdateSeverity(level: SeverityLevel) {
    const option = severityOptions.find((candidate) => candidate.value === level);
    if (!option) return;
    void performBulkAction(
      `Severity changed to ${option.label}`,
      (finding) => api<Finding>(`/api/findings/${finding.id}`, {
        method: "PATCH",
        body: JSON.stringify({ severity: option.score })
      })
    );
  }

  function bulkCreateIssues(provider: "github" | "linear") {
    const providerLabel = provider === "github" ? "GitHub" : "Linear";
    void performBulkAction(
      `${providerLabel} issues created`,
      (finding) => api(`/api/findings/${finding.id}/${provider}`, { method: "POST" }),
      (finding) => {
        const existingUrl = provider === "github" ? finding.githubIssueUrl : finding.linearIssueUrl;
        if (existingUrl) return `${providerLabel} issue already exists.`;
        const configured = provider === "github"
          ? integrationSettings?.githubAppAvailable && integrationSettings.githubConnected && integrationSettings.githubRepository
          : integrationSettings?.linearConnected && integrationSettings.linearTeamId;
        return configured ? null : `Connect ${providerLabel} in Settings.`;
      },
      (count) => `Create one ${providerLabel} issue for each of ${count} selected ${count === 1 ? "finding" : "findings"}? Existing issues will be skipped.`
    );
  }

  function bulkRunRepros() {
    void performBulkAction(
      "Repro tests started",
      (finding) => api(`/api/findings/${finding.id}/repro`, { method: "POST" }),
      (finding) => !finding.hasReproScript ? "No Playwright test attached." : reproUnavailableReason(finding, authProfiles, integrationSettings),
      (count) => `Start repro tests for ${count} selected ${count === 1 ? "finding" : "findings"}? Unavailable tests will be skipped.`
    );
  }

  function bulkArchive() {
    void performBulkAction(
      "Findings archived",
      (finding) => api(`/api/findings/${finding.id}`, { method: "DELETE" }),
      undefined,
      (count) => `Archive ${count} selected ${count === 1 ? "finding" : "findings"}? They will be hidden from the inbox.`
    );
  }

  function changePage(nextPage: number) {
    updateUrl((params) => params.set("page", String(nextPage)), false);
    document.getElementById("findings-table")?.scrollIntoView();
  }

  async function openIssue(finding: Finding, provider: "github" | "linear") {
    const existingUrl = provider === "github" ? finding.githubIssueUrl : finding.linearIssueUrl;
    if (existingUrl) {
      window.open(existingUrl, "_blank", "noopener");
      return;
    }
    const popup = window.open("about:blank", "_blank");
    try {
      const result = await api<{ issue: { url: string } }>(`/api/findings/${finding.id}/${provider}`, { method: "POST" });
      if (popup) {
        popup.opener = null;
        popup.location.href = result.issue.url;
      } else {
        window.open(result.issue.url, "_blank", "noopener");
      }
      await load();
    } catch (err) {
      popup?.close();
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function openFinding(finding: Finding) {
    prepareFindingTransition(finding.id);
    navigate(`/findings/${finding.id}`, { viewTransition: true, state: { findingTitle: finding.title } });
  }

  function openFindingFromKeyboard(event: KeyboardEvent<HTMLTableRowElement>, finding: Finding) {
    if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
    event.preventDefault();
    selectionMode ? toggleFindingSelection(finding.id) : openFinding(finding);
  }

  function changeSort(field: FindingSortField) {
    const direction = field === sortField
      ? sortDirection === "asc" ? "desc" : "asc"
      : field === "createdAt" || field === "updatedAt" || field === "severity" || field === "lastRepro" ? "desc" : "asc";
    updateUrl((params) => {
      params.set("sort", field);
      params.set("direction", direction);
    });
  }

  function includeTag(tag: string) {
    updateUrl((params) => {
      writeUrlTags(params, "includeTag", includedTags.includes(tag) ? includedTags : [...includedTags, tag]);
      writeUrlTags(params, "excludeTag", excludedTags.filter((item) => item !== tag));
    });
  }

  function sortHeader(field: FindingSortField, label: string) {
    const active = field === sortField;
    return (
      <Th className={field === "lastResult" ? "whitespace-nowrap" : undefined} aria-sort={active ? sortDirection === "asc" ? "ascending" : "descending" : "none"}>
        <button
          type="button"
          className="group -mx-2 inline-flex items-center gap-1 rounded px-2 py-1 hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400"
          onClick={() => changeSort(field)}
        >
          {label}
          {active
            ? <ChevronDown className={cn("h-3.5 w-3.5 transition-transform duration-200 ease-out motion-reduce:transition-none", sortDirection === "asc" && "rotate-180")} aria-hidden="true" />
            : <ArrowUpDown className="h-3.5 w-3.5 opacity-30 group-hover:opacity-60" aria-hidden="true" />}
        </button>
      </Th>
    );
  }

  const tags = [...new Set([...availableTags, ...includedTags, ...excludedTags])].sort();
  const selectedSeverityFilter = severityOptions.find((option) => option.value === severityFilter);
  const selectedFindings = findings.filter((finding) => selectedFindingIds.has(finding.id));
  const allPageFindingsSelected = findings.length > 0 && selectedFindings.length === findings.length;
  const somePageFindingsSelected = selectedFindings.length > 0 && !allPageFindingsSelected;
  const bulkActionDisabled = bulkBusy || selectedFindings.length === 0;
  const githubBulkIssuesAvailable = Boolean(
    integrationSettings?.githubAppAvailable && integrationSettings.githubConnected && integrationSettings.githubRepository
  );
  const linearBulkIssuesAvailable = Boolean(integrationSettings?.linearConnected && integrationSettings.linearTeamId);
  const bulkIssueOptions = [
    {
      value: "github",
      label: "Create GitHub issues",
      disabled: !githubBulkIssuesAvailable,
      title: githubBulkIssuesAvailable ? undefined : "Connect GitHub in Settings"
    },
    {
      value: "linear",
      label: "Create Linear issues",
      disabled: !linearBulkIssuesAvailable,
      title: linearBulkIssuesAvailable ? undefined : "Connect Linear in Settings"
    }
  ];

  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="flex flex-wrap items-center gap-2">
          <MenuSelect
            className={cn("w-40", status && statusColor(status as FindingStatus), status && "hover:brightness-95")}
            value={status}
            options={statusFilterOptions}
            onValueChange={(value) => updateParam("status", value)}
            aria-label="Filter by status"
          />
          <MenuSelect
            className={cn("w-40", selectedSeverityFilter?.className, selectedSeverityFilter && "hover:brightness-95")}
            value={severityFilter}
            options={severityFilterOptions}
            onValueChange={(value) => updateParam("severity", value)}
            aria-label="Filter by severity"
          />
          <TagFilter label="Include tags" tags={tags} selected={includedTags} onChange={(tags) => updateTags("includeTag", tags)} />
          <TagFilter label="Exclude tags" tags={tags} selected={excludedTags} onChange={(tags) => updateTags("excludeTag", tags)} />
          <MenuSelect
            className="w-48"
            value={lastRepro}
            options={lastReproFilterOptions}
            onValueChange={(value) => updateParam("lastRepro", value)}
            aria-label="Filter by last repro"
          />
          <Button
            className="ml-auto"
            variant="secondary"
            disabled={bulkBusy}
            onClick={() => {
              if (selectionMode) exitSelectionMode();
              else {
                setSelectionMode(true);
                setBulkResult(null);
              }
            }}
          >
            {selectionMode ? "Done" : "Select"}
          </Button>
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
            <Input
              className="w-72 pl-9"
              value={q}
              onChange={(event) => updateParam("q", event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  void load(1);
                }
              }}
              placeholder="Search findings or tags"
            />
          </div>
        </CardContent>
      </Card>

      {selectionMode && (
        <Card aria-label="Bulk finding actions">
          <CardContent className="flex flex-wrap items-center gap-2">
            <span className="mr-1 text-sm font-medium text-slate-700" aria-live="polite">
              {selectedFindings.length} selected
            </span>
            <MenuSelect
              value="Change status"
              options={statusMenuOptions}
              disabled={bulkActionDisabled}
              onValueChange={(value) => bulkUpdateStatus(value as FindingStatus)}
              aria-label="Change selected findings status"
            />
            <MenuSelect
              value="Change severity"
              options={severityOptions}
              disabled={bulkActionDisabled}
              onValueChange={(value) => bulkUpdateSeverity(value as SeverityLevel)}
              aria-label="Change selected findings severity"
            />
            <MenuSelect
              value="Create issue"
              options={bulkIssueOptions}
              disabled={bulkActionDisabled}
              onValueChange={(value) => bulkCreateIssues(value as "github" | "linear")}
              aria-label="Create issues for selected findings"
            />
            <Button variant="secondary" disabled={bulkActionDisabled} onClick={bulkRunRepros}>Run repro</Button>
            <Button variant="danger" disabled={bulkActionDisabled} onClick={bulkArchive}>Archive</Button>
            <Button variant="ghost" disabled={bulkBusy || selectedFindings.length === 0} onClick={() => setSelectedFindingIds(new Set())}>Clear</Button>
          </CardContent>
        </Card>
      )}

      {error && <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</div>}
      {bulkResult && (
        <div
          role={bulkResult.failed.length ? "alert" : "status"}
          className={cn(
            "rounded-md border p-3 text-sm",
            bulkResult.failed.length || bulkResult.skipped.length
              ? "border-amber-200 bg-amber-50 text-amber-900"
              : "border-emerald-200 bg-emerald-50 text-emerald-800"
          )}
        >
          <div className="font-medium">
            {bulkResult.label}: {bulkResult.succeeded} succeeded, {bulkResult.skipped.length} skipped, {bulkResult.failed.length} failed.
          </div>
          {(bulkResult.skipped.length > 0 || bulkResult.failed.length > 0) && (
            <ul className="mt-2 list-disc space-y-1 pl-5">
              {bulkResult.skipped.map((item) => <li key={`skipped-${item.id}`}><strong><InlineCodeText>{item.title}</InlineCodeText></strong>: {item.reason}</li>)}
              {bulkResult.failed.map((item) => <li key={`failed-${item.id}`}><strong><InlineCodeText>{item.title}</InlineCodeText></strong>: {item.reason}</li>)}
            </ul>
          )}
        </div>
      )}
      <Card id="findings-table">
          <div className="overflow-x-auto">
            <Table>
              <thead>
                <tr className="bg-slate-50">
                  {selectionMode && (
                    <Th className="w-10">
                      <input
                        ref={(input) => {
                          if (input) input.indeterminate = somePageFindingsSelected;
                        }}
                        type="checkbox"
                        className="h-4 w-4 rounded border-slate-300"
                        checked={allPageFindingsSelected}
                        disabled={bulkBusy || findings.length === 0}
                        onChange={() => setSelectedFindingIds(allPageFindingsSelected
                          ? new Set()
                          : new Set(findings.map((finding) => finding.id)))}
                        aria-label="Select all findings on this page"
                      />
                    </Th>
                  )}
                  {sortHeader("status", "Status")}
                  {sortHeader("severity", "Severity")}
                  {sortHeader("title", "Title")}
                  {sortHeader("url", "Page")}
                  {sortHeader("createdAt", "Found at")}
                  {sortHeader("updatedAt", "Updated")}
                  {sortHeader("lastResult", "Last repro result")}
                  {sortHeader("lastRepro", "Last repro run")}
                  <Th aria-label="Finding actions" />
                </tr>
              </thead>
              <tbody aria-busy={loading}>
                {findings.map((finding) => (
                  <tr
                    key={finding.id}
                    className={cn(
                      "cursor-pointer hover:bg-slate-50 focus:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-inset focus:ring-slate-300",
                      selectionMode && selectedFindingIds.has(finding.id) && "bg-sky-50 hover:bg-sky-50"
                    )}
                    role={selectionMode ? undefined : "link"}
                    tabIndex={0}
                    aria-selected={selectionMode ? selectedFindingIds.has(finding.id) : undefined}
                    aria-label={selectionMode ? `Select ${finding.title}` : `Open finding ${finding.title}`}
                    onClick={() => selectionMode ? toggleFindingSelection(finding.id) : openFinding(finding)}
                    onKeyDown={(event) => openFindingFromKeyboard(event, finding)}
                  >
                    {selectionMode && (
                      <Td className="w-10">
                        <input
                          type="checkbox"
                          className="h-4 w-4 rounded border-slate-300"
                          checked={selectedFindingIds.has(finding.id)}
                          disabled={bulkBusy}
                          onClick={(event) => event.stopPropagation()}
                          onChange={() => toggleFindingSelection(finding.id)}
                          aria-label={`Select ${finding.title}`}
                        />
                      </Td>
                    )}
                    <Td className="whitespace-nowrap">
                      {selectionMode
                        ? <StatusBadge status={finding.status} />
                        : <StatusSelect
                            value={finding.status}
                            onChange={(status) => void updateStatus(finding, status)}
                            aria-label={`Update ${finding.title} status`}
                          />}
                    </Td>
                    <Td className="whitespace-nowrap">
                      {selectionMode
                        ? <SeverityBadge severity={finding.severity} />
                        : <SeveritySelect
                            severity={finding.severity}
                            onChange={(severity) => updateSeverity(finding, severity)}
                            onError={(err) => setError(err instanceof Error ? err.message : String(err))}
                            aria-label={`Update ${finding.title} severity`}
                          />}
                    </Td>
                    <Td className="min-w-[320px]">
                      {selectionMode
                        ? <span className="font-medium text-slate-950"><InlineCodeText>{finding.title}</InlineCodeText></span>
                        : <Link
                            viewTransition
                            id={`finding-title-${finding.id}`}
                            className="font-medium text-slate-950 hover:underline"
                            to={`/findings/${finding.id}`}
                            state={{ findingTitle: finding.title }}
                            onClick={(event) => {
                              event.stopPropagation();
                              if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
                                prepareFindingTransition(finding.id);
                              }
                            }}
                          >
                            <InlineCodeText>{finding.title}</InlineCodeText>
                          </Link>}
                      <FindingTags tags={finding.tags} limit={7} singleLine className="mt-2" onTagClick={selectionMode ? undefined : includeTag} />
                    </Td>
                    <Td className="min-w-[136px] max-w-xs">
                      {finding.url && selectionMode ? (
                        <span className="block w-[clamp(112px,16vw,296px)] truncate text-slate-600" title={finding.url}>
                          {finding.url.replace(/^https?:\/\/(?:www\.)?/i, "")}
                        </span>
                      ) : finding.url ? (
                        <a
                          className="block w-[clamp(112px,16vw,296px)] truncate text-slate-600 hover:text-slate-950 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-300"
                          href={finding.url}
                          target="_blank"
                          rel="noreferrer"
                          title={finding.url}
                          onClick={(event) => event.stopPropagation()}
                        >
                          {finding.url.replace(/^https?:\/\/(?:www\.)?/i, "")}
                        </a>
                      ) : "No URL"}
                    </Td>
                    <Td className="whitespace-nowrap">{formatDate(finding.createdAt)}</Td>
                    <Td className="whitespace-nowrap">{formatDate(finding.updatedAt)}</Td>
                    <Td>
                      <OutcomeBadge
                        outcome={reproState(finding.latestOutcome, finding.latestRunnerStatus) || (finding.hasReproScript ? "not_run" : "no_test")}
                        className="whitespace-nowrap !text-sm"
                      />
                    </Td>
                    <Td className="whitespace-nowrap">{finding.latestReproAt ? formatDate(finding.latestReproAt) : "Never"}</Td>
                    <Td>
                      {!selectionMode && (
                        <FindingActionsMenu
                          finding={finding}
                          reproUnavailableReason={reproUnavailableReason(finding, authProfiles, integrationSettings)}
                          githubUnavailable={!finding.githubIssueUrl && !(
                            integrationSettings?.githubAppAvailable &&
                            integrationSettings.githubConnected &&
                            integrationSettings.githubRepository
                          )}
                          linearUnavailable={!finding.linearIssueUrl && !(integrationSettings?.linearConnected && integrationSettings.linearTeamId)}
                          onRunRepro={() => void runRepro(finding)}
                          onArchive={() => void archiveFinding(finding)}
                          onGitHub={() => void openIssue(finding, "github")}
                          onLinear={() => void openIssue(finding, "linear")}
                        />
                      )}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
          {!loading && findings.length === 0 && <CardContent><EmptyState>No findings match the current filters.</EmptyState></CardContent>}
          {pagination.total > 0 && (
            <CardContent className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 text-sm text-slate-600">
              <span>
                {(pagination.page - 1) * pagination.pageSize + 1}–{Math.min(pagination.page * pagination.pageSize, pagination.total)} of {pagination.total}
              </span>
              <div className="flex items-center gap-3">
                <Button
                  variant="secondary"
                  disabled={loading || pagination.page === 1}
                  onClick={() => changePage(pagination.page - 1)}
                >
                  Previous
                </Button>
                <span aria-live="polite">Page {pagination.page} of {pagination.totalPages}</span>
                <Button
                  variant="secondary"
                  disabled={loading || pagination.page === pagination.totalPages}
                  onClick={() => changePage(pagination.page + 1)}
                >
                  Next
                </Button>
              </div>
            </CardContent>
          )}
      </Card>
      <FalsePositiveDialog
        finding={falsePositiveFinding}
        onClose={() => setFalsePositiveFinding(null)}
        onSubmit={async (feedback) => {
          if (!falsePositiveFinding) return;
          await api<Finding>(`/api/findings/${falsePositiveFinding.id}`, {
            method: "PATCH",
            body: JSON.stringify({ status: "dismissed", falsePositiveFeedback: feedback })
          });
          await load();
        }}
      />
    </div>
  );
}

function FindingPage() {
  const { id } = useParams();
  const location = useLocation();
  const transitionTitle = (location.state as { findingTitle?: string } | null)?.findingTitle;
  const [detail, setDetail] = useState<FindingDetail | null>(null);
  const [findings, setFindings] = useState<Finding[]>([]);
  const [findingsPagination, setFindingsPagination] = useState<NonNullable<FindingListResponse["pagination"]>>({ page: 1, pageSize: 0, total: 0, totalPages: 1 });
  const [findingsLoading, setFindingsLoading] = useState(false);
  const [sideSortMode, setSideSortMode] = useState("newest");
  const [error, setError] = useState("");
  const [findingsError, setFindingsError] = useState("");
  const [theaterMode, setTheaterMode] = useState(() => localStorage.getItem(theaterModeStorageKey) !== "false");
  const theaterAnimation = useRef<Animation | null>(null);
  const detailRequestVersion = useRef(0);
  const detailTransitionVersion = useRef(0);
  const findingsRequestVersion = useRef(0);
  const [linearBusy, setLinearBusy] = useState(false);
  const [githubBusy, setGithubBusy] = useState(false);
  const [integrationSettings, setIntegrationSettings] = useState<Settings | null>(null);
  const [authProfiles, setAuthProfiles] = useState<AuthProfile[]>([]);
  const [actionError, setActionError] = useState("");
  const [falsePositiveMode, setFalsePositiveMode] = useState<"mark" | "edit" | null>(null);
  const [reproStarting, setReproStarting] = useState(false);
  const [reproStopping, setReproStopping] = useState(false);
  const [durationNow, setDurationNow] = useState(() => Date.now());
  const [selectedEvidenceId, setSelectedEvidenceId] = useState("");
  const [activeReproStep, setActiveReproStep] = useState<number | null>(null);
  const [reproStepHighlight, setReproStepHighlight] = useState<{ top: number; height: number } | null>(null);
  const [controlsRequest, setControlsRequest] = useState(0);
  const findingVideoRef = useRef<HTMLVideoElement | null>(null);
  const reproStepsListRef = useRef<HTMLOListElement | null>(null);

  async function load() {
    if (!id) return;
    const requestVersion = ++detailRequestVersion.current;
    try {
      const [nextDetail, profiles] = await Promise.all([
        api<FindingDetail>(`/api/findings/${id}`),
        api<{ authProfiles: AuthProfile[] }>("/api/auth-profiles")
      ]);
      if (requestVersion !== detailRequestVersion.current) return;
      setAuthProfiles(profiles.authProfiles);

      if (detail && detail.id !== nextDetail.id && document.startViewTransition) {
        const transitionVersion = ++detailTransitionVersion.current;
        document.documentElement.classList.add("finding-switch");
        const transition = document.startViewTransition(() => {
          flushSync(() => setDetail(nextDetail));
        });
        void transition.finished.finally(() => {
          if (transitionVersion === detailTransitionVersion.current) {
            document.documentElement.classList.remove("finding-switch");
          }
        });
      } else {
        setDetail(nextDetail);
      }
      setError("");
      setActionError("");
    } catch (err) {
      if (requestVersion !== detailRequestVersion.current) return;
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function loadFindings(page = 1, append = false) {
    const requestVersion = ++findingsRequestVersion.current;
    setFindingsLoading(true);
    try {
      const data = await api<FindingListResponse>(`/api/findings?${sideFindingsParams(sideSortMode, page).toString()}`);
      if (requestVersion !== findingsRequestVersion.current) return;
      if (!data.pagination) throw new Error("Findings pagination is unavailable.");
      setFindings((current) => append
        ? [...new Map([...current, ...data.findings].map((finding) => [finding.id, finding])).values()]
        : data.findings);
      setFindingsPagination(data.pagination);
      setFindingsError("");
    } catch (err) {
      if (requestVersion === findingsRequestVersion.current) setFindingsError(err instanceof Error ? err.message : String(err));
    } finally {
      if (requestVersion === findingsRequestVersion.current) setFindingsLoading(false);
    }
  }

  async function loadIntegrationSettings() {
    try {
      const [settings, profiles] = await Promise.all([
        api<Settings>("/api/settings"),
        api<{ authProfiles: AuthProfile[] }>("/api/auth-profiles")
      ]);
      setIntegrationSettings(settings);
      setAuthProfiles(profiles.authProfiles);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }

  useEffect(() => {
    setReproStarting(false);
    setSelectedEvidenceId("");
    setActiveReproStep(null);
    void load();
  }, [id]);

  useEffect(() => {
    setFindings([]);
    setFindingsPagination({ page: 1, pageSize: 0, total: 0, totalPages: 1 });
    void loadFindings();
  }, [sideSortMode]);

  useEffect(() => {
    void loadIntegrationSettings();
    const refreshIntegrations = () => void loadIntegrationSettings();
    window.addEventListener("focus", refreshIntegrations);
    return () => window.removeEventListener("focus", refreshIntegrations);
  }, []);

  useEffect(() => {
    localStorage.setItem(theaterModeStorageKey, String(theaterMode));
  }, [theaterMode]);

  useLayoutEffect(() => {
    const list = reproStepsListRef.current;
    const row = list?.querySelector<HTMLElement>(`[data-repro-step-row="${activeReproStep}"]`);
    if (!list || !row) {
      setReproStepHighlight(null);
      return;
    }
    const update = () => setReproStepHighlight({ top: row.offsetTop, height: row.offsetHeight });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(list);
    return () => observer.disconnect();
  }, [activeReproStep, detail?.reproSteps.length, id, theaterMode]);

  useEffect(() => {
    const latestRunPending = detail?.latestReproRun && !detail.latestReproRun.finishedAt;
    const replacementPending = detail?.latestReproReplacementRun && !detail.latestReproReplacementRun.finishedAt;
    if (!latestRunPending && !replacementPending) return;
    const timer = window.setInterval(() => void load(), 2000);
    return () => window.clearInterval(timer);
  }, [id, detail?.latestReproRun?.id, detail?.latestReproRun?.finishedAt, detail?.latestReproReplacementRun?.id, detail?.latestReproReplacementRun?.finishedAt]);

  useEffect(() => {
    setDurationNow(Date.now());
    const timer = window.setInterval(() => setDurationNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [id, detail?.latestReproRun?.id, detail?.latestReproRun?.finishedAt]);

  if (error) return <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</div>;
  if (!detail) {
    return (
      <div className="space-y-4">
        {transitionTitle && (
          <h1 id="finding-detail-title" className="finding-transition-target text-2xl font-semibold tracking-normal text-slate-950">
            <InlineCodeText>{transitionTitle}</InlineCodeText>
          </h1>
        )}
        <Skeleton className="h-96" />
      </div>
    );
  }

  const visibleReproRuns = detail.reproRuns.filter(isVisibleReproRun);
  const evidence = evidenceGroups(detail);
  const selectedEvidence = evidence.find((group) => group.id === selectedEvidenceId) || evidence[evidence.length - 1];
  const selectedArtifact = primaryEvidenceArtifact(selectedEvidence);
  const theaterModeActive = theaterMode && Boolean(selectedArtifact);
  const reproStepTimings = selectedEvidence?.run?.reproStepTimings || [];
  const downloadVideo = selectedArtifact?.kind === "video"
    ? selectedEvidence?.run
      ? selectedArtifact
      : detail.artifacts.find((artifact) => artifact.kind === "download_video") || selectedArtifact
    : null;
  const reproScript = activeReproScript(detail);
  const activeReproRun = detail.latestReproRun && !detail.latestReproRun.finishedAt ? detail.latestReproRun : null;
  const linkedPullRequestRun = detail.reproRuns.find((run) => run.verificationPullRequestUrl);
  const showFixVerifications = hasFixVerifications(visibleReproRuns);
  const linearUnavailable = !detail.linearIssueUrl && !(integrationSettings?.linearConnected && integrationSettings.linearTeamId);
  const githubUnavailable = !detail.githubIssueUrl && !(
    integrationSettings?.githubAppAvailable &&
    integrationSettings.githubConnected &&
    integrationSettings.githubRepository
  );
  const linearIssueActionLabel = linearUnavailable ? "Create Linear issue unavailable: Connect Linear in Settings" : linearBusy ? "Creating Linear issue" : detail.linearIssueUrl ? "Go to Linear issue" : "Create Linear issue";
  const githubIssueActionLabel = githubUnavailable ? "Create GitHub issue unavailable: Connect GitHub in Settings" : githubBusy ? "Creating GitHub issue" : detail.githubIssueUrl ? "Go to GitHub issue" : "Create GitHub issue";
  const authUnavailableReason = reproUnavailableReason(detail, authProfiles, integrationSettings);
  const authenticationValue = !detail.requiresAuth
    ? "none"
    : detail.authProfileId
      ? `profile:${detail.authProfileId}`
      : "Authentication profile missing";
  const authenticationOptions = [
    { value: "none", label: "Logged out" },
    ...authProfiles.filter((profile) => profile.status === "ready" || profile.id === detail.authProfileId).map((profile) => ({
      value: `profile:${profile.id}`,
      label: profile.name
    }))
  ];
  const authenticationLabel = authenticationOptions.find(({ value }) => value === authenticationValue)?.label || authenticationValue;
  const agentHandoff = buildAgentHandoff({
    findingId: detail.id,
    bugsprayOrigin: window.location.origin,
    repository: integrationSettings?.githubRepository
  });

  async function patch(update: Partial<Finding>) {
    if (!detail) return;
    await api<Finding>(`/api/findings/${detail.id}`, {
      method: "PATCH",
      body: JSON.stringify(update)
    });
    await load();
    await loadFindings();
  }

  async function deleteFalsePositiveFeedback() {
    if (!window.confirm("Delete this false positive feedback and reopen the finding?")) return;
    setActionError("");
    try {
      await patch({ status: "open", falsePositiveFeedback: null });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }

  async function runRepro() {
    if (!detail) return;
    setReproStarting(true);
    try {
      await api<{ reproRunId: string }>(`/api/findings/${detail.id}/repro`, { method: "POST" });
      await load();
      await loadFindings();
    } finally {
      setReproStarting(false);
    }
  }

  async function stopRepro() {
    if (!activeReproRun) return;
    setReproStopping(true);
    setActionError("");
    try {
      await api<{ cancelled: boolean }>(`/api/repro-runs/${activeReproRun.id}`, { method: "DELETE" });
      await load();
      await loadFindings();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setReproStopping(false);
    }
  }

  async function updateAuthentication(value: string) {
    try {
      if (value === "none") await patch({ requiresAuth: false, authProfileId: null });
      else await patch({ requiresAuth: true, authProfileId: value.replace(/^profile:/, "") });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }

  async function openLinearIssue() {
    if (!detail) return;
    if (detail.linearIssueUrl) {
      window.open(detail.linearIssueUrl, "_blank", "noopener");
      return;
    }
    const popup = window.open("about:blank", "_blank");
    setLinearBusy(true);
    setActionError("");
    try {
      const result = await api<{ created: boolean; issue: LinearIssueLink }>(`/api/findings/${detail.id}/linear`, {
        method: "POST"
      });
      if (popup) {
        popup.opener = null;
        popup.location.href = result.issue.url;
      } else {
        window.open(result.issue.url, "_blank", "noopener");
      }
      await load();
      await loadFindings();
    } catch (err) {
      popup?.close();
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setLinearBusy(false);
    }
  }

  async function openGitHubIssue() {
    if (!detail) return;
    if (detail.githubIssueUrl) {
      window.open(detail.githubIssueUrl, "_blank", "noopener");
      return;
    }
    const popup = window.open("about:blank", "_blank");
    setGithubBusy(true);
    setActionError("");
    try {
      const result = await api<{ created: boolean; issue: GitHubIssueLink }>(`/api/findings/${detail.id}/github`, {
        method: "POST"
      });
      if (popup) {
        popup.opener = null;
        popup.location.href = result.issue.url;
      } else {
        window.open(result.issue.url, "_blank", "noopener");
      }
      await load();
      await loadFindings();
    } catch (err) {
      popup?.close();
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setGithubBusy(false);
    }
  }

  function toggleTheaterMode() {
    const panel = document.getElementById("finding-video-panel");
    if (!panel || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      theaterAnimation.current?.cancel();
      theaterAnimation.current = null;
      setTheaterMode((enabled) => !enabled);
      return;
    }

    const from = panel.getBoundingClientRect();
    theaterAnimation.current?.cancel();
    flushSync(() => setTheaterMode((enabled) => !enabled));
    const to = panel.getBoundingClientRect();
    theaterAnimation.current = panel.animate([
      { transform: theaterPanelTransform(from, to), transformOrigin: "top left" },
      { transform: "none", transformOrigin: "top left" }
    ], { duration: 180, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
  }

  function seekToReproStep(timing: ReproStepTiming) {
    const video = findingVideoRef.current;
    if (!video) return;
    video.currentTime = timing.startMs / MILLISECONDS_PER_SECOND;
    setActiveReproStep(timing.index);
    setControlsRequest((current) => current + 1);
  }

  return (
    <div className={cn("grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4", !theaterModeActive && "xl:grid-cols-[300px_minmax(0,1fr)]")}>
      {!theaterModeActive && (
        <FindingsSideNav
          findings={findings}
          currentFinding={detail}
          error={findingsError}
          loading={findingsLoading}
          pagination={findingsPagination}
          sortMode={sideSortMode}
          onSortChange={setSideSortMode}
          onShowMore={() => void loadFindings(findingsPagination.page + 1, true)}
        />
      )}
      <div className="finding-detail-panel content-reveal min-w-0 space-y-4">
        <header className="space-y-3" aria-labelledby="finding-detail-title">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <h1
                id="finding-detail-title"
                className={cn("text-2xl font-semibold tracking-normal text-slate-950", transitionTitle && "finding-transition-target")}
              >
                <InlineCodeText>{detail.title}</InlineCodeText>
              </h1>
            </div>
            <FindingTags tags={detail.tags} />
            <div className="flex flex-wrap gap-3 text-sm text-slate-500">
              <span>{formatDate(detail.createdAt)}</span>
              <span>{detail.agentName || "Unknown agent"}</span>
              {detail.url && (
                <a className="inline-flex items-center gap-1 text-slate-700 hover:underline" href={detail.url} target="_blank" rel="noreferrer">
                  {detail.url}
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              )}
              {linkedPullRequestRun && <PullRequestLink run={linkedPullRequestRun} header />}
            </div>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <AgentHandoffMenu key={detail.id} handoff={agentHandoff} onError={setActionError} />
            <MenuSelect
              value={authenticationValue}
              options={authenticationOptions}
              onValueChange={(value) => void updateAuthentication(value)}
              align="right"
              triggerContent={<CircleUserRound className="h-4 w-4" aria-hidden="true" />}
              menuWidth={192}
              aria-label={`Authentication: ${authenticationLabel}`}
            />
            <span title={linearIssueActionLabel}>
              <Button
                variant="secondary"
                className="!gap-1.5 !px-2"
                disabled={linearBusy || linearUnavailable}
                aria-label={linearIssueActionLabel}
                onClick={() => void openLinearIssue()}
              >
                <svg aria-hidden="true" className="h-4 w-4 shrink-0" viewBox="0 0 100 100" fill="currentColor">
                  <path d="M1.22541 61.5228c-.2225-.9485.90748-1.5459 1.59638-.857L39.3342 97.1782c.6889.6889.0915 1.8189-.857 1.5964C20.0515 94.4522 5.54779 79.9485 1.22541 61.5228ZM.00189135 46.8891c-.01764375.2833.08887215.5599.28957165.7606L52.3503 99.7085c.2007.2007.4773.3075.7606.2896 2.3692-.1476 4.6938-.46 6.9624-.9259.7645-.157 1.0301-1.0963.4782-1.6481L2.57595 39.4485c-.55186-.5519-1.49117-.2863-1.648174.4782-.465915 2.2686-.77832 4.5932-.92588465 6.9624ZM4.21093 29.7054c-.16649.3738-.08169.8106.20765 1.1l64.77602 64.776c.2894.2894.7262.3742 1.1.2077 1.7861-.7956 3.5171-1.6927 5.1855-2.684.5521-.328.6373-1.0867.1832-1.5407L8.43566 24.3367c-.45409-.4541-1.21271-.3689-1.54074.1832-.99132 1.6684-1.88843 3.3994-2.68399 5.1855ZM12.6587 18.074c-.3701-.3701-.393-.9637-.0443-1.3541C21.7795 6.45931 35.1114 0 49.9519 0 77.5927 0 100 22.4073 100 50.0481c0 14.8405-6.4593 28.1724-16.7199 37.3375-.3903.3487-.984.3258-1.3542-.0443L12.6587 18.074Z" />
                </svg>
                {linearBusy ? <LoaderCircle className="h-3.5 w-3.5 animate-spin text-slate-500" aria-hidden="true" /> : detail.linearIssueUrl ? <ExternalLink className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" /> : <Plus className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />}
              </Button>
            </span>
            <span title={githubIssueActionLabel}>
              <Button
                variant="secondary"
                className="!gap-1.5 !px-2"
                disabled={githubBusy || githubUnavailable}
                aria-label={githubIssueActionLabel}
                onClick={() => void openGitHubIssue()}
              >
                <svg aria-hidden="true" className="h-4 w-4 shrink-0" viewBox="0 0 98 96" fill="currentColor">
                  <path d="M41.4395 69.3848C28.8066 67.8535 19.9062 58.7617 19.9062 46.9902C19.9062 42.2051 21.6289 37.0371 24.5 33.5918C23.2559 30.4336 23.4473 23.7344 24.8828 20.959C28.7109 20.4805 33.8789 22.4902 36.9414 25.2656C40.5781 24.1172 44.4062 23.543 49.0957 23.543C53.7852 23.543 57.6133 24.1172 61.0586 25.1699C64.0254 22.4902 69.2891 20.4805 73.1172 20.959C74.457 23.543 74.6484 30.2422 73.4043 33.4961C76.4668 37.1328 78.0937 42.0137 78.0937 46.9902C78.0937 58.7617 69.1934 67.6621 56.3691 69.2891C59.623 71.3945 61.8242 75.9883 61.8242 81.252V91.2051C61.8242 94.0762 64.2168 95.7031 67.0879 94.5547C84.4102 87.9512 98 70.6289 98 49.1914C98 22.1074 75.9883 0 48.9043 0C21.8203 0 0 22.1074 0 49.1914C0 70.4375 13.4941 88.0469 31.6777 94.6504C34.2617 95.6074 36.75 93.8848 36.75 91.3008V83.6445C35.4102 84.2188 33.6875 84.6016 32.1562 84.6016C25.8398 84.6016 22.1074 81.1563 19.4277 74.7441C18.375 72.1602 17.2266 70.6289 15.0254 70.3418C13.877 70.2461 13.4941 69.7676 13.4941 69.1934C13.4941 68.0449 15.4082 67.1836 17.3223 67.1836C20.0977 67.1836 22.4902 68.9063 24.9785 72.4473C26.8926 75.2227 28.9023 76.4668 31.2949 76.4668C33.6875 76.4668 35.2187 75.6055 37.4199 73.4043C39.0469 71.7773 40.291 70.3418 41.4395 69.3848Z" />
                </svg>
                {githubBusy ? <LoaderCircle className="h-3.5 w-3.5 animate-spin text-slate-500" aria-hidden="true" /> : detail.githubIssueUrl ? <ExternalLink className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" /> : <Plus className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />}
              </Button>
            </span>
            <div className="flex gap-2">
              <SeveritySelect
                severity={detail.severity}
                onChange={(severity) => {
                  setActionError("");
                  return patch({ severity });
                }}
                onError={(err) => setActionError(err instanceof Error ? err.message : String(err))}
                aria-label="Update finding severity"
              />
              <StatusSelect
                align="right"
                triggerContent={<CircleUserRound className="h-4 w-4" aria-hidden="true" />}
                menuWidth={192}
                aria-label={`Authentication: ${authenticationLabel}`}
              />
              <span title={linearUnavailable ? "Connect Linear in Settings to create an issue" : undefined}>
                <Button
                  variant="secondary"
                  disabled={linearBusy || linearUnavailable}
                  aria-label={linearUnavailable ? "Create Linear issue unavailable: Connect Linear in Settings" : linearBusy ? "Creating Linear issue" : detail.linearIssueUrl ? "Go to Linear issue" : "Create Linear issue"}
                  onClick={() => void openLinearIssue()}
                >
                  <svg aria-hidden="true" className="h-4 w-4" viewBox="0 0 100 100" fill="currentColor">
                    <path d="M1.22541 61.5228c-.2225-.9485.90748-1.5459 1.59638-.857L39.3342 97.1782c.6889.6889.0915 1.8189-.857 1.5964C20.0515 94.4522 5.54779 79.9485 1.22541 61.5228ZM.00189135 46.8891c-.01764375.2833.08887215.5599.28957165.7606L52.3503 99.7085c.2007.2007.4773.3075.7606.2896 2.3692-.1476 4.6938-.46 6.9624-.9259.7645-.157 1.0301-1.0963.4782-1.6481L2.57595 39.4485c-.55186-.5519-1.49117-.2863-1.648174.4782-.465915 2.2686-.77832 4.5932-.92588465 6.9624ZM4.21093 29.7054c-.16649.3738-.08169.8106.20765 1.1l64.77602 64.776c.2894.2894.7262.3742 1.1.2077 1.7861-.7956 3.5171-1.6927 5.1855-2.684.5521-.328.6373-1.0867.1832-1.5407L8.43566 24.3367c-.45409-.4541-1.21271-.3689-1.54074.1832-.99132 1.6684-1.88843 3.3994-2.68399 5.1855ZM12.6587 18.074c-.3701-.3701-.393-.9637-.0443-1.3541C21.7795 6.45931 35.1114 0 49.9519 0 77.5927 0 100 22.4073 100 50.0481c0 14.8405-6.4593 28.1724-16.7199 37.3375-.3903.3487-.984.3258-1.3542-.0443L12.6587 18.074Z" />
                  </svg>
                  {linearBusy ? "Creating issue…" : detail.linearIssueUrl ? "Go to issue" : "Create issue"}
                </Button>
              </span>
              <span title={githubUnavailable ? "Connect GitHub in Settings to create an issue" : undefined}>
                <Button
                  variant="secondary"
                  disabled={githubBusy || githubUnavailable}
                  aria-label={githubUnavailable ? "Create GitHub issue unavailable: Connect GitHub in Settings" : githubBusy ? "Creating GitHub issue" : detail.githubIssueUrl ? "Go to GitHub issue" : "Create GitHub issue"}
                  onClick={() => void openGitHubIssue()}
                >
                  <svg aria-hidden="true" className="h-4 w-4" viewBox="0 0 98 96" fill="currentColor">
                    <path d="M41.4395 69.3848C28.8066 67.8535 19.9062 58.7617 19.9062 46.9902C19.9062 42.2051 21.6289 37.0371 24.5 33.5918C23.2559 30.4336 23.4473 23.7344 24.8828 20.959C28.7109 20.4805 33.8789 22.4902 36.9414 25.2656C40.5781 24.1172 44.4062 23.543 49.0957 23.543C53.7852 23.543 57.6133 24.1172 61.0586 25.1699C64.0254 22.4902 69.2891 20.4805 73.1172 20.959C74.457 23.543 74.6484 30.2422 73.4043 33.4961C76.4668 37.1328 78.0937 42.0137 78.0937 46.9902C78.0937 58.7617 69.1934 67.6621 56.3691 69.2891C59.623 71.3945 61.8242 75.9883 61.8242 81.252V91.2051C61.8242 94.0762 64.2168 95.7031 67.0879 94.5547C84.4102 87.9512 98 70.6289 98 49.1914C98 22.1074 75.9883 0 48.9043 0C21.8203 0 0 22.1074 0 49.1914C0 70.4375 13.4941 88.0469 31.6777 94.6504C34.2617 95.6074 36.75 93.8848 36.75 91.3008V83.6445C35.4102 84.2188 33.6875 84.6016 32.1562 84.6016C25.8398 84.6016 22.1074 81.1563 19.4277 74.7441C18.375 72.1602 17.2266 70.6289 15.0254 70.3418C13.877 70.2461 13.4941 69.7676 13.4941 69.1934C13.4941 68.0449 15.4082 67.1836 17.3223 67.1836C20.0977 67.1836 22.4902 68.9063 24.9785 72.4473C26.8926 75.2227 28.9023 76.4668 31.2949 76.4668C33.6875 76.4668 35.2187 75.6055 37.4199 73.4043C39.0469 71.7773 40.291 70.3418 41.4395 69.3848Z" />
                  </svg>
                  {githubBusy ? "Creating issue…" : detail.githubIssueUrl ? "Go to issue" : "Create issue"}
                </Button>
              </span>
              <Button
                className={cn(activeReproRun && "group relative hover:!border-red-700 hover:!bg-red-700")}
                disabled={reproStarting || reproStopping || (!activeReproRun && (!reproScript || Boolean(authUnavailableReason)))}
                title={activeReproRun ? "Stop repro" : !reproScript ? "No Playwright test attached" : authUnavailableReason || undefined}
                aria-label={reproStopping ? "Stopping repro" : activeReproRun ? "Stop repro" : !reproScript ? "Run repro unavailable: No Playwright test attached" : authUnavailableReason ? `Run repro unavailable: ${authUnavailableReason}` : reproStarting ? "Repro starting" : "Run repro"}
                onClick={() => void (activeReproRun ? stopRepro() : runRepro())}
              >
                {reproStopping ? <><span className="repro-running-dot" aria-hidden="true" /> Stopping repro</>
                  : activeReproRun ? <>
                    <span className="inline-flex items-center gap-2 group-hover:invisible group-focus:invisible"><span className="repro-running-dot" aria-hidden="true" /> {pendingReproLabel(activeReproRun.runnerStatus)} repro</span>
                    <span className="absolute hidden items-center gap-2 group-hover:inline-flex group-focus:inline-flex"><Square className="h-3.5 w-3.5 fill-current" /> Stop repro</span>
                  </>
                  : <><Play className="h-4 w-4" /> {reproStarting ? "Starting repro" : "Run repro"}</>}
              </Button>
              <div className="flex gap-2">
                <SeveritySelect
                  severity={detail.severity}
                  onChange={(severity) => {
                    setActionError("");
                    return patch({ severity });
                  }}
                  onError={(err) => setActionError(err instanceof Error ? err.message : String(err))}
                  aria-label="Update finding severity"
                />
                <StatusSelect
                  align="right"
                  value={detail.status}
                  onChange={(nextStatus) => {
                    if (nextStatus === "dismissed") setFalsePositiveMode("mark");
                    else void patch({ status: nextStatus });
                  }}
                  aria-label="Update finding status"
                />
              </div>
            </div>
          </div>
        </header>
        {actionError && <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">{actionError}</div>}
        {detail.falsePositiveFeedback && (
          <Card>
            <CardHeader className="flex items-center justify-between gap-3">
              <CardTitle>False positive feedback</CardTitle>
              <div className="flex items-center gap-1">
                <Button className="w-9 px-0" variant="ghost" data-testid="false-positive-feedback-edit-btn" aria-label="Edit false positive feedback" title="Edit feedback" onClick={() => setFalsePositiveMode("edit")}>
                  <Pencil className="h-4 w-4" aria-hidden="true" />
                </Button>
                <Button className="w-9 px-0" variant="ghost" data-testid="false-positive-feedback-delete-btn" aria-label="Delete false positive feedback" title="Delete feedback" onClick={() => void deleteFalsePositiveFeedback()}>
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                </Button>
              </div>
            </CardHeader>
            <CardContent><p className="whitespace-pre-wrap text-sm leading-6 text-slate-700">{detail.falsePositiveFeedback}</p></CardContent>
          </Card>
        )}

        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_360px] 2xl:grid-cols-[minmax(0,1fr)_400px]">
          <Card id="finding-video-panel">
            <CardTitle className="sr-only">Evidence</CardTitle>
            <CardContent className="space-y-4">
              {selectedEvidence && selectedArtifact && (
                <div className="space-y-3">
                  <EvidenceStrip
                    groups={evidence}
                    selectedId={selectedEvidence.id}
                    onSelect={(group) => {
                      setSelectedEvidenceId(group.id);
                      setActiveReproStep(null);
                    }}
                  />
                  <FindingVideo
                    key={selectedArtifact.id}
                    artifact={selectedArtifact}
                    downloadArtifact={downloadVideo!}
                    theaterMode={theaterModeActive}
                    onToggleTheater={toggleTheaterMode}
                    videoRef={findingVideoRef}
                    stepTimings={reproStepTimings}
                    controlsRequest={controlsRequest}
                    onActiveStepChange={setActiveReproStep}
                  />
                  <EvidenceDetails group={selectedEvidence} now={durationNow} />
                </div>
              )}
              {!selectedEvidence && <EmptyState>No video was uploaded for this finding.</EmptyState>}
            </CardContent>
          </Card>

          <div className="space-y-4 lg:row-span-2">
            <Card>
              <CardContent>
                <h2 className="text-sm font-semibold text-slate-950">Reproduction steps</h2>
                <div className="relative mt-3">
                  <div
                    data-repro-step-highlight
                    className={cn(
                      "pointer-events-none absolute inset-x-0 top-0 rounded-md bg-red-50 transition-[height,transform,opacity] duration-300 ease-out motion-reduce:transition-none",
                      reproStepHighlight ? "opacity-100" : "opacity-0"
                    )}
                    style={reproStepHighlight ? {
                      height: reproStepHighlight.height,
                      transform: `translateY(${reproStepHighlight.top}px)`
                    } : undefined}
                    aria-hidden="true"
                  />
                  <ol ref={reproStepsListRef} className="relative space-y-2 text-sm text-slate-700">
                    {detail.reproSteps.map((step, index) => {
                      const timing = reproStepTimings.find((candidate) => candidate.index === index + 1);
                      return (
                        <li
                          key={`${step}-${index}`}
                          data-repro-step-row={timing?.index}
                          className={cn(
                            "rounded-md transition-colors",
                            timing?.index === activeReproStep && "text-red-950"
                          )}
                        >
                          {timing ? (
                            <button
                              type="button"
                              className="grid w-full grid-cols-[2rem_minmax(0,1fr)_auto] items-start gap-2 rounded-md px-2 py-1 text-left hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500"
                              onClick={() => seekToReproStep(timing)}
                              aria-current={timing.index === activeReproStep ? "step" : undefined}
                              aria-label={`Jump to repro step ${timing.index} at ${formatVideoTime(timing.startMs / MILLISECONDS_PER_SECOND)}`}
                            >
                              <span className="text-right font-bold" aria-hidden="true">{index + 1}.</span>
                              <span><InlineCodeText>{step}</InlineCodeText></span>
                              <span className="shrink-0 font-mono text-xs text-slate-500">
                                {formatVideoTime(timing.startMs / MILLISECONDS_PER_SECOND)}
                              </span>
                            </button>
                          ) : (
                            <span className="grid grid-cols-[2rem_minmax(0,1fr)] gap-2 px-2 py-1">
                              <span className="text-right font-bold" aria-hidden="true">{index + 1}.</span>
                              <span><InlineCodeText>{step}</InlineCodeText></span>
                            </span>
                          )}
                        </li>
                      );
                    })}
                  </ol>
                </div>
              </CardContent>
            </Card>
            <Card>
              <CardContent>
                <FindingDescription description={detail.description} />
              </CardContent>
            </Card>
          </div>

          <Card className="min-w-0">
            <CardHeader>
              <div className="flex items-center justify-between gap-3">
                <CardTitle>Repro History</CardTitle>
                <Button
                  className={cn(activeReproRun && "group relative hover:!border-red-700 hover:!bg-red-700")}
                  disabled={reproStarting || reproStopping || (!activeReproRun && (!reproScript || Boolean(authUnavailableReason)))}
                  title={activeReproRun ? "Stop repro" : !reproScript ? "No Playwright test attached" : authUnavailableReason || undefined}
                  aria-label={reproStopping ? "Stopping repro" : activeReproRun ? "Stop repro" : !reproScript ? "Run repro unavailable: No Playwright test attached" : authUnavailableReason ? `Run repro unavailable: ${authUnavailableReason}` : reproStarting ? "Repro starting" : "Run repro"}
                  onClick={() => void (activeReproRun ? stopRepro() : runRepro())}
                >
                  {reproStopping ? <><span className="repro-running-dot" aria-hidden="true" /> Stopping repro</>
                    : activeReproRun ? <>
                      <span className="inline-flex items-center gap-2 group-hover:invisible group-focus:invisible"><span className="repro-running-dot" aria-hidden="true" /> {pendingReproLabel(activeReproRun.runnerStatus)} repro</span>
                      <span className="absolute hidden items-center gap-2 group-hover:inline-flex group-focus:inline-flex"><Square className="h-3.5 w-3.5 fill-current" /> Stop repro</span>
                    </>
                    : <><Play className="h-4 w-4" /> {reproStarting ? "Starting repro" : "Run repro"}</>}
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              {visibleReproRuns.length === 0 ? (
                <EmptyState>No repro runs yet.</EmptyState>
              ) : (
                <div className="overflow-x-auto">
                  <Table>
                    <thead>
                      <tr>
                        <Th>Started</Th>
                        <Th>Outcome</Th>
                        {showFixVerifications && <Th>Fix</Th>}
                        <Th>Summary</Th>
                        <Th>Duration</Th>
                        <Th>Exit code</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleReproRuns.map((run) => {
                        const timestamp = run.startedAt || run.queuedAt;
                        return <tr key={run.id}>
                          <Td className="whitespace-nowrap">
                            {!run.startedAt && "Queued "}<RelativeTimestamp timestamp={timestamp} now={durationNow} />
                          </Td>
                          <Td>{run.outcome ? <OutcomeBadge outcome={run.outcome} /> : <RunningIndicator status={run.runnerStatus} run={run} />}</Td>
                          {showFixVerifications && <Td className="whitespace-nowrap">
                            {run.verificationPullRequestUrl ? (
                              <PullRequestLink run={run} />
                            ) : "—"}
                          </Td>}
                          <Td className="max-w-xl"><InlineCodeText>{run.summary || run.error || pendingReproLabel(run.runnerStatus)}</InlineCodeText></Td>
                          <Td>{duration(run.startedAt || run.queuedAt, run.finishedAt, durationNow)}</Td>
                          <Td>{run.exitCode ?? "N/A"}</Td>
                        </tr>;
                      })}
                    </tbody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
      <FalsePositiveDialog
        finding={falsePositiveMode ? detail : null}
        onClose={() => setFalsePositiveMode(null)}
        onSubmit={(feedback) => patch(falsePositiveMode === "mark"
          ? { status: "dismissed", falsePositiveFeedback: feedback }
          : { falsePositiveFeedback: feedback })}
      />
    </div>
  );
}

function FindingDescription({ description }: { description: string }) {
  return (
    <p className="whitespace-pre-wrap text-sm leading-6 text-slate-700">
      {description.split(/\r?\n/).map((line, index) => {
        const label = descriptionSectionLabel(line);
        const sectionStart = line.length - line.trimStart().length;
        const sectionEnd = sectionStart + (label?.length || 0) + 1;
        return (
          <span key={index}>
            {index > 0 && "\n"}
            {label ? (
              <>
                {line.slice(0, sectionStart)}
                <strong className="font-semibold text-slate-950">{line.slice(sectionStart, sectionEnd)}</strong>
                <InlineCodeText>{line.slice(sectionEnd)}</InlineCodeText>
              </>
            ) : <InlineCodeText>{line}</InlineCodeText>}
          </span>
        );
      })}
    </p>
  );
}

export function InlineCodeText({ children }: { children: string }) {
  return <span className="[overflow-wrap:anywhere]">{children.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").split(/(`[^`\n]+`)/g).map((part, index) => part.startsWith("`") && part.endsWith("`")
    ? <code key={index} className="rounded bg-slate-200 px-1 py-0.5 font-mono text-[0.9em] text-slate-950 ring-1 ring-inset ring-slate-300">{part.slice(1, -1)}</code>
    : part)}</span>;
}

function FalsePositiveDialog({
  finding,
  onClose,
  onSubmit
}: {
  finding: Finding | null;
  onClose: () => void;
  onSubmit: (feedback: string) => Promise<void>;
}) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!finding) return;
    setFeedback(finding.falsePositiveFeedback || "");
    setError("");
    if (!dialogRef.current?.open) dialogRef.current?.showModal();
  }, [finding?.id]);

  function close() {
    dialogRef.current?.close();
    onClose();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = feedback.trim();
    if (!value) {
      setError("Feedback is required.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      await onSubmit(value);
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="motion-dialog w-[min(32rem,calc(100%-2rem))] rounded-lg border border-slate-200 p-0 shadow-xl"
      aria-labelledby="false-positive-title"
      aria-describedby="false-positive-description"
      onCancel={(event) => {
        if (saving) event.preventDefault();
        else onClose();
      }}
    >
      <form onSubmit={(event) => void submit(event)}>
        <div className="space-y-4 p-5">
          <div>
            <h2 id="false-positive-title" className="text-lg font-semibold text-slate-950">False positive feedback</h2>
            <p id="false-positive-description" className="mt-1 text-sm text-slate-600">
              Explain why “{finding && <InlineCodeText>{finding.title}</InlineCodeText>}” is not a bug so future reviews can avoid the same false positive.
            </p>
          </div>
          <label className="block text-sm font-medium text-slate-900" htmlFor="false-positive-feedback">
            Feedback
          </label>
          <textarea
            id="false-positive-feedback"
            className="min-h-32 w-full rounded-md border border-slate-300 px-3 py-2 text-sm outline-none focus:border-slate-400 focus:ring-2 focus:ring-slate-200"
            value={feedback}
            onChange={(event) => setFeedback(event.target.value)}
            placeholder="What made this finding incorrect?"
            autoFocus
            required
          />
          {error && <div className="text-sm text-red-700" role="alert">{error}</div>}
        </div>
        <div className="flex justify-end gap-2 border-t border-slate-200 px-5 py-4">
          <Button type="button" variant="secondary" disabled={saving} onClick={close}>Cancel</Button>
          <Button type="submit" disabled={saving}>{saving ? "Saving" : "Save feedback"}</Button>
        </div>
      </form>
    </dialog>
  );
}

function FindingVideo({
  artifact,
  downloadArtifact,
  theaterMode,
  onToggleTheater,
  videoRef,
  stepTimings,
  controlsRequest,
  onActiveStepChange
}: {
  artifact: Artifact;
  downloadArtifact: Artifact;
  theaterMode: boolean;
  onToggleTheater: () => void;
  videoRef: { current: HTMLVideoElement | null };
  stepTimings: ReproStepTiming[];
  controlsRequest: number;
  onActiveStepChange: (index: number | null) => void;
}) {
  const playerRef = useRef<HTMLDivElement | null>(null);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const speedTriggerRef = useRef<HTMLButtonElement | null>(null);
  const controlsTimerRef = useRef<number | null>(null);
  const handledControlsRequestRef = useRef(controlsRequest);
  const resumeAfterSeekRef = useRef(false);
  const speedSliderOpenRef = useRef(false);
  const [playing, setPlaying] = useState(false);
  const [ended, setEnded] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [videoDuration, setVideoDuration] = useState(0);
  const [progressHoverPercent, setProgressHoverPercent] = useState<number | null>(null);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [hasAudio, setHasAudio] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [speedSliderOpen, setSpeedSliderOpen] = useState(false);
  const [videoFeedback, setVideoFeedback] = useState<{ id: number; value: VideoFeedbackValue } | null>(null);
  const speedSliderId = `video-speed-${artifact.id}`;
  const progressHoverTime = progressHoverPercent === null ? null : videoDuration * progressHoverPercent / 100;
  const activeStepIndex = activeReproStepIndex(stepTimings, currentTime);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    setPlaying(false);
    setEnded(false);
    setCurrentTime(0);
    setVideoDuration(0);
    setHasAudio(false);
    let removeDurationListener: (() => void) | null = null;

    const discoverDuration = () => {
      if (video.duration !== Infinity) return;
      const originalTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
      const wasPaused = video.paused;
      const onDurationChange = () => {
        if (!Number.isFinite(video.duration)) return;
        removeDurationListener?.();
        removeDurationListener = null;
        try {
          video.currentTime = Math.min(originalTime, video.duration);
        } catch {
          video.currentTime = 0;
        }
        if (!wasPaused) void video.play().catch(() => undefined);
      };

      // Some recorded WebMs report Infinity until a seek forces duration discovery.
      video.addEventListener("durationchange", onDurationChange);
      removeDurationListener = () => video.removeEventListener("durationchange", onDurationChange);
      try {
        video.currentTime = Number.MAX_SAFE_INTEGER;
      } catch {
        removeDurationListener();
        removeDurationListener = null;
      }
    };

    const detectAudio = () => {
      const stream = (video as HTMLVideoElement & { captureStream?: () => MediaStream }).captureStream?.();
      setHasAudio(stream ? stream.getAudioTracks().length > 0 : true);
    };

    if (video.readyState >= 1) {
      discoverDuration();
      detectAudio();
    }
    video.addEventListener("loadedmetadata", discoverDuration);
    video.addEventListener("loadedmetadata", detectAudio);
    return () => {
      video.removeEventListener("loadedmetadata", discoverDuration);
      video.removeEventListener("loadedmetadata", detectAudio);
      removeDurationListener?.();
    };
  }, [artifact.url]);

  useEffect(() => {
    const preview = previewVideoRef.current;
    if (!preview || progressHoverTime === null) return;
    const seek = () => {
      try {
        preview.currentTime = progressHoverTime;
      } catch {
        // The next hover update retries after metadata becomes available.
      }
    };
    if (preview.readyState >= 1) seek();
    else preview.addEventListener("loadedmetadata", seek, { once: true });
    return () => preview.removeEventListener("loadedmetadata", seek);
  }, [artifact.url, progressHoverTime]);

  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const updateProgress = () => {
      if (videoRef.current) setCurrentTime(videoRef.current.currentTime);
      frame = window.requestAnimationFrame(updateProgress);
    };
    frame = window.requestAnimationFrame(updateProgress);
    return () => window.cancelAnimationFrame(frame);
  }, [playing]);

  useEffect(() => {
    onActiveStepChange(activeStepIndex);
  }, [activeStepIndex, onActiveStepChange]);

  useEffect(() => {
    if (controlsRequest === handledControlsRequestRef.current) return;
    handledControlsRequestRef.current = controlsRequest;
    showControls(1700);
  }, [controlsRequest]);

  useEffect(() => {
    const updateFullscreen = () => setFullscreen(document.fullscreenElement === playerRef.current);
    const handleShortcut = (event: globalThis.KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable]")) return;
      const shortcut = videoShortcut(event.key);
      if (shortcut === null) return;
      event.preventDefault();
      if (shortcut === "toggle") {
        const resumedWithSpace = event.key === " " && videoRef.current?.paused && !videoRef.current.ended;
        togglePlayback();
        if (resumedWithSpace) showControls(1500);
      } else if (shortcut === "theater") onToggleTheater();
      else if (shortcut === "fullscreen") void toggleFullscreen();
      else if (shortcut === "mute") toggleMute();
      else if (shortcut === "speed-down") changePlaybackRate(-0.25);
      else if (shortcut === "speed-up") changePlaybackRate(0.25);
      else seekBy(shortcut);
    };
    document.addEventListener("fullscreenchange", updateFullscreen);
    window.addEventListener("keydown", handleShortcut);
    return () => {
      document.removeEventListener("fullscreenchange", updateFullscreen);
      window.removeEventListener("keydown", handleShortcut);
      if (controlsTimerRef.current !== null) window.clearTimeout(controlsTimerRef.current);
    };
  }, []);

  function showControls(durationMs = 3000) {
    setControlsVisible(true);
    if (controlsTimerRef.current !== null) window.clearTimeout(controlsTimerRef.current);
    controlsTimerRef.current = window.setTimeout(() => {
      if (!speedSliderOpenRef.current) setControlsVisible(false);
    }, durationMs);
  }

  function handleSpeedSliderToggle(panel: HTMLDivElement) {
    const open = panel.matches(":popover-open");
    speedSliderOpenRef.current = open;
    setSpeedSliderOpen(open);
    if (controlsTimerRef.current !== null) window.clearTimeout(controlsTimerRef.current);
    if (open) setControlsVisible(true);
    else showControls();

    const trigger = speedTriggerRef.current;
    if (!open || !trigger) return;
    const triggerRect = trigger.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    const padding = 8;
    const centeredLeft = triggerRect.left + (triggerRect.width - panelRect.width) / 2;
    panel.style.left = `${Math.min(Math.max(padding, centeredLeft), window.innerWidth - panelRect.width - padding)}px`;
    panel.style.top = `${Math.max(padding, triggerRect.top - panelRect.height - 8)}px`;
  }

  function togglePlayback() {
    const video = videoRef.current;
    if (!video) return;
    showControls();
    if (video.paused) {
      showVideoFeedback("play");
      if (video.ended || video.currentTime >= video.duration) {
        setEnded(false);
        video.currentTime = 0;
        setCurrentTime(0);
      }
      void video.play().catch(() => setPlaying(false));
    } else {
      showVideoFeedback("pause");
      video.pause();
    }
  }

  function seekBy(seconds: number) {
    const video = videoRef.current;
    if (!video || !Number.isFinite(video.duration)) return;
    const time = Math.min(video.duration, Math.max(0, video.currentTime + seconds));
    video.currentTime = time;
    setEnded(false);
    setCurrentTime(time);
    showVideoFeedback(seconds);
    showControls();
  }

  function startProgressSeek() {
    const video = videoRef.current;
    if (!video) return;
    resumeAfterSeekRef.current = !video.paused;
    video.pause();
  }

  function finishProgressSeek() {
    const video = videoRef.current;
    const resume = resumeAfterSeekRef.current;
    resumeAfterSeekRef.current = false;
    if (video && resume) void video.play().catch(() => setPlaying(false));
  }

  function changePlaybackRate(delta: number) {
    const video = videoRef.current;
    if (!video) return;
    const nextRate = nextVideoPlaybackRate(video.playbackRate, delta);
    video.playbackRate = nextRate;
    setPlaybackRate(nextRate);
    showVideoFeedback(`${nextRate}x`);
    showControls();
  }

  function showVideoFeedback(value: VideoFeedbackValue) {
    setVideoFeedback((current) => ({ id: (current?.id ?? 0) + 1, value }));
  }

  function toggleMute() {
    const video = videoRef.current;
    if (!video) return;
    if (video.muted || video.volume === 0) {
      video.muted = false;
      if (video.volume === 0) video.volume = 1;
    } else {
      video.muted = true;
    }
    setMuted(video.muted);
    showVideoFeedback(video.muted ? "mute" : "unmute");
    showControls();
  }

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await playerRef.current?.requestFullscreen();
    } catch {
      // Fullscreen can be denied by the browser or host environment.
    }
  }

  const progressPercent = videoDuration ? Math.min(currentTime / videoDuration * 100, 100) : 0;
  const progressPreviewEnd = progressHoverPercent !== null && progressHoverPercent > progressPercent ? progressHoverPercent : progressPercent;
  const controlButtonClass = "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-white hover:bg-white/15 focus:outline-none focus-visible:ring-2 focus-visible:ring-white/70";

  return (
    <div
      ref={playerRef}
      className="relative overflow-hidden rounded-md bg-black"
      onPointerMove={() => showControls()}
      onPointerDown={() => showControls()}
      onPointerLeave={() => {
        if (controlsTimerRef.current !== null) window.clearTimeout(controlsTimerRef.current);
        if (!speedSliderOpenRef.current) setControlsVisible(false);
      }}
      onFocusCapture={() => showControls()}
      onKeyDownCapture={() => showControls()}
    >
      <video
        ref={videoRef}
        className={cn("aspect-video w-full bg-black", fullscreen && "h-full aspect-auto object-contain")}
        src={artifact.url}
        preload="metadata"
        playsInline
        onClick={togglePlayback}
        onDoubleClick={() => void toggleFullscreen()}
        onPlay={() => {
          setPlaying(true);
          setEnded(false);
        }}
        onPause={() => setPlaying(false)}
        onEnded={(event) => {
          setPlaying(false);
          setEnded(true);
          setCurrentTime(event.currentTarget.duration);
        }}
        onTimeUpdate={(event) => {
          setCurrentTime(event.currentTarget.currentTime);
          if (event.currentTarget.currentTime < event.currentTarget.duration) setEnded(false);
        }}
        onLoadedMetadata={(event) => setVideoDuration(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : 0)}
        onDurationChange={(event) => setVideoDuration(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : 0)}
        onVolumeChange={(event) => {
          setVolume(event.currentTarget.volume);
          setMuted(event.currentTarget.muted);
        }}
        onRateChange={(event) => setPlaybackRate(event.currentTarget.playbackRate)}
      />
      {ended && (
        <button
          type="button"
          data-video-replay
          className="absolute left-1/2 top-1/2 z-10 flex h-16 w-16 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-black/50 text-white shadow-lg transition hover:bg-black/[0.65] focus:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
          onClick={togglePlayback}
          aria-label="Replay video"
          title="Replay"
        >
          <RotateCcw className="h-7 w-7" />
        </button>
      )}
      {videoFeedback && (
        <div
          key={videoFeedback.id}
          data-video-feedback={videoFeedback.value}
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute top-1/2 z-10 -translate-y-1/2",
            typeof videoFeedback.value === "number"
              ? videoFeedback.value < 0 ? "left-[15%]" : "right-[15%]"
              : "left-1/2 -translate-x-1/2"
          )}
        >
          <div
            className="video-feedback-bubble flex h-16 min-w-16 items-center justify-center rounded-full bg-black/60 px-3 text-white shadow-lg"
            onAnimationEnd={() => setVideoFeedback(null)}
          >
            {videoFeedback.value === "play" ? <Play className="h-7 w-7 fill-current" />
              : videoFeedback.value === "pause" ? <Pause className="h-7 w-7 fill-current" />
              : videoFeedback.value === "mute" ? <VolumeX className="h-7 w-7" />
              : videoFeedback.value === "unmute" ? <Volume2 className="h-7 w-7" />
              : typeof videoFeedback.value === "number"
                ? <span className="text-sm font-semibold tabular-nums">{videoFeedback.value > 0 ? "+" : ""}{videoFeedback.value}s</span>
                : <span className="text-sm font-semibold tabular-nums">{videoFeedback.value}</span>}
          </div>
        </div>
      )}
      <div className={cn(
        "absolute inset-x-0 bottom-0 px-3 pb-3 pt-10 text-white transition-opacity duration-200",
        controlsVisible ? "opacity-100" : "pointer-events-none opacity-0"
      )}>
        <div className="video-progress-shell group relative flex h-7 items-center">
          {progressHoverTime !== null && videoDuration > 0 && (
            <div
              data-video-frame-preview
              className="pointer-events-none absolute bottom-full z-20 mb-2 w-[17rem] -translate-x-1/2 overflow-hidden rounded-md border border-white/20 bg-black shadow-xl"
              style={{ left: `clamp(8.5rem, ${progressHoverPercent ?? 0}%, calc(100% - 8.5rem))` }}
            >
              <video ref={previewVideoRef} className="aspect-video w-full object-contain" src={artifact.url} preload="metadata" muted playsInline aria-hidden="true" />
              <span className="absolute bottom-1 left-1/2 -translate-x-1/2 rounded bg-black/75 px-1.5 py-0.5 text-[10px] tabular-nums text-white">
                {formatVideoTime(progressHoverTime)}
              </span>
            </div>
          )}
          <input
            className="video-progress h-7 w-full cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-white/70 disabled:cursor-not-allowed disabled:opacity-50"
            type="range"
            min="0"
            max={videoDuration || 0}
            step="any"
            value={videoDuration ? Math.min(currentTime, videoDuration) : 0}
            style={{
              backgroundImage: `linear-gradient(to right, #ef4444 ${progressPercent}%, #b8b8b8 ${progressPercent}%, #b8b8b8 ${progressPreviewEnd}%, #8c8b8b ${progressPreviewEnd}%)`
            }}
            disabled={!videoDuration}
            onPointerDown={(event) => {
              event.currentTarget.setPointerCapture(event.pointerId);
              startProgressSeek();
            }}
            onPointerUp={(event) => {
              event.currentTarget.blur();
              finishProgressSeek();
            }}
            onPointerCancel={finishProgressSeek}
            onPointerMove={(event) => {
              const bounds = event.currentTarget.getBoundingClientRect();
              setProgressHoverPercent(Math.min(100, Math.max(0, (event.clientX - bounds.left) / bounds.width * 100)));
            }}
            onPointerLeave={() => setProgressHoverPercent(null)}
            onChange={(event) => {
              const time = Number(event.target.value);
              if (videoRef.current) videoRef.current.currentTime = time;
              setEnded(false);
              setCurrentTime(time);
            }}
            aria-label="Video progress"
          />
          {videoDuration > 0 && stepTimings.map((timing) => {
            const time = timing.startMs / MILLISECONDS_PER_SECOND;
            const percent = Math.min(100, Math.max(0, time / videoDuration * 100));
            const reached = timing.startMs <= currentTime * MILLISECONDS_PER_SECOND;
            return (
              <button
                key={timing.index}
                type="button"
                data-repro-step-marker={timing.index}
                className="group/marker absolute top-1/2 z-10 flex h-7 w-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-white"
                style={{ left: `clamp(0.875rem, ${percent}%, calc(100% - 0.875rem))` }}
                onClick={() => {
                  if (videoRef.current) videoRef.current.currentTime = time;
                  setEnded(false);
                  setCurrentTime(time);
                  showControls();
                }}
                aria-label={`Jump to repro step ${timing.index} at ${formatVideoTime(time)}`}
                aria-current={activeStepIndex === timing.index ? "step" : undefined}
                title={`Repro step ${timing.index} · ${formatVideoTime(time)}`}
              >
                <span
                  data-repro-step-tooltip={timing.index}
                  className={cn(
                  "pointer-events-none absolute bottom-full mb-1 whitespace-nowrap rounded-md border border-white/15 bg-slate-950/95 px-2 py-1 text-[10px] font-medium text-white opacity-0 shadow-lg transition duration-150 group-hover/marker:-translate-y-0.5 group-hover/marker:opacity-100 group-focus-visible/marker:-translate-y-0.5 group-focus-visible/marker:opacity-100",
                  percent < 8 ? "left-0" : percent > 92 ? "right-0" : "left-1/2 -translate-x-1/2"
                )} aria-hidden="true">
                  Step {timing.index} <span className="ml-1 font-mono text-slate-300">{formatVideoTime(time)}</span>
                </span>
                <span className={cn(
                  "inline-flex h-1 rounded-[1px] shadow-[0_0_0_1px_rgba(0,0,0,0.4)] transition-all group-hover:h-2",
                  activeStepIndex === timing.index
                    ? "w-1.5 bg-white ring-1 ring-red-500 group-hover:w-2"
                    : reached ? "w-1.5 bg-white group-hover:w-2" : "w-1 bg-red-500"
                )} aria-hidden="true" />
              </button>
            );
          })}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button type="button" className={cn(controlButtonClass, "bg-black/50 hover:!bg-black/70")} onClick={togglePlayback} aria-label={playing ? "Pause video" : ended ? "Replay video" : "Play video"} title={playing ? "Pause" : ended ? "Replay" : "Play"}>
            {playing ? <Pause className="h-4 w-4" /> : ended ? <RotateCcw className="h-4 w-4" /> : <Play className="h-4 w-4" />}
          </button>
          <span className="whitespace-nowrap rounded-full bg-black/50 px-2 py-1 text-xs tabular-nums">{formatVideoTime(currentTime)} / {formatVideoTime(videoDuration)}</span>
          <div className="ml-auto flex items-center gap-2 rounded-full bg-black/50">
            {hasAudio && <>
              <button type="button" className={controlButtonClass} onClick={toggleMute} aria-label={muted || volume === 0 ? "Unmute video" : "Mute video"} title={muted || volume === 0 ? "Unmute" : "Mute"}>
                {muted || volume === 0 ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
              </button>
              <input
                className="h-1 w-[55px] cursor-pointer accent-white focus:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
                type="range"
                min="0"
                max="1"
                step="0.05"
                value={muted ? 0 : volume}
                onChange={(event) => {
                  const nextVolume = Number(event.target.value);
                  if (videoRef.current) {
                    videoRef.current.volume = nextVolume;
                    videoRef.current.muted = nextVolume === 0;
                  }
                  setVolume(nextVolume);
                }}
                aria-label="Video volume"
              />
            </>}
            <button
              ref={speedTriggerRef}
              type="button"
              popoverTarget={speedSliderId}
              className="inline-flex h-8 min-w-8 shrink-0 items-center justify-center rounded-full px-2 text-xs text-white outline-none hover:bg-white/15 focus-visible:ring-2 focus-visible:ring-white/70"
              aria-label="Playback speed"
              aria-haspopup="dialog"
              aria-expanded={speedSliderOpen}
            >
              <span className="tabular-nums">{playbackRate}x</span>
            </button>
            <div
              id={speedSliderId}
              popover="auto"
              role="dialog"
              aria-label="Playback speed"
              className="fixed m-0 w-[282px] rounded-md border border-white/15 bg-slate-950 p-3 text-white shadow-xl"
              onToggle={(event) => handleSpeedSliderToggle(event.currentTarget)}
            >
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium">Playback speed</span>
                <span className="tabular-nums">{playbackRate}x</span>
              </div>
              <div className="mt-3 h-4">
                <input
                  className="h-4 w-full cursor-pointer accent-white focus:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
                  type="range"
                  min="0.5"
                  max="3"
                  step="0.25"
                  value={playbackRate}
                  onChange={(event) => {
                    const rate = Number(event.target.value);
                    if (videoRef.current) videoRef.current.playbackRate = rate;
                    setPlaybackRate(rate);
                  }}
                  aria-label="Playback speed slider"
                />
              </div>
              <div className="relative mt-1 h-3 text-[10px] tabular-nums text-slate-400">
                {playbackRates.map((rate, index) => (
                  <span
                    key={rate}
                    className={cn("absolute", index > 0 && (index === playbackRates.length - 1 ? "-translate-x-full" : "-translate-x-1/2"))}
                    style={{ left: `${index * 100 / (playbackRates.length - 1)}%` }}
                  >
                    {rate}x
                  </span>
                ))}
              </div>
            </div>
            <a href={`${downloadArtifact.url}?download=1`} className={controlButtonClass} aria-label="Download video" title="Download video">
              <Download className="h-4 w-4" />
            </a>
            <button
              type="button"
              className={controlButtonClass}
              onClick={onToggleTheater}
              aria-pressed={theaterMode}
              aria-label={theaterMode ? "Exit theater mode" : "Enter theater mode"}
              title={theaterMode ? "Exit theater mode" : "Enter theater mode"}
            >
              <span className="flex h-4 w-5 shrink-0 items-center justify-center gap-0.5 rounded-[3.6px] border border-current">
                <ChevronLeft className="h-3 w-2" />
                <ChevronRight className="h-3 w-2" />
              </span>
            </button>
            <button type="button" className={controlButtonClass} onClick={() => void toggleFullscreen()} aria-label={fullscreen ? "Exit fullscreen" : "Enter fullscreen"} title={fullscreen ? "Exit fullscreen" : "Fullscreen"}>
              {fullscreen ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function FindingsSideNav({
  findings,
  currentFinding,
  error,
  loading,
  pagination,
  sortMode,
  onSortChange,
  onShowMore
}: {
  findings: Finding[];
  currentFinding: Finding;
  error: string;
  loading: boolean;
  pagination: NonNullable<FindingListResponse["pagination"]>;
  sortMode: string;
  onSortChange: (value: string) => void;
  onShowMore: () => void;
}) {
  const visibleFindings = findings.some(({ id }) => id === currentFinding.id) ? findings : [currentFinding, ...findings];
  const remaining = pagination.total - findings.length;

  return (
    <aside className="xl:sticky xl:top-6 xl:self-start">
      <Card>
        <CardHeader>
          <MenuSelect
            className="w-full"
            value={sortMode}
            options={sideSortOptions}
            onValueChange={onSortChange}
            aria-label="Sort side panel findings"
          />
        </CardHeader>
        <CardContent className="max-h-[calc(100vh-9rem)] space-y-2 overflow-auto p-2">
          {error && <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</div>}
          {visibleFindings.map((finding) => (
            <Link
              key={finding.id}
              to={`/findings/${finding.id}`}
              state={{ findingTitle: finding.title, preserveScroll: true }}
              onClick={(event) => {
                if (finding.id === currentFinding.id) event.preventDefault();
              }}
              className={cn(
                "block rounded-md border p-3 text-sm transition hover:border-slate-300 hover:bg-slate-50",
                finding.id === currentFinding.id ? "border-slate-900 bg-slate-50" : "border-transparent"
              )}
            >
              <div className="line-clamp-2 font-medium text-slate-950"><InlineCodeText>{finding.title}</InlineCodeText></div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                <StatusBadge status={finding.status} />
                <SeverityBadge severity={finding.severity} />
                {finding.latestOutcome && <OutcomeBadge outcome={finding.latestOutcome} />}
              </div>
              <FindingTags tags={finding.tags} limit={2} className="mt-2" />
              <div className="mt-2 truncate text-xs text-slate-500">{finding.url || "No URL"}</div>
            </Link>
          ))}
          {loading && pagination.pageSize === 0 && <div role="status" className="p-2 text-center text-xs text-slate-500">Loading findings…</div>}
          {pagination.total > 0 && (
            <div className="space-y-2 p-1 pt-2 text-center">
              <div aria-live="polite" className="text-xs text-slate-500">{Math.min(findings.length, pagination.total)} loaded of {pagination.total}</div>
              {pagination.page < pagination.totalPages && (
                <Button className="w-full" variant="secondary" disabled={loading} onClick={onShowMore}>
                  {loading ? "Loading…" : `Show ${Math.min(pagination.pageSize, remaining)} more`}
                </Button>
              )}
            </div>
          )}
        </CardContent>
      </Card>
    </aside>
  );
}

function EvidenceStrip({ groups, selectedId, onSelect }: { groups: EvidenceGroup[]; selectedId: string; onSelect: (group: EvidenceGroup) => void }) {
  if (groups.length < 2) return null;
  return (
    <div className="flex gap-2 overflow-x-auto pb-1">
      {groups.map((group) => {
        const selected = group.id === selectedId;
        const thumbnail = primaryEvidenceArtifact(group)!;
        const label = evidenceGroupLabel(group);
        return (
          <button
            key={group.id}
            type="button"
            className={cn(
              "flex h-[72px] w-32 shrink-0 overflow-hidden rounded-md border bg-white text-left outline-none transition hover:border-slate-400 focus-visible:ring-2 focus-visible:ring-slate-300",
              selected ? "border-slate-900 ring-1 ring-slate-900" : "border-slate-200"
            )}
            aria-pressed={selected}
            aria-label={`Show ${label.toLowerCase()} evidence from ${formatDate(group.timestamp)}`}
            onClick={() => onSelect(group)}
          >
            <span className="relative h-full w-full bg-black">
              <video className="pointer-events-none h-full w-full object-cover" src={`${thumbnail.url}#t=1`} preload="metadata" muted playsInline aria-hidden="true" />
              <span className="absolute inset-0 flex flex-col items-center justify-end bg-gradient-to-t from-black/85 via-black/10 to-transparent px-2 pb-1.5 text-center text-white">
                <Play className="mb-0.5 h-4 w-4" aria-hidden="true" />
                <span className="w-full truncate text-xs font-medium">{label}</span>
                <span className="w-full truncate text-xs text-white/75">{group.artifacts.length > 1 ? `${group.artifacts.length} files · ` : ""}{formatDate(group.timestamp)}</span>
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function EvidenceDetails({ group, now }: { group: EvidenceGroup; now: number }) {
  const run = group.run;
  return (
    <dl className="grid gap-3 rounded-md border border-slate-200 bg-slate-50 p-3 text-sm sm:grid-cols-2 xl:grid-cols-5">
      {run?.verificationPullRequestUrl && (
        <EvidenceDetail label="Fix verification">
          <a
            className="inline-flex items-center gap-1 font-medium text-slate-950 underline decoration-slate-300 underline-offset-2 hover:decoration-slate-700"
            href={run.verificationPullRequestUrl}
            target="_blank"
            rel="noreferrer"
          >
            {pullRequestLabel(run.verificationPullRequestUrl)}
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
          </a>
          {run.verificationCommitSha && <code className="mt-1 block break-all text-xs">{run.verificationCommitSha}</code>}
        </EvidenceDetail>
      )}
      <EvidenceDetail label="Queued / started">{formatDate(run?.startedAt || run?.queuedAt || group.timestamp)}</EvidenceDetail>
      <EvidenceDetail label="Outcome">{run ? (run.outcome ? <OutcomeBadge outcome={run.outcome} /> : pendingReproLabel(run.runnerStatus)) : "Original upload"}</EvidenceDetail>
      <EvidenceDetail label="Summary"><InlineCodeText>{run?.summary || run?.error || (run ? pendingReproLabel(run.runnerStatus) : "Evidence submitted with the finding.")}</InlineCodeText></EvidenceDetail>
      {run?.summary && run.error && <EvidenceDetail label="Error"><InlineCodeText>{run.error}</InlineCodeText></EvidenceDetail>}
      <EvidenceDetail label="Duration">{run ? duration(run.startedAt || run.queuedAt, run.finishedAt, now) : "N/A"}</EvidenceDetail>
      <EvidenceDetail label="Exit code">{run?.exitCode ?? "N/A"}</EvidenceDetail>
    </dl>
  );
}

export function evidenceGroupLabel(group: EvidenceGroup) {
  if (group.run?.verificationPullRequestUrl) {
    return `Fix verification for ${pullRequestLabel(group.run.verificationPullRequestUrl)}`;
  }
  return group.run ? (group.run.outcome ? outcomeLabel(group.run.outcome) : pendingReproLabel(group.run.runnerStatus)) : "Original";
}

export function hasFixVerifications(runs: ReproRun[]) {
  return runs.some((run) => Boolean(run.verificationPullRequestUrl));
}

function pullRequestLabel(url: string) {
  const number = new URL(url).pathname.match(/\/pull\/(\d+)(?:\/|$)/)?.[1];
  return number ? `PR #${number}` : "PR";
}

function PullRequestLink({ run, header = false }: { run: ReproRun; header?: boolean }) {
  const [status, setStatus] = useState<GitHubPullRequestStatus | null>(null);
  const url = run.verificationPullRequestUrl!;
  useEffect(() => {
    let active = true;
    void api<{ status: GitHubPullRequestStatus | null }>(
      `/api/repro-runs/${encodeURIComponent(run.id)}/pull-request-status`
    ).then((result) => {
      if (active) setStatus(result.status);
    }).catch(() => {});
    return () => { active = false; };
  }, [run.id]);
  const color = status && {
    draft: "border-slate-200 bg-slate-50 text-slate-700",
    open: "border-emerald-200 bg-emerald-50 text-emerald-800",
    closed: "border-red-200 bg-red-50 text-red-800",
    merged: "border-violet-200 bg-violet-50 text-violet-800"
  }[status];
  return (
    <>
      <span className="inline-flex items-center gap-2">
        <a
          className="inline-flex items-center gap-1 font-medium text-slate-950 underline decoration-slate-300 underline-offset-2 hover:decoration-slate-700"
          href={url}
          target="_blank"
          rel="noreferrer"
        >
          {header && "Linked "}{pullRequestLabel(url)}
          <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
        </a>
        {status && <Badge className={color || undefined}>{status[0]!.toUpperCase()}{status.slice(1)}</Badge>}
      </span>
      {!header && run.verificationCommitSha && <code className="mt-1 block text-xs">{run.verificationCommitSha}</code>}
    </>
  );
}

function EvidenceDetail({ label, children }: { label: string; children: ReactNode }) {
  return <div><dt className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</dt><dd className="mt-1 text-slate-800">{children}</dd></div>;
}

export function evidenceGroups(detail: FindingDetail): EvidenceGroup[] {
  const visibleArtifacts = (artifacts: Artifact[]) => artifacts
    .filter((artifact) => artifact.kind === "video")
    .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt));
  const original = visibleArtifacts(detail.artifacts);
  const runs = detail.reproRuns.filter(isVisibleReproRun).flatMap((run) => {
    const artifacts = visibleArtifacts(run.artifacts || []);
    return artifacts.length ? [{ id: `run:${run.id}`, artifacts, run, timestamp: run.startedAt || run.queuedAt }] : [];
  }).sort((left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp));
  const latestRuns = new Map<string, EvidenceGroup>();
  for (const group of runs) {
    latestRuns.set(JSON.stringify([group.run!.verificationPullRequestUrl, group.run!.outcome]), group);
  }
  const visibleRuns = [...latestRuns.values()].sort(
    (left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp)
  );
  return original.length
    ? [{ id: `original:${detail.id}`, artifacts: original, run: null, timestamp: detail.createdAt }, ...visibleRuns]
    : visibleRuns;
}

export function isVisibleReproRun(run: ReproRun) {
  return !(run.verificationPullRequestUrl && run.outcome === "not_run") &&
    (run.validationPurpose !== "submission" || !run.finishedAt || run.outcome === run.validationExpectedOutcome);
}

export function activeReproScript(detail: FindingDetail) {
  return detail.artifacts.find((artifact) => artifact.id === detail.activeReproScriptArtifactId) || null;
}

function primaryEvidenceArtifact(group: EvidenceGroup | undefined) {
  return group?.artifacts.at(-1);
}

function editableSettings(settings: Settings) {
  return {
    appBaseUrl: settings.appBaseUrl,
    reportMissingFeatures: settings.reportMissingFeatures,
    reproTimeoutSeconds: settings.reproTimeoutSeconds,
    linearTeamId: settings.linearTeamId,
    autoCreateLinearIssues: settings.autoCreateLinearIssues,
    autoCreateGitHubIssues: settings.autoCreateGitHubIssues,
    prPreviewUrlTemplate: settings.prPreviewUrlTemplate,
    ...(settings.githubConnected ? { githubRepositoryId: settings.githubRepositoryId } : {}),
    ...(settings.slackConnected ? { slackChannelId: settings.slackChannelId } : {})
  };
}

function SettingsPage({ session }: { session: Session }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const savedSettings = useRef("");
  const [settingsSaveStatus, setSettingsSaveStatus] = useState<"idle" | "saving" | "saved">("idle");
  const [authProfiles, setAuthProfiles] = useState<AuthProfile[]>([]);
  const [authName, setAuthName] = useState("");
  const [authLoginUrl, setAuthLoginUrl] = useState("");
  const [authVerifyUrl, setAuthVerifyUrl] = useState("");
  const [authBusy, setAuthBusy] = useState("");
  const [removingAuthProfileId, setRemovingAuthProfileId] = useState("");
  const [replacementAuthProfileId, setReplacementAuthProfileId] = useState("");
  const [automaticReauthProfileId, setAutomaticReauthProfileId] = useState("");
  const [automaticReauthUsername, setAutomaticReauthUsername] = useState("");
  const [automaticReauthPassword, setAutomaticReauthPassword] = useState("");
  const [automaticReauthOrigins, setAutomaticReauthOrigins] = useState("");
  const [previewOriginProfileId, setPreviewOriginProfileId] = useState("");
  const [previewOriginPatterns, setPreviewOriginPatterns] = useState("");
  const [linearTeams, setLinearTeams] = useState<LinearTeam[]>([]);
  const [githubRepositories, setGithubRepositories] = useState<GitHubRepository[]>([]);
  const [slackChannels, setSlackChannels] = useState<SlackChannel[]>([]);
  const [ingestionStats, setIngestionStats] = useState<IngestionStats | null>(null);
  const [mcpActivity, setMcpActivity] = useState<McpActivity[] | null>(null);
  const [agentFeedback, setAgentFeedback] = useState<AgentFeedback[] | null>(null);
  const [feedbackError, setFeedbackError] = useState("");
  const [error, setError] = useState("");
  const [prPreviewUrlTemplateError, setPrPreviewUrlTemplateError] = useState("");
  const authNameInputRef = useRef<HTMLInputElement>(null);
  const [success, setSuccess] = useState(
    new URLSearchParams(window.location.search).get("linear") === "connected"
      ? "Linear connected. Select a team; changes save automatically."
      : new URLSearchParams(window.location.search).get("github") === "connected"
        ? "GitHub connected. Select a repository; changes save automatically."
        : new URLSearchParams(window.location.search).get("slack") === "connected"
          ? "Slack connected. Select a channel; changes save automatically."
          : ""
  );

  useEffect(() => {
    if (window.location.search) window.history.replaceState({}, "", window.location.pathname);
  }, []);

  useEffect(() => {
    void api<{ feedback: AgentFeedback[] }>("/api/agent-feedback")
      .then((response) => setAgentFeedback(response.feedback))
      .catch((err) => setFeedbackError(err instanceof Error ? err.message : String(err)));
    void Promise.all([
      api<Settings>("/api/settings"),
      api<IngestionStats>("/api/ingestion-stats"),
      api<{ authProfiles: AuthProfile[] }>("/api/auth-profiles")
    ])
      .then(([settingsResponse, ingestionResponse, profileResponse]) => {
        setPersistedSettings(settingsResponse);
        setIngestionStats(ingestionResponse);
        setAuthProfiles(profileResponse.authProfiles);
        if (settingsResponse.mcpActivityAvailable) {
          void api<McpActivityResponse>("/api/mcp-activity")
            .then((response) => setMcpActivity(response.activity))
            .catch((err) => setError(err instanceof Error ? err.message : String(err)));
        }
      })
      .catch((err) => setError(err.message));
  }, []);

  useEffect(() => {
    if (!settings) return;
    const body = editableSettings(settings);
    const serialized = JSON.stringify(body);
    if (!savedSettings.current || serialized === savedSettings.current) return;
    const controller = new AbortController();
    setSettingsSaveStatus("saving");
    const timer = window.setTimeout(() => {
      void api<Settings>("/api/settings", {
        method: "PATCH",
        body: JSON.stringify(body),
        signal: controller.signal
      }).then((response) => {
        setPersistedSettings(response);
        setError("");
        setPrPreviewUrlTemplateError("");
        setSettingsSaveStatus("saved");
      }).catch((err) => {
        if ((err as Error).name === "AbortError") return;
        const message = err instanceof Error ? err.message : String(err);
        const templateRejected = message.startsWith("prPreviewUrlTemplate");
        setPrPreviewUrlTemplateError(templateRejected ? message : "");
        setSettingsSaveStatus("idle");
        setError(templateRejected ? "" : message);
      });
    }, 500);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [settings]);

  useEffect(() => {
    if (!settings?.linearConnected) {
      setLinearTeams([]);
      return;
    }
    const controller = new AbortController();
    void api<{ teams: LinearTeam[] }>("/api/integrations/linear/teams", { signal: controller.signal })
      .then(({ teams }) => setLinearTeams(teams))
      .catch((err) => {
        if ((err as Error).name !== "AbortError") setError(err instanceof Error ? err.message : String(err));
      });
    return () => controller.abort();
  }, [settings?.linearConnected]);

  useEffect(() => {
    if (!settings?.githubConnected || !settings.githubAppAvailable) {
      setGithubRepositories([]);
      return;
    }
    const controller = new AbortController();
    void api<{ repositories: GitHubRepository[] }>("/api/integrations/github/repositories", { signal: controller.signal })
      .then(({ repositories }) => setGithubRepositories(repositories))
      .catch((err) => {
        if ((err as Error).name !== "AbortError") setError(err instanceof Error ? err.message : String(err));
      });
    return () => controller.abort();
  }, [settings?.githubAppAvailable, settings?.githubConnected]);

  useEffect(() => {
    if (!settings?.slackConnected) {
      setSlackChannels([]);
      return;
    }
    const controller = new AbortController();
    void api<{ channels: SlackChannel[] }>("/api/integrations/slack/channels", { signal: controller.signal })
      .then(({ channels }) => setSlackChannels(channels))
      .catch((err) => {
        if ((err as Error).name !== "AbortError") setError(err instanceof Error ? err.message : String(err));
      });
    return () => controller.abort();
  }, [settings?.slackConnected]);

  useEffect(() => {
    const refreshProfiles = () => void api<{ authProfiles: AuthProfile[] }>("/api/auth-profiles")
      .then((response) => setAuthProfiles(response.authProfiles))
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
    window.addEventListener("focus", refreshProfiles);
    return () => window.removeEventListener("focus", refreshProfiles);
  }, []);

  useEffect(() => {
    if (!authProfiles.some((profile) => profile.status === "authenticating")) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void api<{ authProfiles: AuthProfile[] }>("/api/auth-profiles", { signal: controller.signal })
        .then((response) => setAuthProfiles(response.authProfiles))
        .catch((err) => {
          if ((err as Error).name !== "AbortError") setError(err instanceof Error ? err.message : String(err));
        });
    }, 1000);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [authProfiles]);

  function setPersistedSettings(next: Settings) {
    savedSettings.current = JSON.stringify(editableSettings(next));
    setSettings(next);
  }

  async function disconnectGitHub() {
    if (!window.confirm("Disconnect GitHub? Creating GitHub issues from findings will stop until you reconnect.")) return;
    try {
      setPersistedSettings(await api<Settings>("/api/integrations/github", { method: "DELETE" }));
      setGithubRepositories([]);
      setError("");
      setSuccess("GitHub disconnected from Bugspray.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function disconnectLinear() {
    if (!window.confirm("Disconnect Linear? Creating Linear issues from findings will stop until you reconnect.")) return;
    try {
      setPersistedSettings(await api<Settings>("/api/integrations/linear", { method: "DELETE" }));
      setLinearTeams([]);
      setError("");
      setSuccess("Linear disconnected from Bugspray.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function disconnectSlack() {
    if (!window.confirm("Disconnect Slack? New finding notifications will stop until you reconnect.")) return;
    try {
      setPersistedSettings(await api<Settings>("/api/integrations/slack", { method: "DELETE" }));
      setSlackChannels([]);
      setError("");
      setSuccess("Slack disconnected from Bugspray.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function createAuthProfile(event: FormEvent) {
    event.preventDefault();
    setAuthBusy("create");
    setSuccess("");
    try {
      const profile = await api<AuthProfile>("/api/auth-profiles", {
        method: "POST",
        body: JSON.stringify({ name: authName, loginUrl: authLoginUrl, verifyUrl: authVerifyUrl })
      });
      setAuthProfiles((current) => [...current, profile].sort((left, right) => left.name.localeCompare(right.name)));
      if (removingAuthProfileId) setReplacementAuthProfileId(profile.id);
      setAuthName("");
      setAuthLoginUrl("");
      setAuthVerifyUrl("");
      setError("");
      setSuccess("Authentication profile created.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAuthBusy("");
    }
  }

  async function runAuthAction(profile: AuthProfile, action: "authenticate" | "validate") {
    setAuthBusy(profile.id);
    setSuccess("");
    try {
      const updated = await api<AuthProfile>(`/api/auth-profiles/${profile.id}/${action}`, { method: "POST" });
      setAuthProfiles((current) => current.map((candidate) => candidate.id === updated.id ? updated : candidate));
      setError("");
      setSuccess(action === "authenticate"
        ? "Authentication browser opened. Complete sign-in, then close the browser window."
        : `Checked ${profile.name}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAuthBusy("");
    }
  }

  function editAutomaticReauth(profile: AuthProfile) {
    setAutomaticReauthProfileId(profile.id);
    setAutomaticReauthUsername("");
    setAutomaticReauthPassword("");
    setAutomaticReauthOrigins(profile.automaticReauthOrigins.join(", "));
    setError("");
    setSuccess("");
  }

  function editPreviewOrigins(profile: AuthProfile) {
    setPreviewOriginProfileId(profile.id);
    setPreviewOriginPatterns(profile.previewOriginPatterns.join(", "));
    setError("");
    setSuccess("");
  }

  function closePreviewOrigins() {
    setPreviewOriginProfileId("");
    setPreviewOriginPatterns("");
  }

  async function savePreviewOrigins(event: FormEvent, profile: AuthProfile) {
    event.preventDefault();
    setAuthBusy(profile.id);
    setSuccess("");
    try {
      const updated = await api<AuthProfile>(`/api/auth-profiles/${profile.id}/preview-origins`, {
        method: "PUT",
        body: JSON.stringify({
          previewOriginPatterns: previewOriginPatterns.split(",").map((pattern) => pattern.trim()).filter(Boolean)
        })
      });
      setAuthProfiles((current) => current.map((candidate) => candidate.id === updated.id ? updated : candidate));
      closePreviewOrigins();
      setError("");
      setSuccess(updated.previewOriginPatterns.length
        ? `Preview origins updated for ${profile.name}.`
        : `Preview origin overrides disabled for ${profile.name}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAuthBusy("");
    }
  }

  function closeAutomaticReauth() {
    setAutomaticReauthProfileId("");
    setAutomaticReauthUsername("");
    setAutomaticReauthPassword("");
    setAutomaticReauthOrigins("");
  }

  async function saveAutomaticReauth(event: FormEvent, profile: AuthProfile) {
    event.preventDefault();
    setAuthBusy(profile.id);
    setSuccess("");
    try {
      const updated = await api<AuthProfile>(`/api/auth-profiles/${profile.id}/automatic-reauth`, {
        method: "PUT",
        body: JSON.stringify({
          username: automaticReauthUsername,
          password: automaticReauthPassword,
          allowedOrigins: automaticReauthOrigins.split(",").map((origin) => origin.trim()).filter(Boolean)
        })
      });
      setAuthProfiles((current) => current.map((candidate) => candidate.id === updated.id ? updated : candidate));
      closeAutomaticReauth();
      setError("");
      setSuccess(`Automatic sign-in configured for ${profile.name}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAuthBusy("");
    }
  }

  async function disableAutomaticReauth(profile: AuthProfile) {
    if (!window.confirm(`Disable automatic sign-in for "${profile.name}" and delete its saved credentials?`)) return;
    setAuthBusy(profile.id);
    setSuccess("");
    try {
      const updated = await api<AuthProfile>(`/api/auth-profiles/${profile.id}/automatic-reauth`, { method: "DELETE" });
      setAuthProfiles((current) => current.map((candidate) => candidate.id === updated.id ? updated : candidate));
      if (automaticReauthProfileId === profile.id) closeAutomaticReauth();
      setError("");
      setSuccess(`Automatic sign-in disabled for ${profile.name}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAuthBusy("");
    }
  }

  function startRemoveAuthProfile(profile: AuthProfile) {
    setError("");
    setSuccess("");
    if (profile.activeFindingCount === 0) {
      void removeAuthProfile(profile);
      return;
    }
    setRemovingAuthProfileId(profile.id);
    setReplacementAuthProfileId(
      authProfiles.find((candidate) => candidate.id !== profile.id)?.id || ""
    );
  }

  function cancelRemoveAuthProfile() {
    setRemovingAuthProfileId("");
    setReplacementAuthProfileId("");
  }

  async function removeAuthProfile(profile: AuthProfile) {
    const replacement = profile.activeFindingCount > 0
      ? authProfiles.find((candidate) => candidate.id === replacementAuthProfileId)
      : undefined;
    if (profile.activeFindingCount > 0 && !replacement) return;
    if (profile.activeFindingCount === 0 && !window.confirm(`Remove authentication profile "${profile.name}"?`)) return;
    setAuthBusy(profile.id);
    setSuccess("");
    try {
      const result = await api<{ deleted: boolean; reassignedFindingCount: number }>(`/api/auth-profiles/${profile.id}`, {
        method: "DELETE",
        ...(replacement ? { body: JSON.stringify({ replacementProfileId: replacement.id }) } : {})
      });
      setAuthProfiles((current) => current
        .filter((candidate) => candidate.id !== profile.id)
        .map((candidate) => candidate.id === replacement?.id
          ? { ...candidate, activeFindingCount: candidate.activeFindingCount + result.reassignedFindingCount }
          : candidate));
      cancelRemoveAuthProfile();
      setError("");
      setSuccess(replacement
        ? `Reassigned ${result.reassignedFindingCount} finding${result.reassignedFindingCount === 1 ? "" : "s"} to ${replacement.name} and removed ${profile.name}.`
        : "Authentication profile removed.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAuthBusy("");
    }
  }

  if (!settings) return <div className="mx-auto max-w-5xl"><Skeleton className="h-72" /></div>;
  return (
    <>
      {settingsSaveStatus !== "idle" && (
        <div className="fixed right-4 top-16 z-50 sm:right-6">
          <span role="status" className="inline-flex h-9 items-center gap-2 rounded-full border border-slate-200 bg-white px-3 text-sm text-slate-600 shadow-sm">
            {settingsSaveStatus === "saving" ? "Saving…" : <><Check aria-hidden="true" className="h-4 w-4 text-emerald-600" /> Saved</>}
          </span>
        </div>
      )}

      <div className="content-reveal mx-auto max-w-5xl">
      <div className="space-y-5">
          <McpSetupCard
            reportMissingFeatures={settings.reportMissingFeatures}
            onReportMissingFeaturesChange={(reportMissingFeatures) => setSettings({ ...settings, reportMissingFeatures })}
          />
          {error && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</div>}
          {success && (
            <div role="status" className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
              <Check aria-hidden="true" className="h-4 w-4 shrink-0" /> {success}
            </div>
          )}

          <section className="space-y-6 rounded-lg border border-slate-200 bg-white p-5">
            <div>
              <h2 className="text-base font-semibold text-slate-950">Integrations</h2>
              <p className="mt-1 text-sm leading-6 text-slate-600">Send published findings to the tools your team already uses.</p>
            </div>

          <div className="space-y-4 border-t border-slate-200 pt-5">
            <div>
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Slack integration</h3>
                <Badge className={settings.slackConnected ? "border-emerald-200 bg-emerald-50 text-emerald-700" : "border-slate-200 bg-slate-50 text-slate-600"}>
                  {settings.slackConnected ? "Connected" : "Not connected"}
                </Badge>
              </div>
              <p className="mt-1 text-xs leading-5 text-slate-500">
                Notify one Slack channel whenever a new finding is submitted.
              </p>
            </div>
            {settings.slackConnected ? (
              <>
                <p className="text-sm text-slate-700">Connected to <span className="font-medium">{settings.slackTeamName}</span>.</p>
                <label className="block max-w-sm space-y-2">
                  <span className="block text-sm font-medium text-slate-700">Notification channel</span>
                  <select
                    data-testid="slack-channel"
                    className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none ring-offset-white focus:border-slate-400 focus:ring-2 focus:ring-slate-200"
                    value={settings.slackChannelId ?? ""}
                    onChange={(event) => {
                      const channel = slackChannels.find(({ id }) => id === event.target.value);
                      setSettings({
                        ...settings,
                        slackChannelId: channel?.id ?? null,
                        slackChannelName: channel?.name ?? ""
                      });
                    }}
                  >
                    <option value="">Select a channel</option>
                    {slackChannels.map((channel) => (
                      <option key={channel.id} value={channel.id}>#{channel.name}</option>
                    ))}
                  </select>
                </label>
                {slackChannels.length === 0 && (
                  <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
                    Invite the Bugspray Slack app to a channel, then refresh this page.
                  </p>
                )}
                <Button type="button" variant="danger" onClick={() => void disconnectSlack()}>
                  <Trash2 className="h-4 w-4" /> Disconnect Slack
                </Button>
              </>
            ) : !settings.slackAppAvailable ? (
              <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
                The deployment administrator must configure the Slack app secrets before it can be connected.
              </p>
            ) : (
              <Button type="button" onClick={() => window.location.assign("/api/integrations/slack/install")}>
                Connect Slack
              </Button>
            )}
          </div>

          <div className="space-y-4 border-t border-slate-200 pt-5">
            <div>
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Linear integration</h3>
                <Badge className={settings.linearConnected ? "border-emerald-200 bg-emerald-50 text-emerald-700" : "border-slate-200 bg-slate-50 text-slate-600"}>
                  {settings.linearConnected ? "Connected" : "Not connected"}
                </Badge>
              </div>
              <p className="mt-1 text-xs leading-5 text-slate-500">
                Install the Bugspray Linear app, then choose the team that should receive finding issues.
              </p>
            </div>
            {settings.linearConnected ? (
              <>
                <p className="text-sm text-slate-700">Connected to <span className="font-medium">{settings.linearWorkspaceName}</span>.</p>
                <label className="block max-w-sm space-y-2">
                  <span className="block text-sm font-medium text-slate-700">Team</span>
                  <select
                    data-testid="linear-team"
                    className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none ring-offset-white focus:border-slate-400 focus:ring-2 focus:ring-slate-200"
                    value={settings.linearTeamId}
                    onChange={(event) => {
                      const team = linearTeams.find(({ id }) => id === event.target.value);
                      setSettings({
                        ...settings,
                        linearTeamId: team?.id ?? "",
                        linearTeamName: team?.name ?? "",
                        autoCreateLinearIssues: Boolean(team) && settings.autoCreateLinearIssues
                      });
                    }}
                  >
                    <option value="">Select a team</option>
                    {linearTeams.map((team) => (
                      <option key={team.id} value={team.id}>{team.key ? `${team.key} — ` : ""}{team.name}</option>
                    ))}
                  </select>
                </label>
                <label className={cn(
                  "flex max-w-xl items-center justify-between gap-4 rounded-lg border border-slate-200 bg-slate-50 px-3 py-3",
                  settings.linearAppAvailable && settings.linearTeamId ? "cursor-pointer" : "cursor-not-allowed opacity-70"
                )}>
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-slate-800">Automatically create Linear issues</span>
                    <span className="mt-0.5 block text-xs font-normal leading-5 text-slate-500">
                      Create an issue for every finding after it is published.
                    </span>
                  </span>
                  <input
                    data-testid="auto-create-linear-issues"
                    type="checkbox"
                    role="switch"
                    className="relative h-6 w-11 shrink-0 cursor-pointer appearance-none rounded-full bg-slate-300 transition-colors after:absolute after:left-1 after:top-1 after:h-4 after:w-4 after:rounded-full after:bg-white after:transition-transform after:content-[''] checked:bg-slate-900 checked:after:translate-x-5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400 focus-visible:ring-offset-2"
                    checked={settings.autoCreateLinearIssues}
                    disabled={!settings.linearAppAvailable || !settings.linearTeamId}
                    onChange={(event) => setSettings({ ...settings, autoCreateLinearIssues: event.target.checked })}
                  />
                </label>
                <Button type="button" variant="danger" onClick={() => void disconnectLinear()}>
                  <Trash2 className="h-4 w-4" /> Disconnect Linear
                </Button>
              </>
            ) : settings.linearAppAvailable ? (
              <Button type="button" onClick={() => window.location.assign("/api/integrations/linear/install")}>Connect Linear</Button>
            ) : (
              <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
                The deployment administrator must configure the Linear OAuth app before it can be connected.
              </p>
            )}
          </div>

          <div className="space-y-4 border-t border-slate-200 pt-5">
            <div>
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">GitHub integration</h3>
                <Badge className={settings.githubConnected ? "border-emerald-200 bg-emerald-50 text-emerald-700" : "border-slate-200 bg-slate-50 text-slate-600"}>
                  {settings.githubConnected ? "Connected" : "Not connected"}
                </Badge>
              </div>
              <p className="mt-1 text-xs leading-5 text-slate-500">
                Install the Bugspray GitHub App with Issues access on only the repositories Bugspray should use.
              </p>
            </div>
            {settings.githubConnected ? (
              <>
                <p className="text-sm text-slate-700">Installed for <span className="font-medium">{settings.githubAccount}</span>.</p>
                {settings.githubAppAvailable ? (
                  <>
                    <label className="block max-w-sm space-y-2">
                      <span className="block text-sm font-medium text-slate-700">Repository</span>
                      <select
                        className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm outline-none ring-offset-white focus:border-slate-400 focus:ring-2 focus:ring-slate-200"
                        value={settings.githubRepositoryId ?? ""}
                        onChange={(event) => {
                          const repository = githubRepositories.find(({ id }) => id === Number(event.target.value));
                          setSettings({
                            ...settings,
                            githubRepositoryId: repository?.id ?? null,
                            githubRepository: repository?.fullName ?? "",
                            autoCreateGitHubIssues: Boolean(repository) && settings.autoCreateGitHubIssues
                          });
                        }}
                      >
                        <option value="">Select a repository</option>
                        {githubRepositories.map((repository) => (
                          <option key={repository.id} value={repository.id}>{repository.fullName}</option>
                        ))}
                      </select>
                    </label>
                    <label className={cn(
                      "flex max-w-xl items-center justify-between gap-4 rounded-lg border border-slate-200 bg-slate-50 px-3 py-3",
                      settings.githubRepositoryId ? "cursor-pointer" : "cursor-not-allowed opacity-70"
                    )}>
                      <span className="min-w-0">
                        <span className="block text-sm font-medium text-slate-800">Automatically create GitHub issues</span>
                        <span className="mt-0.5 block text-xs font-normal leading-5 text-slate-500">
                          Create an issue for every finding after it is published.
                        </span>
                      </span>
                      <input
                        data-testid="auto-create-github-issues"
                        type="checkbox"
                        role="switch"
                        className="relative h-6 w-11 shrink-0 cursor-pointer appearance-none rounded-full bg-slate-300 transition-colors after:absolute after:left-1 after:top-1 after:h-4 after:w-4 after:rounded-full after:bg-white after:transition-transform after:content-[''] checked:bg-slate-900 checked:after:translate-x-5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400 focus-visible:ring-offset-2"
                        checked={settings.autoCreateGitHubIssues}
                        disabled={!settings.githubRepositoryId}
                        onChange={(event) => setSettings({ ...settings, autoCreateGitHubIssues: event.target.checked })}
                      />
                    </label>
                    <div className="max-w-xl space-y-2">
                      <label className="block space-y-2">
                        <span className="block text-sm font-medium text-slate-700">Pull request preview URL</span>
                        <Input
                          data-testid="pr-preview-url-template"
                          className="w-full"
                          aria-describedby="pr-preview-url-template-help"
                          aria-invalid={prPreviewUrlTemplateError ? true : undefined}
                          value={settings.prPreviewUrlTemplate}
                          placeholder="https://pr-{number}.example.com"
                          onChange={(event) => setSettings({ ...settings, prPreviewUrlTemplate: event.target.value })}
                        />
                      </label>
                      <p id="pr-preview-url-template-help" className="text-xs leading-5 text-slate-500">
                        The pull request quality gate replays known findings against this deployment.{" "}
                        <code>{"{number}"}</code> is replaced with the pull request number. Leave it blank and the gate
                        reports no verdict rather than a pass.
                      </p>
                      {prPreviewUrlTemplateError && (
                        <p role="alert" className="text-xs text-red-700">{prPreviewUrlTemplateError}</p>
                      )}
                    </div>
                  </>
                ) : (
                  <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
                    Restore the GitHub App deployment secrets before creating issues.
                  </p>
                )}
                <Button type="button" variant="danger" onClick={() => void disconnectGitHub()}>
                  <Trash2 className="h-4 w-4" /> Disconnect GitHub
                </Button>
              </>
            ) : !settings.githubAppAvailable ? (
              <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
                The deployment administrator must configure the GitHub App secrets before it can be connected.
              </p>
            ) : (
              <Button type="button" onClick={() => window.location.assign("/api/integrations/github/install")}>
                Connect GitHub
              </Button>
            )}
          </div>
          </section>

          <section className="space-y-4 rounded-lg border border-slate-200 bg-white p-5">
            <div>
              <h2 className="text-base font-semibold text-slate-950">Authentication profiles</h2>
              <p className="mt-1 text-sm leading-6 text-slate-600">
                {settings.localAuthBrowserAvailable
                  ? "Save a dedicated test account session for protected Playwright repros. Google OAuth opens in visible Chrome; finish signing in, then close that browser window."
                  : settings.automaticReauthAvailable
                    ? "Upload a session through the local bugspray MCP or configure encrypted credentials for a dedicated test account. Automatic sign-in runs only inside Bugspray's isolated browser and credentials are never exposed to agents."
                    : "Create the profile here, then call authenticate_profile through the local bugspray MCP server. It opens visible Chrome on your machine and securely sends the validated session to this deployment."}
              </p>
            </div>
            <form className="grid gap-3 rounded-lg border border-slate-200 bg-slate-50 p-3 md:grid-cols-3" onSubmit={(event) => void createAuthProfile(event)}>
              <label className="block space-y-2">
                <span className="block text-sm font-medium text-slate-700">Profile name</span>
                <Input
                  ref={authNameInputRef}
                  data-testid="auth-profile-name"
                  className="w-full"
                  required
                  maxLength={80}
                  value={authName}
                  placeholder="Syncly dev-next member"
                  onChange={(event) => setAuthName(event.target.value)}
                />
              </label>
              <label className="block space-y-2">
                <span className="block text-sm font-medium text-slate-700">Login URL</span>
                <Input
                  data-testid="auth-profile-login-url"
                  className="w-full"
                  required
                  type="url"
                  value={authLoginUrl}
                  placeholder="https://example.com/login"
                  onChange={(event) => setAuthLoginUrl(event.target.value)}
                />
              </label>
              <label className="block space-y-2">
                <span className="block text-sm font-medium text-slate-700">Protected verification URL</span>
                <Input
                  data-testid="auth-profile-verify-url"
                  className="w-full"
                  required
                  type="url"
                  value={authVerifyUrl}
                  placeholder="https://example.com/settings"
                  onChange={(event) => setAuthVerifyUrl(event.target.value)}
                />
              </label>
              <div className="md:col-span-3">
                <Button data-testid="create-auth-profile" type="submit" disabled={authBusy === "create"}>
                  {authBusy === "create" ? "Creating…" : "Create profile"}
                </Button>
              </div>
            </form>
            {authProfiles.length === 0 ? (
              <EmptyState>No authentication profiles configured.</EmptyState>
            ) : (
              <div className="divide-y divide-slate-200 rounded-lg border border-slate-200">
                {authProfiles.map((profile) => {
                  const replacementOptions = authProfiles
                    .filter((candidate) => candidate.id !== profile.id)
                    .map((candidate) => ({
                      value: candidate.id,
                      label: candidate.name
                    }));
                  return (
                    <div key={profile.id} className="space-y-3 p-3">
                    <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium text-slate-900">{profile.name}</span>
                          <Badge className={authStatusColor(profile.status)}>{authStatusLabel(profile.status)}</Badge>
                          {profile.automaticReauthConfigured && (
                            <Badge className="border-violet-200 bg-violet-50 text-violet-700">Automatic sign-in</Badge>
                          )}
                        </div>
                        <p className="truncate text-xs text-slate-500">Login: {profile.loginUrl}</p>
                        <p className="truncate text-xs text-slate-500">Verify: {profile.verifyUrl}</p>
                        {profile.automaticReauthOrigins.length > 0 && (
                          <p className="truncate text-xs text-slate-500">
                            Additional sign-in origins: {profile.automaticReauthOrigins.join(", ")}
                          </p>
                        )}
                        {profile.previewOriginPatterns.length > 0 && (
                          <p className="truncate text-xs text-slate-500">
                            Preview origins: {profile.previewOriginPatterns.join(", ")}
                          </p>
                        )}
                        {profile.automaticReauthBlockedUntil && (
                          <p className="text-xs text-amber-700">
                            Automatic sign-in paused until {formatDate(profile.automaticReauthBlockedUntil)} after repeated failures.
                          </p>
                        )}
                        {profile.error && <p className="text-xs text-red-700">{profile.error}</p>}
                        {profile.activeFindingCount > 0 && (
                          <p className="text-xs text-slate-500">
                            Used by {profile.activeFindingCount} active finding{profile.activeFindingCount === 1 ? "" : "s"}.
                          </p>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {settings.localAuthBrowserAvailable ? (
                          <Button
                            data-testid={`authenticate-${profile.id}`}
                            type="button"
                            disabled={authBusy === profile.id || profile.status === "authenticating"}
                            onClick={() => void runAuthAction(profile, "authenticate")}
                          >
                            {profile.status === "authenticating" ? "Authenticating…" : profile.status === "not_authenticated" ? "Authenticate" : "Reauthenticate"}
                          </Button>
                        ) : !settings.automaticReauthAvailable ? (
                          <span className="inline-flex h-9 items-center rounded-md border border-slate-200 bg-slate-50 px-3 text-xs text-slate-600">
                            Authenticate through MCP
                          </span>
                        ) : null}
                        {settings.automaticReauthAvailable && (
                          <Button
                            type="button"
                            variant="secondary"
                            disabled={authBusy === profile.id}
                            onClick={() => editAutomaticReauth(profile)}
                          >
                            {profile.automaticReauthConfigured ? "Replace sign-in" : "Set up automatic sign-in"}
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="secondary"
                          disabled={authBusy === profile.id || profile.status === "authenticating" || profile.status === "not_authenticated"}
                          onClick={() => void runAuthAction(profile, "validate")}
                        >
                          Check session
                        </Button>
                        <Button
                          type="button"
                          variant="secondary"
                          disabled={authBusy === profile.id}
                          onClick={() => editPreviewOrigins(profile)}
                        >
                          Preview origins
                        </Button>
                        {profile.automaticReauthConfigured && settings.automaticReauthAvailable && (
                          <Button
                            type="button"
                            variant="ghost"
                            disabled={authBusy === profile.id}
                            onClick={() => void disableAutomaticReauth(profile)}
                          >
                            Disable automatic sign-in
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="danger"
                          disabled={authBusy === profile.id || profile.status === "authenticating"}
                          onClick={() => startRemoveAuthProfile(profile)}
                        >
                          <Trash2 className="h-4 w-4" /> Remove
                        </Button>
                      </div>
                    </div>
                    {removingAuthProfileId === profile.id && (
                      <div className="space-y-3 rounded-lg border border-red-200 bg-red-50/50 p-3">
                        <p className="text-sm text-slate-700">
                          Choose a replacement for the {profile.activeFindingCount} active finding{profile.activeFindingCount === 1 ? "" : "s"} using this profile. You can authenticate it later.
                        </p>
                        {replacementOptions.length > 0 ? (
                          <div className="flex flex-wrap gap-2">
                            <MenuSelect
                              className="w-64"
                              menuClassName="w-64"
                              value={replacementAuthProfileId}
                              options={replacementOptions}
                              onValueChange={setReplacementAuthProfileId}
                              aria-label={`Replacement authentication profile for ${profile.name}`}
                            />
                            <Button
                              type="button"
                              variant="danger"
                              disabled={authBusy === profile.id || !replacementOptions.some(({ value }) => value === replacementAuthProfileId)}
                              onClick={() => void removeAuthProfile(profile)}
                            >
                              {authBusy === profile.id ? "Reassigning…" : `Reassign and remove ${profile.name}`}
                            </Button>
                            <Button type="button" variant="secondary" disabled={authBusy === profile.id} onClick={cancelRemoveAuthProfile}>
                              Cancel
                            </Button>
                          </div>
                        ) : (
                          <div className="space-y-2">
                            <p className="text-xs leading-5 text-slate-600">
                              Create another profile before removing this one. You can authenticate it later.
                            </p>
                            <div className="flex flex-wrap gap-2">
                              <Button type="button" variant="secondary" onClick={() => authNameInputRef.current?.focus()}>
                                Create replacement profile
                              </Button>
                              <Button type="button" variant="secondary" onClick={cancelRemoveAuthProfile}>
                                Cancel
                              </Button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                    {previewOriginProfileId === profile.id && (
                      <form
                        className="grid max-w-sm gap-3 rounded-lg border border-sky-200 bg-sky-50/50 p-3 [&_input]:w-full"
                        onSubmit={(event) => void savePreviewOrigins(event, profile)}
                      >
                        <label className="block space-y-2">
                          <span className="block text-sm font-medium text-slate-700">Preview origins</span>
                          <Input
                            value={previewOriginPatterns}
                            placeholder="https://pr-*.next.syncly-dev.net"
                            onChange={(event) => setPreviewOriginPatterns(event.target.value)}
                          />
                          <span className="block text-xs leading-5 text-slate-500">
                            Optional comma-separated HTTPS pull-request preview origins a discovery session may explore instead of {profile.verifyUrl}. The leading label must be pr- followed by digits, or pr-* standing for those digits. Tenant applications and the identity provider cannot be named. Leave empty to allow no override.
                          </span>
                        </label>
                        <div className="flex flex-wrap gap-2">
                          <Button type="submit" disabled={authBusy === profile.id}>
                            {authBusy === profile.id ? "Saving…" : "Save preview origins"}
                          </Button>
                          <Button type="button" variant="secondary" disabled={authBusy === profile.id} onClick={closePreviewOrigins}>
                            Cancel
                          </Button>
                        </div>
                      </form>
                    )}
                    {automaticReauthProfileId === profile.id && (
                      <form
                        className="grid max-w-sm gap-3 rounded-lg border border-violet-200 bg-violet-50/50 p-3 [&_input]:w-full"
                        onSubmit={(event) => void saveAutomaticReauth(event, profile)}
                      >
                        <label className="block space-y-2">
                          <span className="block text-sm font-medium text-slate-700">Test account email</span>
                          <Input
                            required
                            type="email"
                            autoComplete="username"
                            value={automaticReauthUsername}
                            placeholder="test+user@example.com"
                            onChange={(event) => setAutomaticReauthUsername(event.target.value)}
                          />
                        </label>
                        <label className="block space-y-2">
                          <span className="block text-sm font-medium text-slate-700">Password</span>
                          <Input
                            required
                            type="password"
                            autoComplete="current-password"
                            value={automaticReauthPassword}
                            onChange={(event) => setAutomaticReauthPassword(event.target.value)}
                          />
                        </label>
                        <label className="block space-y-2">
                          <span className="block text-sm font-medium text-slate-700">Additional sign-in origins</span>
                          <Input
                            value={automaticReauthOrigins}
                            placeholder="https://auth.example.com"
                            onChange={(event) => setAutomaticReauthOrigins(event.target.value)}
                          />
                          <span className="block text-xs leading-5 text-slate-500">
                            Optional comma-separated HTTPS origins used by the login provider. The application and login URL origins are allowed automatically.
                          </span>
                        </label>
                        <div className="flex flex-wrap gap-2">
                          <Button type="submit" disabled={authBusy === profile.id}>
                            {authBusy === profile.id ? "Saving…" : "Save automatic sign-in"}
                          </Button>
                          <Button type="button" variant="secondary" disabled={authBusy === profile.id} onClick={closeAutomaticReauth}>
                            Cancel
                          </Button>
                        </div>
                      </form>
                    )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="space-y-4 rounded-lg border border-slate-200 bg-white p-5">
            <div>
              <h2 className="text-base font-semibold text-slate-950">Reproduction</h2>
              <p className="mt-1 text-sm leading-6 text-slate-600">Set the defaults for server-side Playwright repro runs.</p>
            </div>
            <div className="grid gap-4 sm:grid-cols-[10rem_minmax(0,1fr)]">
              <label className="block space-y-2">
                <span className="block text-sm font-medium text-slate-700">Timeout</span>
                <div className="relative">
                  <Input
                    className="w-full pr-16"
                    type="number"
                    min="1"
                    max="600"
                    value={settings.reproTimeoutSeconds}
                    onChange={(event) => setSettings({ ...settings, reproTimeoutSeconds: Number(event.target.value) })}
                  />
                  <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-slate-500">seconds</span>
                </div>
              </label>
              <label className="block space-y-2">
                <span className="block text-sm font-medium text-slate-700">Fallback app URL</span>
                <Input
                  className="w-full"
                  type="url"
                  placeholder="https://app.example.com"
                  value={settings.appBaseUrl}
                  onChange={(event) => setSettings({ ...settings, appBaseUrl: event.target.value })}
                />
                <span className="block text-xs leading-5 text-slate-500">Used only when a finding does not include its own URL.</span>
              </label>
            </div>
          </section>

          {session.authMode === "cloudflare-access" && (
            <section>
              <TenantAccessCard user={session.user || null} />
            </section>
          )}
          <div className="space-y-5">
            {ingestionStats && <IngestionStatsCard stats={ingestionStats} />}
            <AgentFeedbackCard
              feedback={agentFeedback}
              error={feedbackError}
              onSaved={(updated) => setAgentFeedback((current) => current?.map((item) => item.id === updated.id ? updated : item) || [updated])}
            />
            {settings.mcpActivityAvailable && mcpActivity && <McpActivityCard activity={mcpActivity} />}
          </div>
      </div>
      </div>
    </>
  );
}

function SessionsPage() {
  return <EmptyState>QA sessions are optional in the MVP and are not stored yet.</EmptyState>;
}

/**
 * The page a pull request comment and a check run link back to. It is the only place a reviewer
 * can see why a route was considered at risk, so every impacted route shows the changed file and
 * the import chain that reached it rather than just its name.
 */
function PrRunPage() {
  const { id } = useParams();
  const [prRun, setPrRun] = useState<PrRunDetail | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!id) return;
    let active = true;
    api<PrRunDetail>(`/api/pr-runs/${id}`)
      .then((detail) => { if (active) setPrRun(detail); })
      .catch((err: unknown) => { if (active) setError(err instanceof Error ? err.message : String(err)); });
    return () => { active = false; };
  }, [id]);

  if (error) return <EmptyState>{error}</EmptyState>;
  if (!prRun) return <Skeleton className="h-64 w-full" />;

  const impact = prRun.impact;
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>
            {prRun.repository} #{prRun.pullRequestNumber}
          </CardTitle>
          <PrRunConclusionBadge prRun={prRun} />
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Metric label="Head commit" value={prRun.headSha.slice(0, 7)} />
            <Metric label="Trigger" value={`${prRun.triggerSource}${prRun.triggeredBy ? ` by ${prRun.triggeredBy}` : ""}`} />
            <Metric label="Started" value={formatDate(prRun.createdAt)} />
            <Metric label="Replays" value={String(prRun.replays.length)} />
          </div>
          {prRun.summary && <p className="text-slate-700">{prRun.summary}</p>}
          {prRun.error && <p className="text-red-700">{prRun.error}</p>}
          <div className="flex flex-wrap gap-3">
            <a className="text-sm text-blue-700 hover:underline" href={prRun.pullRequestUrl} target="_blank" rel="noreferrer">
              Pull request <ExternalLink className="inline h-3 w-3" />
            </a>
            {prRun.checkRunUrl && (
              <a className="text-sm text-blue-700 hover:underline" href={prRun.checkRunUrl} target="_blank" rel="noreferrer">
                Check run <ExternalLink className="inline h-3 w-3" />
              </a>
            )}
            {prRun.previewUrl && (
              <a className="text-sm text-blue-700 hover:underline" href={prRun.previewUrl} target="_blank" rel="noreferrer">
                Preview deployment <ExternalLink className="inline h-3 w-3" />
              </a>
            )}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Impacted routes</CardTitle>
        </CardHeader>
        <CardContent>
          {!impact || impact.impactedRoutes.length === 0 ? (
            <EmptyState>
              {impact
                ? "No application route reaches this diff, so the gate could not exercise it."
                : "Impact analysis has not been reported for this run yet."}
            </EmptyState>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <thead>
                  <tr>
                    <Th>Route</Th>
                    <Th>Sweep share</Th>
                    <Th>Why it is at risk</Th>
                  </tr>
                </thead>
                <tbody>
                  {impact.impactedRoutes.map((route) => (
                    <tr key={route.path}>
                      <Td className="whitespace-nowrap font-mono text-xs">{route.path}</Td>
                      <Td className="whitespace-nowrap">{Math.round(route.budgetShare * 100)}%</Td>
                      <Td>
                        <ul className="space-y-1 text-xs text-slate-600">
                          {route.reasons.slice(0, 4).map((reason) => (
                            <li key={`${reason.changedFile}:${reason.componentFile}`}>
                              <code>{reason.changedFile}</code>
                              {reason.distance > 0 && ` -> ${reason.chain.slice(1).join(" -> ")}`}
                            </li>
                          ))}
                        </ul>
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </div>
          )}
          {impact && impact.uncoveredChanges.length > 0 && (
            <div className="mt-4 space-y-1 text-xs text-slate-600">
              <p className="font-medium text-slate-700">Changed files no route can reach</p>
              {impact.uncoveredChanges.map((change) => (
                <p key={change.file}>
                  <code>{change.file}</code> — {change.reason}
                </p>
              ))}
            </div>
          )}
          {/* A route the analysis could not resolve is missing from the table above rather than
              marked in it, and it is why this run cannot pass. */}
          {impact && impact.warnings.length > 0 && (
            <div className="mt-4 space-y-1 text-xs text-slate-600">
              <p className="font-medium text-slate-700">Impact analysis could not resolve</p>
              {impact.warnings.map((warning) => (
                <p key={warning}>{warning}</p>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Regression replays</CardTitle>
        </CardHeader>
        <CardContent>
          {prRun.replays.length === 0 ? (
            <EmptyState>No known finding lives on the impacted routes.</EmptyState>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <thead>
                  <tr>
                    <Th>Finding</Th>
                    <Th>Route</Th>
                    <Th>Status when selected</Th>
                    <Th>Replay</Th>
                  </tr>
                </thead>
                <tbody>
                  {prRun.replays.map((replay) => (
                    <tr key={replay.findingId}>
                      <Td>
                        <Link viewTransition to={`/findings/${replay.findingId}`} className="text-blue-700 hover:underline">
                          <InlineCodeText>{replay.findingTitle}</InlineCodeText>
                        </Link>
                      </Td>
                      <Td className="whitespace-nowrap font-mono text-xs">{replay.routePath}</Td>
                      <Td className="whitespace-nowrap">{replay.selectedStatus}</Td>
                      <Td>
                        <PrRunReplayBadge outcome={replay.outcome} />
                        {replay.reason && <div className="mt-1 text-xs text-slate-500">{replay.reason}</div>}
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function PrRunConclusionBadge({ prRun }: { prRun: PrRunDetail }) {
  if (!prRun.conclusion) return <Badge className="border-slate-200 bg-slate-50 text-slate-700">{prRun.status}</Badge>;
  const color = prRun.conclusion === "success"
    ? "border-emerald-200 bg-emerald-50 text-emerald-800"
    : prRun.conclusion === "failure"
      ? "border-red-200 bg-red-50 text-red-800"
      : "border-amber-200 bg-amber-50 text-amber-800";
  return <Badge className={color}>{prRun.conclusion}</Badge>;
}

function PrRunReplayBadge({ outcome }: { outcome: PrRunReplayOutcome }) {
  const color = outcome === "not_reproduced"
    ? "border-emerald-200 bg-emerald-50 text-emerald-800"
    : outcome === "regressed"
      ? "border-red-200 bg-red-50 text-red-800"
      : outcome === "pending"
        ? "border-slate-200 bg-slate-50 text-slate-700"
        : "border-amber-200 bg-amber-50 text-amber-800";
  return <Badge className={color}>{prRunReplayOutcomeLabel(outcome)}</Badge>;
}

function IngestionStatsCard({ stats }: { stats: IngestionStats }) {
  const [page, setPage] = useState(1);
  const pageSize = 10;
  const visibleEvents = stats.recentEvents.slice((page - 1) * pageSize, page * pageSize);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Ingestion</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Metric label="Attempts" value={String(stats.total)} />
          <Metric label="Success rate" value={`${stats.successRate.toFixed(1)}%`} />
          <Metric label="Error-first rate" value={`${stats.errorRate.toFixed(1)}%`} />
          <Metric label="Schema errors" value={String(stats.byOutcome.schema_error)} />
        </div>
        {stats.recentEvents.length === 0 ? (
          <EmptyState>No ingestion attempts have been logged yet.</EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <thead>
                <tr>
                  <Th>Time</Th>
                  <Th>Outcome</Th>
                  <Th>Agent</Th>
                  <Th>Title</Th>
                  <Th>Reason</Th>
                  <Th>Artifacts</Th>
                </tr>
              </thead>
              <tbody>
                {visibleEvents.map((event) => (
                  <tr key={event.id}>
                    <Td className="whitespace-nowrap">{formatDate(event.createdAt)}</Td>
                    <Td><IngestionOutcomeBadge outcome={event.outcome} /></Td>
                    <Td>{event.agentName || "Unknown"}</Td>
                    <Td className="max-w-xs truncate"><InlineCodeText>{event.metadataTitle || event.findingId || "No title"}</InlineCodeText></Td>
                    <Td className="max-w-lg">
                      <IngestionReason event={event} />
                    </Td>
                    <Td>{event.artifactCount}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
        <PaginationFooter label="ingestion attempts" page={page} pageSize={pageSize} total={stats.recentEvents.length} onPageChange={setPage} />
      </CardContent>
    </Card>
  );
}

function AgentFeedbackCard({
  feedback,
  error,
  onSaved
}: {
  feedback: AgentFeedback[] | null;
  error: string;
  onSaved: (feedback: AgentFeedback) => void;
}) {
  const [page, setPage] = useState(1);
  const pageSize = 5;
  const visibleFeedback = feedback?.slice((page - 1) * pageSize, page * pageSize);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Agent feedback</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-slate-600">Close the loop on MCP feedback with a resolution note and the pull request that addressed it.</p>
        {error ? (
          <div role="alert" className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</div>
        ) : feedback === null ? (
          <Skeleton className="h-24" />
        ) : feedback.length === 0 ? (
          <EmptyState>No agent feedback has been submitted yet.</EmptyState>
        ) : (
          <div className="space-y-3">
            {visibleFeedback?.map((item) => <AgentFeedbackEditor key={item.id} feedback={item} onSaved={onSaved} />)}
          </div>
        )}
        {feedback && <PaginationFooter label="feedback" page={page} pageSize={pageSize} total={feedback.length} onPageChange={setPage} />}
      </CardContent>
    </Card>
  );
}

function PaginationFooter({
  label,
  page,
  pageSize,
  total,
  onPageChange
}: {
  label: string;
  page: number;
  pageSize: number;
  total: number;
  onPageChange: (page: number) => void;
}) {
  if (total <= pageSize) return null;
  const totalPages = Math.ceil(total / pageSize);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-4 text-sm text-slate-600">
      <span>{(page - 1) * pageSize + 1}–{Math.min(page * pageSize, total)} of {total}</span>
      <div className="flex items-center gap-3">
        <Button aria-label={`Previous ${label} page`} type="button" variant="secondary" disabled={page === 1} onClick={() => onPageChange(page - 1)}>Previous</Button>
        <span aria-live="polite">Page {page} of {totalPages}</span>
        <Button aria-label={`Next ${label} page`} type="button" variant="secondary" disabled={page === totalPages} onClick={() => onPageChange(page + 1)}>Next</Button>
      </div>
    </div>
  );
}

function AgentFeedbackEditor({ feedback, onSaved }: { feedback: AgentFeedback; onSaved: (feedback: AgentFeedback) => void }) {
  const [status, setStatus] = useState<AgentFeedbackStatus>(feedback.status);
  const [resolution, setResolution] = useState(feedback.resolution || "");
  const [pullRequestUrl, setPullRequestUrl] = useState(feedback.pullRequestUrl || "");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      const updated = await api<AgentFeedback>(`/api/agent-feedback/${feedback.id}`, {
        method: "PATCH",
        body: JSON.stringify({ status, resolution, pullRequestUrl })
      });
      onSaved(updated);
      setMessage("Saved.");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form data-testid={`agent-feedback-${feedback.id}`} onSubmit={(event) => void save(event)} className="space-y-3 rounded-lg border border-slate-200 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="text-xs text-slate-500">{formatDate(feedback.createdAt)} · {feedback.agentName || "Unknown agent"}</div>
          {feedback.sourceRunId && <div className="mt-1 font-mono text-xs text-slate-500">{feedback.sourceRunId}</div>}
        </div>
        <Badge>{feedback.status}</Badge>
      </div>
      <p className="whitespace-pre-wrap text-sm text-slate-800">{feedback.feedback}</p>
      <div className="grid gap-3 lg:grid-cols-[10rem_1fr_1fr_auto] lg:items-end">
        <label className="space-y-1 text-sm font-medium text-slate-700">
          <span className="block">Status</span>
          <select
            aria-label={`Status for ${feedback.id}`}
            className="h-10 w-full rounded-md border border-slate-300 bg-white px-3 text-sm"
            value={status}
            onChange={(event) => setStatus(event.target.value as AgentFeedbackStatus)}
          >
            <option value="open">Open</option>
            <option value="addressed">Addressed</option>
            <option value="verified">Verified</option>
          </select>
        </label>
        <label className="space-y-1 text-sm font-medium text-slate-700">
          <span className="block">Resolution</span>
          <Input className="w-full" value={resolution} required={status !== "open"} onChange={(event) => setResolution(event.target.value)} />
        </label>
        <label className="space-y-1 text-sm font-medium text-slate-700">
          <span className="block">Pull request URL</span>
          <Input className="w-full" type="url" value={pullRequestUrl} required={status !== "open"} onChange={(event) => setPullRequestUrl(event.target.value)} />
        </label>
        <Button type="submit" disabled={busy}>{busy ? "Saving…" : "Save"}</Button>
      </div>
      <div className="flex flex-wrap items-center gap-3 text-xs">
        {feedback.pullRequestUrl && <a className="text-blue-700 hover:underline" href={feedback.pullRequestUrl} target="_blank" rel="noreferrer">View pull request</a>}
        {message && <span role="status" className={message === "Saved." ? "text-emerald-700" : "text-red-700"}>{message}</span>}
      </div>
    </form>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border border-slate-200 bg-slate-50 p-3">
      <div className="text-xs font-medium uppercase text-slate-500">{label}</div>
      <div className="mt-1 text-xl font-semibold text-slate-950">{value}</div>
    </div>
  );
}

function IngestionOutcomeBadge({ outcome }: { outcome: IngestionOutcome }) {
  const color =
    outcome === "success"
      ? "border-emerald-200 bg-emerald-50 text-emerald-800"
      : outcome === "schema_error"
        ? "border-amber-200 bg-amber-50 text-amber-800"
        : "border-red-200 bg-red-50 text-red-800";
  return <Badge className={color}>{ingestionOutcomeLabel(outcome)}</Badge>;
}

function IngestionReason({ event }: { event: IngestionEvent }) {
  if (event.outcome === "success") return <span className="text-slate-500">Created finding</span>;
  return (
    <div className="space-y-1">
      <div>{event.error || "Submission failed"}</div>
      {event.details.slice(0, 3).map((detail) => (
        <div key={detail} className="text-xs text-slate-500">{detail}</div>
      ))}
    </div>
  );
}

function McpActivityCard({ activity }: { activity: McpActivity[] }) {
  const [page, setPage] = useState(1);
  const pageSize = 10;
  const visibleActivity = activity.slice((page - 1) * pageSize, page * pageSize);
  const failures = activity.filter((event) => event.status === "error").length;
  const actors = new Set(activity.map((event) =>
    event.serviceTokenId || event.serviceTokenName || event.agentName || event.clientName
  ).filter(Boolean)).size;
  const validatedScripts = new Set(activity
    .filter((event) => event.toolName === "validate_repro_script" && event.scriptSha256)
    .map((event) => event.scriptSha256)).size;
  return (
    <Card>
      <CardHeader>
        <CardTitle>MCP activity</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-slate-600">
          Sanitized tool metadata only. Bugspray does not store raw tool arguments, credentials, browser state, or response bodies here.
        </p>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Metric label="Recent calls" value={String(activity.length)} />
          <Metric label="Failures" value={String(failures)} />
          <Metric label="Actors" value={String(actors)} />
          <Metric label="Scripts validated" value={String(validatedScripts)} />
        </div>
        {activity.length === 0 ? (
          <EmptyState>No MCP tool calls have been logged yet.</EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <thead>
                <tr>
                  <Th>Time</Th>
                  <Th>Tool</Th>
                  <Th>Result</Th>
                  <Th>Actor</Th>
                  <Th>Context</Th>
                  <Th>Validation</Th>
                  <Th>Duration</Th>
                </tr>
              </thead>
              <tbody>
                {visibleActivity.map((event) => (
                  <tr key={event.id}>
                    <Td className="whitespace-nowrap">{formatDate(event.createdAt)}</Td>
                    <Td className="font-mono text-xs">{event.toolName}</Td>
                    <Td><McpActivityStatusBadge status={event.status} /></Td>
                    <Td>
                      <div>{event.agentName || event.serviceTokenName || event.clientName || "Unknown"}</div>
                      {event.agentName && event.serviceTokenName && <div className="text-xs text-slate-500">{event.serviceTokenName}</div>}
                      {event.clientName && <div className="text-xs text-slate-500">{event.clientName}{event.clientVersion ? ` ${event.clientVersion}` : ""}</div>}
                    </Td>
                    <Td><McpActivityContext event={event} validationMatched={hasMatchingPriorValidation(activity, event)} /></Td>
                    <Td><McpValidationSummary event={event} /></Td>
                    <Td className="whitespace-nowrap">{formatDurationMs(event.durationMs)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
        <PaginationFooter label="MCP activity" page={page} pageSize={pageSize} total={activity.length} onPageChange={setPage} />
      </CardContent>
    </Card>
  );
}

export function hasMatchingPriorValidation(activity: McpActivity[], event: McpActivity) {
  if (!event.scriptSha256) return false;
  // ponytail: activity is capped at 100 rows; index by hash if that window grows.
  return activity.some((candidate) =>
    candidate.toolName === "validate_repro_script" &&
    candidate.status === "success" &&
    candidate.scriptSha256 === event.scriptSha256 &&
    Date.parse(candidate.createdAt) <= Date.parse(event.createdAt)
  );
}

function McpActivityStatusBadge({ status }: { status: McpActivity["status"] }) {
  return status === "success"
    ? <Badge className="border-emerald-200 bg-emerald-50 text-emerald-800">Success</Badge>
    : <Badge className="border-red-200 bg-red-50 text-red-800">Failed</Badge>;
}

function McpActivityContext({ event, validationMatched }: { event: McpActivity; validationMatched: boolean }) {
  const submitsScript = ["submit_finding", "retry_repro_validation", "replace_repro_script"].includes(event.toolName);
  return (
    <div className="space-y-1 text-xs">
      {event.findingId && <Link className="block text-slate-800 hover:underline" to={`/findings/${event.findingId}`}>{event.findingId}</Link>}
      {event.reproRunId && <div className="text-slate-500">Run {event.reproRunId}</div>}
      {event.discoverySessionId && <div className="text-slate-500">Discovery {event.discoverySessionId}</div>}
      {event.sourceRunId && <div className="text-slate-500">Agent run {event.sourceRunId}</div>}
      {event.scriptSha256 && <div className="font-mono text-slate-500" title={event.scriptSha256}>Script {event.scriptSha256.slice(0, MCP_SCRIPT_HASH_PREVIEW_LENGTH)}</div>}
      {submitsScript && event.scriptSha256 && (
        <Badge className={validationMatched
          ? "border-emerald-200 bg-emerald-50 text-emerald-800"
          : "border-amber-200 bg-amber-50 text-amber-800"}>
          {validationMatched ? "Matches validation" : "No recent validation match"}
        </Badge>
      )}
      {!event.findingId && !event.reproRunId && !event.discoverySessionId && !event.sourceRunId && !event.scriptSha256 && (
        <span className="text-slate-400">—</span>
      )}
    </div>
  );
}

function McpValidationSummary({ event }: { event: McpActivity }) {
  const issues = [...event.validationErrors, ...event.validationWarnings];
  if (!issues.length) return <span className="text-slate-400">—</span>;
  const first = issues[0];
  return (
    <div className="max-w-sm space-y-1 text-xs">
      <div className="flex flex-wrap gap-1">
        {event.validationErrors.length > 0 && <Badge className="border-red-200 bg-red-50 text-red-800">{event.validationErrors.length} error{event.validationErrors.length === 1 ? "" : "s"}</Badge>}
        {event.validationWarnings.length > 0 && <Badge className="border-amber-200 bg-amber-50 text-amber-800">{event.validationWarnings.length} warning{event.validationWarnings.length === 1 ? "" : "s"}</Badge>}
      </div>
      <div title={first.message}><span className="font-mono">{first.ruleId}</span> at line {first.line}: {first.message}</div>
      {issues.length > 1 && <div className="text-slate-500">+{issues.length - 1} more</div>}
    </div>
  );
}

const severityOptions = [
  { value: "Low", label: "Low", score: 2.5, className: "!border-emerald-200 !bg-emerald-50 !text-emerald-800" },
  { value: "Medium", label: "Medium", score: 5.5, className: "!border-amber-200 !bg-amber-50 !text-amber-800" },
  { value: "High", label: "High", score: 8, className: "!border-orange-200 !bg-orange-50 !text-orange-800" },
  { value: "Critical", label: "Critical", score: 9.5, className: "!border-red-200 !bg-red-50 !text-red-800" }
] as const;
const severityFilterOptions = [{ value: "", label: "All severities" }, ...severityOptions];

type SeverityLevel = typeof severityOptions[number]["value"];

function severityPresentation(severity: number) {
  const level: SeverityLevel = severity >= 9 ? "Critical" : severity >= 7 ? "High" : severity >= 4 ? "Medium" : "Low";
  return { level, classes: severityOptions.find((option) => option.value === level)!.className };
}

function SeverityBadge({ severity }: { severity: number }) {
  const { level, classes } = severityPresentation(severity);
  return <span className={cn("inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium", classes)}>{level}</span>;
}

function SeveritySelect({
  severity,
  onChange,
  onError,
  "aria-label": ariaLabel
}: {
  severity: number;
  onChange: (severity: number) => Promise<void>;
  onError: (error: unknown) => void;
  "aria-label": string;
}) {
  const { level, classes } = severityPresentation(severity);

  return (
    <MenuSelect
      className={cn("status-motion !min-w-0 w-28 !gap-2 !px-2 hover:brightness-95", classes)}
      menuClassName="!p-1 [&>button]:!gap-1 [&>button]:!px-1.5"
      value={level}
      options={severityOptions}
      onValueChange={(value) => {
        const option = severityOptions.find((candidate) => candidate.value === value);
        if (option) void onChange(option.score).catch(onError);
      }}
      aria-label={ariaLabel}
    />
  );
}

function StatusBadge({ status }: { status: FindingStatus }) {
  return <Badge className={cn("status-motion", statusColor(status))}>{statusLabel(status)}</Badge>;
}

function StatusSelect({
  value,
  onChange,
  align = "left",
  "aria-label": ariaLabel
}: {
  value: FindingStatus;
  onChange: (status: FindingStatus) => void;
  align?: "left" | "right";
  "aria-label": string;
}) {
  return (
    <MenuSelect
      align={align}
      className={cn("status-motion w-36 !gap-2 !px-2 hover:brightness-95", statusColor(value))}
      menuClassName="!p-1 [&>button]:!gap-1 [&>button]:!px-1.5"
      value={value}
      options={statusMenuOptions}
      onValueChange={(status) => onChange(status as FindingStatus)}
      aria-label={ariaLabel}
    />
  );
}

function FindingActionsMenu({
  finding,
  reproUnavailableReason,
  githubUnavailable,
  linearUnavailable,
  onRunRepro,
  onArchive,
  onGitHub,
  onLinear
}: {
  finding: Finding;
  reproUnavailableReason: string | null;
  githubUnavailable: boolean;
  linearUnavailable: boolean;
  onRunRepro: () => void;
  onArchive: () => void;
  onGitHub: () => void;
  onLinear: () => void;
}) {
  const menuId = `finding-actions-${useId().replaceAll(":", "")}`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const actions = [
    {
      label: "Run repro",
      disabled: !finding.hasReproScript || Boolean(reproUnavailableReason),
      title: !finding.hasReproScript ? "No Playwright test attached" : reproUnavailableReason || undefined,
      onClick: onRunRepro
    },
    { label: finding.githubIssueUrl ? "Go to GitHub issue" : "Create GitHub issue", disabled: githubUnavailable, title: "Connect GitHub in Settings", onClick: onGitHub },
    { label: finding.linearIssueUrl ? "Go to Linear issue" : "Create Linear issue", disabled: linearUnavailable, title: "Connect Linear in Settings", onClick: onLinear },
    { label: "Archive", disabled: false, title: undefined, onClick: onArchive, className: "text-red-700" }
  ];

  function positionMenu() {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;
    const triggerRect = trigger.getBoundingClientRect();
    const width = 224;
    const height = actions.length * 40 + 10;
    const left = Math.min(Math.max(8, triggerRect.right - width), window.innerWidth - width - 8);
    const below = triggerRect.bottom + 4;
    const opensBelow = below + height <= window.innerHeight - 8;
    menu.style.left = `${left}px`;
    menu.style.top = `${opensBelow ? below : Math.max(8, triggerRect.top - height - 4)}px`;
    menu.dataset.placement = opensBelow ? "bottom" : "top";
  }

  return (
    <div className="menu-select-root" onClick={(event) => event.stopPropagation()}>
      <button
        ref={triggerRef}
        type="button"
        popoverTarget={menuId}
        className="inline-flex h-9 w-9 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-600 outline-none hover:bg-slate-50 hover:text-slate-950 focus-visible:ring-2 focus-visible:ring-slate-300"
        onClick={positionMenu}
        aria-label={`Actions for ${finding.title}`}
        aria-haspopup="menu"
      >
        <Ellipsis className="h-4 w-4" aria-hidden="true" />
      </button>
      <div
        ref={menuRef}
        id={menuId}
        popover="auto"
        role="menu"
        aria-label={`Actions for ${finding.title}`}
        className="fixed m-0 w-56 rounded-md border border-slate-200 bg-white p-1.5 shadow-xl"
      >
        {actions.map((action) => (
          <button
            key={action.label}
            type="button"
            role="menuitem"
            disabled={action.disabled}
            title={action.disabled ? action.title : undefined}
            className={cn(
              "mb-1 flex h-9 w-full items-center rounded-md px-2.5 text-left text-sm font-medium text-slate-700 outline-none last:mb-0 hover:bg-slate-50 focus-visible:ring-2 focus-visible:ring-slate-300 disabled:cursor-not-allowed disabled:text-slate-400 disabled:hover:bg-transparent",
              action.className
            )}
            onClick={() => {
              menuRef.current?.hidePopover();
              action.onClick();
            }}
          >
            {action.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function statusColor(status: FindingStatus) {
  return {
    needs_review: "!border-amber-200 !bg-amber-50 !text-amber-800",
    open: "!border-red-200 !bg-red-50 !text-red-800",
    in_progress: "!border-blue-200 !bg-blue-50 !text-blue-800",
    fixed: "!border-emerald-200 !bg-emerald-50 !text-emerald-800",
    dismissed: "!border-violet-200 !bg-violet-50 !text-violet-800",
    duplicate: "!border-sky-200 !bg-sky-50 !text-sky-800"
  }[status];
}

function reproExecutionUnavailableReason(settings: Settings | null) {
  if (!settings) return "Checking repro availability";
  if (!settings.reproExecutionAvailable) return "Repro execution is disabled for this deployment";
  return null;
}

function reproUnavailableReason(finding: Finding, profiles: AuthProfile[], settings: Settings | null) {
  const executionReason = reproExecutionUnavailableReason(settings);
  if (executionReason) return executionReason;
  if (!finding.requiresAuth) return null;
  if (!finding.authProfileId) return "Assign an authentication profile";
  const profile = profiles.find((candidate) => candidate.id === finding.authProfileId);
  if (!profile) return "Assigned authentication profile is missing";
  if (profile.status !== "ready") return `${profile.name} is ${authStatusLabel(profile.status).toLowerCase()}`;
  return null;
}

function authStatusLabel(status: AuthProfile["status"]) {
  return {
    not_authenticated: "Not authenticated",
    authenticating: "Authenticating",
    ready: "Ready",
    expired: "Expired",
    invalid: "Invalid"
  }[status];
}

function authStatusColor(status: AuthProfile["status"]) {
  return {
    not_authenticated: "border-slate-200 bg-slate-50 text-slate-600",
    authenticating: "border-sky-200 bg-sky-50 text-sky-700",
    ready: "border-emerald-200 bg-emerald-50 text-emerald-700",
    expired: "border-amber-200 bg-amber-50 text-amber-700",
    invalid: "border-red-200 bg-red-50 text-red-700"
  }[status];
}

function TagFilter({
  label,
  tags,
  selected,
  onChange
}: {
  label: string;
  tags: string[];
  selected: string[];
  onChange: (tags: string[]) => void;
}) {
  const [search, setSearch] = useState("");
  const menuId = `tag-filter-${useId().replaceAll(":", "")}`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const visibleTags = tags.filter((tag) => tag.toLowerCase().includes(search.trim().toLowerCase()));

  function positionMenu() {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;

    const triggerRect = trigger.getBoundingClientRect();
    const menuWidth = 256;
    const menuHeight = 58 + Math.min(Math.max(visibleTags.length, 1) * 40, 256);
    const gap = 4;
    const viewportPadding = 8;
    const left = Math.min(Math.max(viewportPadding, triggerRect.left), window.innerWidth - menuWidth - viewportPadding);
    const below = triggerRect.bottom + gap;
    const opensBelow = below + menuHeight <= window.innerHeight - viewportPadding;
    const top = opensBelow ? below : Math.max(viewportPadding, triggerRect.top - menuHeight - gap);

    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    menu.dataset.placement = opensBelow ? "bottom" : "top";
  }

  return (
    <div className="menu-select-root relative">
      <button
        ref={triggerRef}
        type="button"
        popoverTarget={menuId}
        className="menu-select-trigger flex h-9 min-w-40 items-center gap-2 rounded-md border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 outline-none transition hover:bg-slate-50 focus-visible:border-slate-400 focus-visible:ring-2 focus-visible:ring-slate-200"
        onClick={positionMenu}
        aria-label={label}
        aria-haspopup="dialog"
      >
        <span>{label}</span>
        <ChevronDown className="ml-auto h-4 w-4 text-slate-400" aria-hidden="true" />
      </button>
      {selected.length > 0 && (
        <button
          type="button"
          className="group absolute right-9 top-1/2 inline-flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-md border border-slate-200 bg-slate-50 text-xs font-medium text-slate-700 outline-none hover:bg-slate-100 focus-visible:ring-2 focus-visible:ring-slate-200"
          onClick={() => onChange([])}
          aria-label={`Clear ${label.toLowerCase()}`}
          title="Clear selected tags"
        >
          <span className="group-hover:hidden group-focus-visible:hidden">{selected.length}</span>
          <X className="hidden h-3 w-3 group-hover:block group-focus-visible:block" aria-hidden="true" />
        </button>
      )}
      <div
        ref={menuRef}
        id={menuId}
        popover="auto"
        role="dialog"
        aria-label={`${label} tags`}
        className="menu-select-popover fixed m-0 w-64 rounded-md border border-slate-200 bg-white p-2 shadow-xl"
        onToggle={(event) => {
          if (event.currentTarget.matches(":popover-open")) searchRef.current?.focus();
        }}
      >
        <div className="flex gap-2">
          <Input
            ref={searchRef}
            className="min-w-0 flex-1"
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search tags"
            aria-label={`Search ${label.toLowerCase()}`}
          />
          {selected.length > 0 && (
            <button
              type="button"
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-slate-200 text-slate-500 outline-none hover:bg-slate-50 hover:text-slate-900 focus-visible:ring-2 focus-visible:ring-slate-200"
              onClick={() => onChange([])}
              aria-label={`Clear ${label.toLowerCase()}`}
              title="Clear selected tags"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>
        <div className="mt-2 max-h-64 overflow-auto">
          {visibleTags.map((tag) => (
            <button
              key={tag}
              type="button"
              className="mb-1 flex h-9 w-full items-center gap-2 rounded-md px-2.5 text-left text-sm text-slate-700 outline-none last:mb-0 hover:bg-slate-50 focus-visible:ring-2 focus-visible:ring-slate-200"
              aria-pressed={selected.includes(tag)}
              onClick={() => onChange(selected.includes(tag) ? selected.filter((item) => item !== tag) : [...selected, tag])}
            >
              <span className={cn(
                "flex h-4 w-4 shrink-0 items-center justify-center rounded border",
                selected.includes(tag) ? "border-slate-800 bg-slate-800 text-white" : "border-slate-300 bg-white"
              )}>
                {selected.includes(tag) && <Check className="h-3 w-3" aria-hidden="true" />}
              </span>
              <span className="truncate">{tag}</span>
            </button>
          ))}
          {visibleTags.length === 0 && <p className="px-2 py-1.5 text-sm text-slate-500">No tags match.</p>}
        </div>
      </div>
    </div>
  );
}

function FindingTags({
  tags,
  limit,
  singleLine = false,
  onTagClick,
  className
}: {
  tags: string[];
  limit?: number;
  singleLine?: boolean;
  onTagClick?: (tag: string) => void;
  className?: string;
}) {
  const maxVisible = limit ? Math.min(tags.length, limit) : tags.length;
  const [visibleCount, setVisibleCount] = useState(maxVisible);
  const [measurementVersion, setMeasurementVersion] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const hideTimerRef = useRef<number | null>(null);
  const widthRef = useRef(0);
  const tooltipId = `hidden-tags-${useId().replaceAll(":", "")}`;
  const tagKey = tags.join("\0");

  function keepHiddenTagsOpen() {
    if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = null;
  }

  function showHiddenTags(target: HTMLElement) {
    keepHiddenTagsOpen();
    const tooltip = tooltipRef.current;
    if (!tooltip) return;
    const targetRect = target.getBoundingClientRect();
    const targetCenter = targetRect.left + targetRect.width / 2;
    tooltip.style.left = `${targetCenter}px`;
    tooltip.style.top = `${targetRect.top - 8}px`;
    tooltip.showPopover();
    const halfWidth = tooltip.offsetWidth / 2;
    tooltip.style.left = `${Math.min(Math.max(targetCenter, halfWidth + 8), window.innerWidth - halfWidth - 8)}px`;
  }

  function hideHiddenTags() {
    keepHiddenTagsOpen();
    hideTimerRef.current = window.setTimeout(() => {
      tooltipRef.current?.hidePopover();
      hideTimerRef.current = null;
    }, 100);
  }

  function hideHiddenTagsNow() {
    keepHiddenTagsOpen();
    tooltipRef.current?.hidePopover();
  }

  useLayoutEffect(() => {
    setVisibleCount(maxVisible);
    setMeasurementVersion((version) => version + 1);
  }, [maxVisible, singleLine, tagKey]);

  useLayoutEffect(() => {
    if (!singleLine) return;
    const badges = Array.from(containerRef.current?.children || []) as HTMLElement[];
    if (badges.some((badge) => badge.offsetTop > badges[0].offsetTop)) {
      setVisibleCount((count) => Math.max(0, count - 1));
    }
  }, [measurementVersion, singleLine, visibleCount, tagKey]);

  useEffect(() => {
    if (!singleLine || !containerRef.current) return;
    const observer = new ResizeObserver(([entry]) => {
      const width = Math.round(entry.contentRect.width);
      if (width === widthRef.current) return;
      widthRef.current = width;
      setVisibleCount(maxVisible);
      setMeasurementVersion((version) => version + 1);
    });
    observer.observe(containerRef.current);
    return () => observer.disconnect();
  }, [maxVisible, singleLine, tagKey]);

  if (tags.length === 0) return null;
  const visibleTags = tags.slice(0, visibleCount);
  const hiddenTags = tags.slice(visibleCount);
  return (
    <div ref={containerRef} className={cn("flex flex-wrap gap-1.5", singleLine && "overflow-hidden", className)} data-testid="finding-tags">
      {visibleTags.map((tag) => onTagClick ? (
        <button
          key={tag}
          type="button"
          className="rounded-md outline-none transition hover:brightness-95 focus-visible:ring-2 focus-visible:ring-sky-300"
          aria-label={`Include tag ${tag}`}
          onClick={(event) => {
            event.stopPropagation();
            onTagClick(tag);
          }}
        >
          <Badge className="border-sky-200 bg-sky-50 text-sky-800">#{tag}</Badge>
        </button>
      ) : (
        <Badge key={tag} className="border-sky-200 bg-sky-50 text-sky-800">#{tag}</Badge>
      ))}
      {hiddenTags.length > 0 && (
        <>
          <button
            type="button"
            className="inline-flex cursor-help items-center rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-xs font-medium text-slate-600 outline-none transition hover:border-slate-300 hover:bg-slate-100 hover:text-slate-800 focus-visible:ring-2 focus-visible:ring-sky-300"
            aria-describedby={onTagClick ? undefined : tooltipId}
            aria-controls={onTagClick ? tooltipId : undefined}
            aria-haspopup={onTagClick ? "dialog" : undefined}
            aria-label={`${hiddenTags.length} more tags: ${hiddenTags.join(", ")}`}
            onMouseEnter={(event) => showHiddenTags(event.currentTarget)}
            onMouseLeave={hideHiddenTags}
            onFocus={(event) => showHiddenTags(event.currentTarget)}
            onBlur={hideHiddenTags}
            onClick={(event) => {
              event.stopPropagation();
              showHiddenTags(event.currentTarget);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.preventDefault();
              hideHiddenTagsNow();
            }}
          >
            +{hiddenTags.length}
          </button>
          <div
            ref={tooltipRef}
            id={tooltipId}
            popover="manual"
            role={onTagClick ? "dialog" : "tooltip"}
            aria-label={onTagClick ? "More tags" : undefined}
            className={cn("fixed m-0 w-max max-w-72 -translate-x-1/2 -translate-y-full overflow-visible rounded-lg border border-slate-200 bg-white p-1.5 text-left shadow-xl", !onTagClick && "pointer-events-none")}
            onMouseEnter={keepHiddenTagsOpen}
            onMouseLeave={hideHiddenTags}
            onFocus={keepHiddenTagsOpen}
            onBlur={(event) => {
              if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
              hideHiddenTags();
            }}
          >
            <div className="flex flex-col gap-1">
              {hiddenTags.map((tag) => onTagClick ? (
                <button
                  key={tag}
                  type="button"
                  className="w-full rounded-md border border-sky-200 bg-sky-50 px-2 py-1 text-left text-xs font-medium text-sky-800 outline-none transition hover:bg-sky-100 focus-visible:ring-2 focus-visible:ring-sky-300"
                  aria-label={`Include tag ${tag}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    hideHiddenTagsNow();
                    onTagClick(tag);
                  }}
                >
                  #{tag}
                </button>
              ) : (
                <span key={tag} className="rounded-md border border-sky-200 bg-sky-50 px-2 py-1 text-xs font-medium text-sky-800">#{tag}</span>
              ))}
            </div>
            <span className="absolute left-1/2 top-full h-2 w-2 -translate-x-1/2 -translate-y-1/2 rotate-45 border-b border-r border-slate-200 bg-white" />
          </div>
        </>
      )}
    </div>
  );
}

function OutcomeBadge({
  outcome,
  className
}: {
  outcome: ReproOutcome | "queued" | "starting" | "running" | "not_run" | "no_test";
  className?: string;
}) {
  const color = {
    reproduced: "border-red-200 bg-red-50 text-red-800",
    not_reproduced: "border-emerald-200 bg-emerald-50 text-emerald-800",
    inconclusive: "border-amber-200 bg-amber-50 text-amber-800",
    failed_to_run: "border-orange-200 bg-orange-50 text-orange-800",
    cancelled: "border-slate-200 bg-slate-50 text-slate-700",
    queued: "border-blue-200 bg-blue-50 text-blue-800",
    starting: "border-cyan-200 bg-cyan-50 text-cyan-800",
    running: "border-cyan-200 bg-cyan-50 text-cyan-800",
    not_run: "border-sky-200 bg-sky-50 text-sky-800",
    no_test: "border-violet-200 bg-violet-50 text-violet-800"
  }[outcome];
  return <Badge className={cn(color, className)}>{outcomeLabel(outcome)}</Badge>;
}

function RunningIndicator({ status, run }: { status?: ReproRunStatus; run?: ReproRun | null }) {
  const queueDetails = run ? queueStatusDetails(run) : null;
  return (
    <span className="inline-flex items-center gap-2 text-sm text-slate-600" role="status">
      <span className="repro-running-dot" aria-hidden="true" />
      {pendingReproLabel(status)}{queueDetails ? ` · ${queueDetails}` : ""}
    </span>
  );
}

function ArtifactButton({ artifact, label, icon, iconOnly = false }: { artifact: Artifact; label: string; icon?: ReactNode; iconOnly?: boolean }) {
  return (
    <a
      href={`${artifact.url}?download=1`}
      className={cn("inline-flex h-9 items-center justify-center rounded-md border border-slate-200 bg-white text-sm font-medium text-slate-900 hover:bg-slate-50", iconOnly ? "w-9" : "gap-2 px-3")}
      aria-label={iconOnly ? label : undefined}
      title={iconOnly ? label : undefined}
    >
      {icon || <Download className="h-4 w-4" />}
      {!iconOnly && label}
    </a>
  );
}

function statusLabel(status: FindingStatus) {
  return {
    needs_review: "Untriaged",
    open: "Open",
    in_progress: "In progress",
    fixed: "Fixed",
    dismissed: "False positive",
    duplicate: "Duplicate"
  }[status];
}

function outcomeLabel(outcome: ReproOutcome | "queued" | "starting" | "running" | "not_run" | "no_test") {
  return {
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
  }[outcome];
}

function reproState(outcome?: ReproOutcome | null, status?: ReproRunStatus | null) {
  if (status === "queued") return "queued" as const;
  if (status === "starting") return "starting" as const;
  if (status === "running") return "running" as const;
  return outcome;
}

export function pendingReproLabel(status?: ReproRunStatus) {
  if (status === "queued") return "Queued";
  if (status === "starting") return "Starting";
  return "Running";
}

export function queueStatusDetails(run: ReproRun, now = Date.now()) {
  if (run.runnerStatus !== "queued" && run.runnerStatus !== "starting") return null;
  const details = [];
  if (run.retryAt) {
    details.push(Date.parse(run.retryAt) > now
      ? `Automatic retry scheduled for ${formatDate(run.retryAt)}`
      : "Automatic retry is ready; waiting for a runner");
  } else if (run.platformRetry) {
    details.push("Automatic retry");
  }
  if (run.runnerStatus === "queued" && !run.retryAt && run.queuePosition !== null) {
    const ahead = Math.max(0, run.queuePosition - 1);
    details.push(`Approx. position ${run.queuePosition} (${ahead} ${ahead === 1 ? "job" : "jobs"} ahead)`);
  }
  if (run.activeWorkers !== null && run.workerCapacity !== null) {
    details.push(`${run.activeWorkers}/${run.workerCapacity} workers active`);
  }
  return details.join(" · ") || null;
}

function ingestionOutcomeLabel(outcome: IngestionOutcome) {
  return {
    success: "Success",
    schema_error: "Schema error",
    upload_error: "Upload error",
    server_error: "Server error"
  }[outcome];
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

export function formatRelativeDate(value: string, now = Date.now()) {
  const seconds = (Date.parse(value) - now) / 1000;
  const [unit, secondsPerUnit] = ([
    ["year", 31_536_000],
    ["month", 2_592_000],
    ["day", 86_400],
    ["hour", 3_600],
    ["minute", 60]
  ] as const).find(([, threshold]) => Math.abs(seconds) >= threshold) || ["second", 1];
  return relativeTimeFormatter.format(Math.sign(seconds) * Math.round(Math.abs(seconds) / secondsPerUnit), unit);
}

export function RelativeTimestamp({ timestamp, now }: { timestamp: string; now?: number }) {
  return <time dateTime={timestamp} title={timestamp}>{formatRelativeDate(timestamp, now)}</time>;
}

function formatDurationMs(durationMs: number) {
  return durationMs < MILLISECONDS_PER_SECOND
    ? `${durationMs}ms`
    : `${(durationMs / MILLISECONDS_PER_SECOND).toFixed(1)}s`;
}

function duration(start: string, finished: string | null, now: number) {
  const end = finished ? new Date(finished).getTime() : now;
  const seconds = Math.max(0, Math.round((end - new Date(start).getTime()) / 1000));
  return `${seconds}s`;
}

export default App;
