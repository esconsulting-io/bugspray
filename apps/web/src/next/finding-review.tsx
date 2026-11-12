import type { Artifact, AuthProfile, Finding, FindingDetail, FindingListResponse, FindingStatus, GitHubPullRequestStatus, ReproRun, ReproStepTiming, Settings, TenantMember } from "@shared/types";
import { FINDING_SEVERITY_BUCKETS, findingSeverityLevel, findingSeverityScoreLabel } from "@shared/severity";
import { descriptionSectionLabel } from "@shared/descriptions";
import { formatVideoTime } from "@shared/video";
import { ChevronRight, ExternalLink, Play, Square } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api, errorMessage } from "../api";
import { AgentHandoffMenu } from "../components/agent-handoff-menu";
import { FindingVideo } from "../components/finding-video";
import { PullRequestLink } from "../components/pull-request-link";
import { findingActivityDescription, formatActivityTime } from "../components/finding-collaboration-card";
import {
  addFindingComment,
  assigneeOptions,
  authProfileUnavailableReason,
  cancelReproRun,
  formatRunDuration,
  isVisibleReproRun,
  patchFinding,
  pendingReproLabel,
  reproExecutionUnavailableReason,
  startReproRun
} from "../finding-detail";
import { FindingDescription as SharedFindingDescription, InlineCodeText as SharedInlineCodeText, ReproStepText } from "../finding-text";
import { fetchFindings, mergeFindingPages, sideFindingsParams, sideSortOptions } from "../findings-query";
import { formatDateTime } from "../format";
import { findingStatuses, statusLabel } from "../finding-status";
import { loadLatest } from "../request-guards";
import { ErrorAlert, formatRelativeTime, reportFailure, reproPresentation, runBusy, SearchField, SelectControl, SeverityBadge, ShellHeader } from "./shared";

const nextCodeClassName = "bugspray-next-mono rounded bg-[#f4f4f5] px-1 py-0.5 text-[0.9em] text-[#171717]";
const sortLabels: Record<string, string> = { newest: "Newest first", oldest: "Oldest first" };
const sortOptions = sideSortOptions.map((option) => ({ ...option, label: sortLabels[option.value] || option.label }));

function runDuration(run: ReproRun, now: number) {
  return formatRunDuration(run.startedAt || run.queuedAt, run.finishedAt, now);
}

/** The classic availability checks, worded for a hint (the server is the authority). */
function reproUnavailableReason(finding: Finding, profiles: AuthProfile[], settings: Settings | null) {
  return (settings && reproExecutionUnavailableReason(settings)) || authProfileUnavailableReason(finding, profiles, (profile) => `${profile.name} is not ready`);
}

function InlineCodeText({ children }: { children: string }) {
  return <SharedInlineCodeText codeClassName={nextCodeClassName}>{children}</SharedInlineCodeText>;
}

// ---------------------------------------------------------------------------
// Evidence and description helpers
// ---------------------------------------------------------------------------

type EvidenceGroup = { id: string; label: string; artifacts: Artifact[]; run: ReproRun | null; timestamp: string };

const byCreated = (left: { createdAt: string }, right: { createdAt: string }) => Date.parse(left.createdAt) - Date.parse(right.createdAt);
const byQueued = (left: ReproRun, right: ReproRun) => Date.parse(left.queuedAt) - Date.parse(right.queuedAt);

/** Attempt number = 1-based position among visible runs ordered by queue time (the API has no attempt field for regular runs). */
function attemptNumbers(detail: FindingDetail) {
  return new Map(detail.reproRuns.filter(isVisibleReproRun).sort(byQueued).map((run, index) => [run.id, index + 1]));
}

/**
 * Like App.tsx `evidenceGroups`, but the original report only uses videos uploaded with the finding
 * (`reproRunId === null`); classic also counts repro-run videos there.
 */
function evidenceSources(detail: FindingDetail, attempts: Map<string, number>) {
  const videos = (artifacts: Artifact[]) => artifacts.filter((artifact) => artifact.kind === "video").sort(byCreated);
  const originalVideos = videos(detail.artifacts.filter((artifact) => !artifact.reproRunId));
  const latestRuns = new Map<string, EvidenceGroup>();
  for (const run of detail.reproRuns.filter(isVisibleReproRun).sort(byQueued)) {
    const artifacts = videos(run.artifacts || []);
    if (!artifacts.length) continue;
    const outcome = run.outcome ? reproPresentation(run.outcome).label : pendingReproLabel(run.runnerStatus);
    latestRuns.set(JSON.stringify([run.verificationPullRequestUrl, run.outcome]), {
      id: `run:${run.id}`,
      label: `Repro ${attempts.get(run.id)} · ${outcome}`,
      artifacts,
      run,
      timestamp: run.startedAt || run.queuedAt
    });
  }
  const runs = [...latestRuns.values()].sort((left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp));
  const original: EvidenceGroup = { id: `original:${detail.id}`, label: "Reported video", artifacts: originalVideos, run: null, timestamp: detail.createdAt };
  return { original, runs };
}

/** Preserve multi-paragraph sections until the next heading in the submitted description. */
function descriptionSections(description: string) {
  const sections = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of description.split(/\r?\n/)) {
    // Existing reports also use "Impact" before the standardized "User impact" heading.
    const heading = descriptionSectionLabel(line) || (/^\s*Impact:/i.test(line) ? "Impact" : null);
    if (heading) {
      current = [];
      sections.set(heading.toLowerCase(), current);
      const text = line.slice(line.indexOf(":") + 1).trim();
      if (text) current.push(text);
    } else if (current) current.push(line);
  }
  const read = (name: string) => sections.get(name)?.join("\n").trim() || null;
  return { summary: read("what happened"), expected: read("expected behavior"), actual: read("actual behavior") };
}

function FindingDescription({ description }: { description: string }) {
  return (
    <SharedFindingDescription
      description={description}
      className="whitespace-pre-wrap text-sm leading-[21px] text-[#404040]"
      labelClassName="font-medium text-[#171717]"
      codeClassName={nextCodeClassName}
    />
  );
}

function displayUrl(url: string) {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

const statusOptions = findingStatuses.map((status) => ({ value: status, label: statusLabel(status) }));
const ALL_STATUSES = "__all__";
const UNASSIGNED = "__unassigned__";
const SPLIT_BOUNDS = { primaryMin: 300, companionMin: 560 };
const DEFAULT_PRIMARY_SIZE = 380;
const EMPTY_PAGINATION = { page: 1, pageSize: 0, total: 0, totalPages: 1 };

type SelectRequest = CustomEvent<{ value: string }>;
type TabValue = "evidence" | "details" | "history" | "activity";

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export function FindingReviewPage({ canContribute }: { canContribute: boolean }) {
  const { id } = useParams();
  const navigate = useNavigate();

  // Detail state
  const [detail, setDetail] = useState<FindingDetail | null>(null);
  const [detailError, setDetailError] = useState("");
  const [members, setMembers] = useState<TenantMember[]>([]);
  const [authProfiles, setAuthProfiles] = useState<AuthProfile[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [actionError, setActionError] = useState("");
  const [reproError, setReproError] = useState("");
  const [reproBusy, setReproBusy] = useState(false);
  const [updating, setUpdating] = useState<"" | "status" | "severity" | "assignee">("");
  const [dismissPending, setDismissPending] = useState(false);
  const [tab, setTab] = useState<TabValue>("evidence");
  const [selectedEvidenceId, setSelectedEvidenceId] = useState("");
  const [activeStep, setActiveStep] = useState<number | null>(null);
  const [controlsRequest, setControlsRequest] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [theaterMode, setTheaterMode] = useState(() => localStorage.getItem("bugspray:theater-mode") !== "false");
  const detailVersion = useRef(0);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  // List state (kept across finding switches: the route element stays mounted)
  const [findings, setFindings] = useState<Finding[]>([]);
  const [pagination, setPagination] = useState<NonNullable<FindingListResponse["pagination"]>>(EMPTY_PAGINATION);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState("");
  const [sortMode, setSortMode] = useState("newest");
  const [statusFilter, setStatusFilter] = useState("");
  const [searchDraft, setSearchDraft] = useState("");
  const [query, setQuery] = useState("");
  const listVersion = useRef(0);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const scrolledToSelection = useRef(false);

  const [primarySize, setPrimarySize] = useState(DEFAULT_PRIMARY_SIZE);

  useEffect(() => { localStorage.setItem("bugspray:theater-mode", String(theaterMode)); }, [theaterMode]);

  useEffect(() => {
    // The player owns T when present; findings without a video need the same shortcut.
    function toggleWithoutVideo(event: KeyboardEvent) {
      if (videoRef.current || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.key.toLowerCase() !== "t") return;
      if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable]")) return;
      event.preventDefault();
      setTheaterMode((enabled) => !enabled);
    }
    window.addEventListener("keydown", toggleWithoutVideo);
    return () => window.removeEventListener("keydown", toggleWithoutVideo);
  }, []);

  async function loadDetail() {
    if (!id) return;
    const version = ++detailVersion.current;
    try {
      const next = await api<FindingDetail>(`/api/findings/${encodeURIComponent(id)}`);
      if (version !== detailVersion.current) return;
      setDetail(next);
      setDetailError("");
      if (id !== String(next.publicNumber)) navigate(`/next/findings/${next.publicNumber}`, { replace: true });
    } catch (err) {
      if (version === detailVersion.current) setDetailError(errorMessage(err));
    }
  }

  /** Loads the first page, replacing the list, or appends a later page. */
  async function loadFindings(page = 1) {
    const params = sideFindingsParams(sortMode, page, { q: query, status: statusFilter });
    await loadLatest(listVersion, { setLoading: setListLoading, setError: setListError }, () => fetchFindings(params), (data) => {
      setFindings((current) => mergeFindingPages(current, data.findings, page > 1));
      setPagination(data.pagination || { page, pageSize: data.findings.length, total: data.findings.length, totalPages: page });
      setListError("");
    });
  }

  useEffect(() => {
    setSelectedEvidenceId("");
    setActiveStep(null);
    setActionError("");
    setReproError("");
    setDismissPending(false);
    void loadDetail();
  }, [id]);

  useEffect(() => {
    void reportFailure(() => Promise.all([
      api<{ members: TenantMember[] }>("/api/members").then((data) => setMembers(data.members)),
      api<{ authProfiles: AuthProfile[] }>("/api/auth-profiles").then((data) => setAuthProfiles(data.authProfiles)),
      api<Settings>("/api/settings").then(setSettings)
    ]), setActionError);
  }, []);

  useEffect(() => {
    void loadFindings();
  }, [sortMode, statusFilter, query]);

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(searchDraft.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [searchDraft]);

  // Poll while a repro run is in flight, as the classic page does.
  const latestRun = detail?.latestReproRun || null;
  const runPending = Boolean(latestRun && !latestRun.finishedAt);
  useEffect(() => {
    if (!runPending) return;
    const timer = window.setInterval(() => void loadDetail(), 2000);
    return () => window.clearInterval(timer);
  }, [id, runPending, latestRun?.id]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), runPending ? 1000 : 60_000);
    return () => window.clearInterval(timer);
  }, [runPending]);

  // Bring the selected finding into view once, on first load; later switches keep the user's scroll position.
  useEffect(() => {
    if (scrolledToSelection.current || !detail || !findings.length) return;
    scrolledToSelection.current = true;
    listScrollRef.current?.querySelector<HTMLElement>("[aria-current='page']")?.scrollIntoView({ block: "nearest" });
  }, [detail, findings]);

  async function runUpdate(kind: "status" | "severity" | "assignee", update: Partial<Finding>) {
    if (!detail) return;
    setActionError("");
    await runBusy((busy) => setUpdating(busy ? kind : ""), setActionError, async () => {
      const updated = await patchFinding(detail.id, update);
      setFindings((current) => current.map((finding) => finding.id === updated.id ? { ...finding, ...updated } : finding));
      await loadDetail();
    });
  }

  async function runReproAction(request: () => Promise<unknown>) {
    setReproError("");
    await runBusy(setReproBusy, setReproError, async () => {
      await request();
      await loadDetail();
    });
  }

  const filtersActive = Boolean(query || statusFilter);
  const visibleFindings = detail && !filtersActive && findings.length && !findings.some((finding) => finding.id === detail.id)
    ? [detail, ...findings]
    : findings;
  const remaining = pagination.total - findings.length;

  const list = (
    <section className="flex h-full min-h-0 flex-col" aria-label="Findings">
      <div className="flex shrink-0 flex-col gap-2 border-b border-[#e5e5e5] p-4">
        <SearchField
          id="bugspray-next-search"
          name="q"
          aria-label="Search findings or tags"
          placeholder="Search findings or tags"
          onInput={(event) => setSearchDraft(event.currentTarget.value)}
        />
        <div className="flex items-center justify-between gap-2">
          <acorn-select size="xs" fitContent controlled value={statusFilter || ALL_STATUSES} class="bugspray-review-filter" onselect-change-request={(event: Event) => {
            const value = (event as SelectRequest).detail.value;
            setStatusFilter(value === ALL_STATUSES ? "" : value);
          }}>
            <label htmlFor="finding-review-status-filter" className="sr-only">Filter by status</label>
            <SelectControl id="finding-review-status-filter" options={statusOptions}>
              <option value={ALL_STATUSES}>+ Status</option>
            </SelectControl>
          </acorn-select>
          <div className="flex items-center gap-1 text-xs text-[#6b6b6b]">
            <span aria-live="polite">{pagination.total} {pagination.total === 1 ? "finding" : "findings"} ·</span>
            <acorn-select size="xs" fitContent controlled value={sortMode} class="bugspray-review-sort" onselect-change-request={(event: Event) => setSortMode((event as SelectRequest).detail.value)}>
              <label htmlFor="finding-review-sort" className="sr-only">Sort findings</label>
              <SelectControl id="finding-review-sort" options={sortOptions} />
            </acorn-select>
          </div>
        </div>
      </div>
      <div ref={listScrollRef} className="min-h-0 flex-1 overflow-auto p-2">
        {listError && <ErrorAlert message={listError} />}
        <acorn-list>
          <ul aria-label="Findings" className="flex flex-col gap-0.5">
            {visibleFindings.map((finding) => (
              <li key={finding.id}>
                <FindingListRow finding={finding} selected={finding.id === detail?.id} now={now} />
              </li>
            ))}
          </ul>
        </acorn-list>
        {!listLoading && !listError && visibleFindings.length === 0 && (
          <p className="px-3 py-6 text-center text-sm text-[#6b6b6b]">No findings match these filters.</p>
        )}
        {listLoading && pagination.pageSize === 0 && <p role="status" className="px-3 py-6 text-center text-xs text-[#6b6b6b]">Loading findings…</p>}
        {pagination.page < pagination.totalPages && (
          <div className="px-1 pb-2 pt-3">
            <acorn-button variant="secondary" size="sm" loading={listLoading} class="w-full">
              <button type="button" className="w-full" disabled={listLoading} onClick={() => void loadFindings(pagination.page + 1)}>
                <span>Show {Math.min(pagination.pageSize, remaining)} more</span>
              </button>
            </acorn-button>
          </div>
        )}
      </div>
    </section>
  );

  return (
    <>
      <ShellHeader crumbs={[{ label: "Findings", to: "/next" }, { label: detail ? `#${detail.publicNumber}` : `#${id ?? ""}` }]} />
      <style>{reviewStyles}</style>
      <div className="bugspray-review flex min-h-0 flex-1 flex-col">
        <acorn-split-layout
          view={theaterMode ? "companion" : "split"}
          primaryLabel="Findings"
          companionLabel="Finding review"
          primarySize={primarySize}
          bounds={SPLIT_BOUNDS}
          class="min-h-0 flex-1"
          onsplit-resize={(event: Event) => {
            if (event.target !== event.currentTarget) return;
            const resize = event as CustomEvent<{ phase: string; primarySize: number }>;
            if (resize.detail.phase === "update") setPrimarySize(resize.detail.primarySize);
            if (resize.detail.phase === "end" && resize.detail.primarySize <= SPLIT_BOUNDS.primaryMin) {
              setTheaterMode(true);
              setPrimarySize(DEFAULT_PRIMARY_SIZE);
            }
          }}
        >
          <div slot="primary" className="h-full min-h-0">{list}</div>
          <div slot="companion" className="h-full min-h-0">
            {detailError && !detail ? (
              <div className="p-8">
                <acorn-inline-alert tone="critical">
                  <div data-acorn-inline-alert-message><p><strong>Finding unavailable.</strong> {detailError}</p></div>
                </acorn-inline-alert>
              </div>
            ) : !detail ? (
              <div className="flex flex-col gap-3 px-8 pt-6" role="status" aria-label="Loading finding">
                <acorn-skeleton style={{ inlineSize: "40%", blockSize: "16px" }}></acorn-skeleton>
                <acorn-skeleton style={{ inlineSize: "70%", blockSize: "32px" }}></acorn-skeleton>
                <acorn-skeleton style={{ inlineSize: "100%", blockSize: "320px" }}></acorn-skeleton>
              </div>
            ) : (
              <FindingPanel
                detail={detail}
                detailError={detailError}
                canContribute={canContribute}
                members={members}
                authProfiles={authProfiles}
                settings={settings}
                actionError={actionError}
                reproError={reproError}
                reproBusy={reproBusy}
                updating={updating}
                dismissPending={dismissPending}
                tab={tab}
                now={now}
                selectedEvidenceId={selectedEvidenceId}
                activeStep={activeStep}
                controlsRequest={controlsRequest}
                videoRef={videoRef}
                theaterMode={theaterMode}
                onToggleTheater={() => setTheaterMode((enabled) => !enabled)}
                onTab={setTab}
                onActionError={setActionError}
                onFixStarted={() => { void loadDetail(); void loadFindings(); }}
                onClose={() => navigate("/next")}
                onRunRepro={() => void runReproAction(() => startReproRun(detail.id))}
                onStopRepro={(run) => void runReproAction(() => cancelReproRun(run.id))}
                onDismissReproError={() => setReproError("")}
                onStatus={(status) => {
                  if (status === "dismissed") setDismissPending(true);
                  else void runUpdate("status", { status });
                }}
                onDismiss={async (feedback) => {
                  await runUpdate("status", { status: "dismissed", ...(feedback ? { falsePositiveFeedback: feedback } : {}) });
                  setDismissPending(false);
                }}
                onCancelDismiss={() => setDismissPending(false)}
                onSeverity={(severity) => void runUpdate("severity", { severity })}
                onAssignee={(assigneeEmail) => void runUpdate("assignee", { assigneeEmail })}
                onSelectEvidence={(groupId) => {
                  setSelectedEvidenceId(groupId);
                  setActiveStep(null);
                }}
                onActiveStep={setActiveStep}
                onSeek={(startMs, index) => {
                  const video = videoRef.current;
                  if (!video) return;
                  video.currentTime = startMs / 1000;
                  setActiveStep(index);
                  setControlsRequest((current) => current + 1);
                }}
                onComment={async (body) => {
                  await addFindingComment(detail.id, body);
                  await loadDetail();
                }}
              />
            )}
          </div>
        </acorn-split-layout>
      </div>
    </>
  );
}

function FindingListRow({ finding, selected, now }: { finding: Finding; selected: boolean; now: number }) {
  const outcome = finding.latestRunnerStatus && finding.latestRunnerStatus !== "finished" && !finding.latestOutcome
    ? { label: pendingReproLabel(finding.latestRunnerStatus), className: "font-medium text-[#1d4ed8]" }
    : reproPresentation(finding.latestOutcome, finding.hasReproScript ?? true);
  return (
    <Link
      to={`/next/findings/${finding.publicNumber}`}
      aria-current={selected ? "page" : undefined}
      onClick={(event) => {
        if (selected) event.preventDefault();
      }}
      className={`flex flex-col gap-1.5 rounded-md p-3 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[#171717] ${selected ? "bg-[var(--acorn-app-pressed-background,#ebebeb)]" : "hover:bg-[var(--acorn-app-subtle-background,#f5f5f5)]"}`}
    >
      <span className="flex items-center justify-between gap-2">
        <span className="bugspray-next-mono text-xs leading-4 text-[#6b6b6b]">#{finding.publicNumber}</span>
        <SeverityBadge severity={finding.severity} />
      </span>
      <span className={`text-sm leading-5 text-[#171717] ${selected ? "font-medium" : ""}`}><InlineCodeText>{finding.title}</InlineCodeText></span>
      <span className={`text-xs leading-4 ${outcome.className.replace("font-medium", "font-normal")}`}>
        {outcome.label}{finding.latestReproAt ? ` · ${formatRelativeTime(finding.latestReproAt, now)}` : ""}
      </span>
    </Link>
  );
}

type FindingPanelProps = {
  detail: FindingDetail;
  detailError: string;
  canContribute: boolean;
  members: TenantMember[];
  authProfiles: AuthProfile[];
  settings: Settings | null;
  actionError: string;
  reproError: string;
  reproBusy: boolean;
  updating: string;
  dismissPending: boolean;
  tab: TabValue;
  now: number;
  selectedEvidenceId: string;
  activeStep: number | null;
  controlsRequest: number;
  videoRef: { current: HTMLVideoElement | null };
  theaterMode: boolean;
  onToggleTheater: () => void;
  onTab: (tab: TabValue) => void;
  onActionError: (message: string) => void;
  onFixStarted: () => void;
  onClose: () => void;
  onRunRepro: () => void;
  onStopRepro: (run: ReproRun) => void;
  onDismissReproError: () => void;
  onStatus: (status: FindingStatus) => void;
  onDismiss: (feedback: string) => Promise<void>;
  onCancelDismiss: () => void;
  onSeverity: (severity: number) => void;
  onAssignee: (email: string | null) => void;
  onSelectEvidence: (groupId: string) => void;
  onActiveStep: (index: number | null) => void;
  onSeek: (startMs: number, index: number) => void;
  onComment: (body: string) => Promise<void>;
};

function FindingPanel(props: FindingPanelProps) {
  const navigate = useNavigate();
  const { detail, canContribute, members, now } = props;
  const attempts = attemptNumbers(detail);
  const latestRun = detail.latestReproRun;
  const activeRun = latestRun && !latestRun.finishedAt ? latestRun : null;
  const reproHint = reproUnavailableReason(detail, props.authProfiles, props.settings);
  const level = findingSeverityLevel(detail.severity);
  const linkedRun = detail.reproRuns.find((run) => run.verificationPullRequestUrl);
  const [pullRequestStatus, setPullRequestStatus] = useState<GitHubPullRequestStatus | null>(null);
  useEffect(() => {
    let active = true;
    setPullRequestStatus(null);
    if (linkedRun) void api<{ status: GitHubPullRequestStatus | null }>(`/api/repro-runs/${encodeURIComponent(linkedRun.id)}/pull-request-status`)
      .then((result) => { if (active) setPullRequestStatus(result.status); })
      .catch(() => { if (active) setPullRequestStatus(null); });
    return () => { active = false; };
  }, [linkedRun?.id, linkedRun?.verificationPullRequestUrl]);

  const assigneeChoices = assigneeOptions(members, detail.assigneeEmail, UNASSIGNED);

  return (
    <acorn-panel
      label={`Finding #${detail.publicNumber}`}
      dismissAction="close"
      dismissLabel="Close finding"
      class="bugspray-review-panel"
      onpanel-dismiss-request={(event: Event) => {
        if (event.target === event.currentTarget) props.onClose();
      }}
    >
      <acorn-heading slot="header" size="xl">
        <h1 className="text-2xl font-medium leading-8 tracking-[-0.01em] text-[#171717]"><InlineCodeText>{detail.title}</InlineCodeText></h1>
      </acorn-heading>
      <div slot="actions" className="flex items-center gap-2">
        <AgentHandoffMenu key={detail.id} appearance="acorn" finding={detail} repository={props.settings?.githubRepository} canContribute={canContribute} onStarted={props.onFixStarted} onError={props.onActionError} />
        <acorn-button variant="primary" size="sm" loading={props.reproBusy}>
          <button
            type="button"
            disabled={!canContribute || props.reproBusy || (!activeRun && Boolean(reproHint))}
            title={!canContribute ? "Read-only members cannot run repros" : activeRun ? "Stop the running repro" : reproHint || undefined}
            onClick={() => activeRun ? props.onStopRepro(activeRun) : props.onRunRepro()}
          >
            <span data-acorn-button-icon="start" aria-hidden="true">
              {activeRun ? <Square className="h-3 w-3 fill-current" /> : <Play className="h-3 w-3 fill-current" />}
            </span>
            <span>{activeRun ? `Stop repro (${pendingReproLabel(activeRun.runnerStatus).toLowerCase()})` : "Run repro"}</span>
          </button>
        </acorn-button>
        <acorn-button variant="secondary" size="sm">
          <button type="button" disabled={!detail.nextOpenFinding} title={detail.nextOpenFinding ? `Next open finding: ${detail.nextOpenFinding.title}` : "No older open findings"} onClick={() => {
            if (detail.nextOpenFinding) navigate(`/next/findings/${detail.nextOpenFinding.publicNumber}`);
          }} aria-label="Next open finding"><ChevronRight aria-hidden="true" className="h-4 w-4" /></button>
        </acorn-button>
      </div>

      <div className="flex flex-col">
        <div className="flex flex-col gap-3 px-8">
          <div className="flex flex-wrap items-center gap-2">
            <acorn-select size="sm" fitContent controlled value={detail.status} onselect-change-request={(event: Event) => props.onStatus((event as SelectRequest).detail.value as FindingStatus)}>
              <label htmlFor="finding-review-status" className="sr-only">Status</label>
              <SelectControl id="finding-review-status" disabled={!canContribute || props.updating === "status"} options={statusOptions} />
            </acorn-select>
            <acorn-select size="sm" fitContent controlled value={level} onselect-change-request={(event: Event) => {
              const bucket = FINDING_SEVERITY_BUCKETS.find((candidate) => candidate.level === (event as SelectRequest).detail.value);
              if (bucket) props.onSeverity(bucket.score);
            }}>
              <label htmlFor="finding-review-severity" className="sr-only">Severity</label>
              <select id="finding-review-severity" data-acorn-select-control disabled={!canContribute || props.updating === "severity"}>
                {FINDING_SEVERITY_BUCKETS.map(({ level: option }) => <option key={option} value={option}>{option}</option>)}
              </select>
            </acorn-select>
            <acorn-select size="sm" fitContent controlled value={detail.assigneeEmail || UNASSIGNED} onselect-change-request={(event: Event) => {
              const value = (event as SelectRequest).detail.value;
              props.onAssignee(value === UNASSIGNED ? null : value);
            }}>
              <label htmlFor="finding-review-assignee" className="sr-only">Assignee</label>
              <SelectControl id="finding-review-assignee" disabled={!canContribute || props.updating === "assignee"} options={assigneeChoices} />
            </acorn-select>
            {detail.url && (
              <a href={detail.url} target="_blank" rel="noreferrer" className="inline-flex min-w-0 items-center gap-1 pl-1 text-[13px] leading-4 text-[#6b6b6b] hover:text-[#171717]" title={detail.url}>
                <span className="truncate">{displayUrl(detail.url)}</span>
                <ExternalLink aria-hidden="true" className="h-3 w-3 shrink-0" />
              </a>
            )}
            {linkedRun && <PullRequestLink run={linkedRun} status={pullRequestStatus} header renderStatus={(status) => (
              <acorn-badge tone={status === "merged" ? "success" : status === "open" ? "info" : "neutral"}>
                <span data-acorn-badge-label>{status[0].toUpperCase()}{status.slice(1)}</span>
              </acorn-badge>
            )} />}
          </div>
          {props.actionError && (
            <acorn-inline-alert tone="critical" announcement="polite">
              <div data-acorn-inline-alert-message><p>{props.actionError}</p></div>
            </acorn-inline-alert>
          )}
          {props.dismissPending && <DismissForm onSubmit={props.onDismiss} onCancel={props.onCancelDismiss} />}
        </div>

        <acorn-tabs
          label="Finding views"
          controlled
          value={props.tab}
          class="bugspray-review-tabs"
          ontabs-change-request={(event: Event) => props.onTab((event as CustomEvent<{ value: TabValue }>).detail.value)}
        >
          <div data-acorn-tabs-list>
            <button type="button" data-acorn-tabs-tab="evidence">Evidence</button>
            <button type="button" data-acorn-tabs-tab="details">Details</button>
            <button type="button" data-acorn-tabs-tab="history">Repro history</button>
            <button type="button" data-acorn-tabs-tab="activity">
              Activity <span className="bugspray-next-mono ml-1.5 text-xs text-[#6b6b6b]">{detail.activity.length}</span>
            </button>
          </div>
          <div data-acorn-tabs-panels>
            <section data-acorn-tabs-panel="evidence">
              <EvidenceTab {...props} attempts={attempts} />
            </section>
            <section data-acorn-tabs-panel="details">
              <DetailsTab detail={detail} authProfiles={props.authProfiles} />
            </section>
            <section data-acorn-tabs-panel="history">
              <ReproHistoryTab detail={detail} attempts={attempts} now={now} />
            </section>
            <section data-acorn-tabs-panel="activity">
              <ActivityTab detail={detail} canContribute={canContribute} now={now} onComment={props.onComment} />
            </section>
          </div>
        </acorn-tabs>
      </div>
    </acorn-panel>
  );
}

function DismissForm({ onSubmit, onCancel }: { onSubmit: (feedback: string) => Promise<void>; onCancel: () => void }) {
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="flex flex-col gap-2 rounded-lg border border-[#e5e5e5] p-3"
      onSubmit={(event) => {
        event.preventDefault();
        setBusy(true);
        void onSubmit(feedback.trim()).finally(() => setBusy(false));
      }}
    >
      <p className="text-[13px] font-medium">Mark as false positive</p>
      <acorn-textarea>
        <textarea
          aria-label="False positive feedback (optional)"
          placeholder="Why is this not a real defect? (optional)"
          rows={2}
          value={feedback}
          onChange={(event) => setFeedback(event.target.value)}
        />
      </acorn-textarea>
      <div className="flex justify-end gap-2">
        <acorn-button variant="ghost" size="sm"><button type="button" onClick={onCancel}>Cancel</button></acorn-button>
        <acorn-button variant="primary" size="sm" loading={busy}><button type="submit" disabled={busy}>Dismiss finding</button></acorn-button>
      </div>
    </form>
  );
}

function LatestReproAlert({ detail, reproError, onDismissError }: {
  detail: FindingDetail; reproError: string; onDismissError: () => void;
}) {
  const run = detail.latestReproRun;
  const outcome = run?.outcome ? reproPresentation(run.outcome) : null;
  return <>
    {reproError && <acorn-inline-alert tone="critical" announcement="assertive">
      <div data-acorn-inline-alert-message><p><strong>Run repro failed.</strong> {reproError}</p></div>
      <div data-acorn-inline-alert-actions><acorn-button variant="ghost" size="sm"><button type="button" onClick={onDismissError}>Dismiss</button></acorn-button></div>
    </acorn-inline-alert>}
    <p className="text-[13px] leading-[18px] text-[#6b6b6b]" aria-live="polite">
      {run ? <>Last repro: <span className={!run.finishedAt ? "text-blue-700" : outcome?.className}>{!run.finishedAt ? pendingReproLabel(run.runnerStatus) : outcome?.label || "No outcome recorded"}</span>
        {" · "}<time dateTime={run.startedAt || run.queuedAt} title={formatDateTime(run.startedAt || run.queuedAt)}>{formatRelativeTime(run.startedAt || run.queuedAt)}</time>
        {run.finishedAt && <> · {runDuration(run, Date.now())}</>}
        {detail.status === "fixed" && run.outcome === "reproduced" && " · Finding is currently marked fixed."}
      </> : "No repro has run for this finding yet."}
    </p>
  </>;
}

function EvidenceTab(props: FindingPanelProps & { attempts: Map<string, number> }) {
  const { detail, attempts } = props;
  const { original, runs } = evidenceSources(detail, attempts);
  const groups = original.artifacts.length ? [original, ...runs] : runs;
  const selected = groups.find((group) => group.id === props.selectedEvidenceId) || groups.at(-1);
  const artifact = selected?.artifacts.at(-1);
  const downloadArtifact = artifact && !selected?.run
    ? detail.artifacts.find((candidate) => candidate.kind === "download_video" && !candidate.reproRunId) || artifact
    : artifact;
  const timings = selected?.run?.reproStepTimings || [];
  const { summary, expected, actual } = descriptionSections(detail.description);
  const evidenceSummary = selected?.run?.summary || summary;
  const pageUrl = selected?.run?.verificationTargetUrl || detail.url;

  return (
    <div className="flex flex-col gap-4 px-8 py-6">
      <LatestReproAlert detail={detail} reproError={props.reproError} onDismissError={props.onDismissReproError} />
      <div className="bugspray-review-evidence">
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <div className="flex flex-col overflow-hidden rounded-lg border border-[#e5e5e5]">
            <div className="flex h-7 shrink-0 items-center gap-1.5 border-b border-[#e5e5e5] bg-[var(--acorn-app-subtle-background,#fafafa)] px-2.5" aria-hidden={!pageUrl}>
              <span className="h-[7px] w-[7px] rounded-full bg-[#d4d4d4]" />
              <span className="h-[7px] w-[7px] rounded-full bg-[#d4d4d4]" />
              <span className="h-[7px] w-[7px] rounded-full bg-[#d4d4d4]" />
              {pageUrl && <span className="bugspray-next-mono truncate pl-2 text-[11px] leading-[14px] text-[#6b6b6b]">{displayUrl(pageUrl)}</span>}
            </div>
            {artifact && downloadArtifact ? (
              <div className="bugspray-review-video">
                <FindingVideo
                  key={artifact.id}
                  artifact={artifact}
                  downloadArtifact={downloadArtifact}
                  theaterMode={props.theaterMode}
                  onToggleTheater={props.onToggleTheater}
                  videoRef={props.videoRef}
                  controlsRequest={props.controlsRequest}
                  stepTimings={timings}
                  onActiveStepChange={props.onActiveStep}
                />
              </div>
            ) : (
              <p className="flex h-[250px] items-center justify-center bg-white text-sm text-[#6b6b6b]">No video was recorded for this finding.</p>
            )}
          </div>
          <section aria-label="Evidence summary" className="border-t border-[#e5e5e5] pt-3">
            <dl className="flex flex-col gap-3 text-sm leading-[21px] text-[#404040]">
              <div><dt className="text-[13px] font-medium text-[#171717]">Summary</dt><dd className="mt-1 whitespace-pre-wrap">{evidenceSummary ? <InlineCodeText>{evidenceSummary}</InlineCodeText> : <FindingDescription description={detail.description} />}</dd></div>
              {selected?.run?.error && <div><dt className="text-[13px] font-medium text-[#171717]">Error</dt><dd className="mt-1 whitespace-pre-wrap"><InlineCodeText>{selected.run.error}</InlineCodeText></dd></div>}
            </dl>
          </section>
          {groups.length > 1 ? <acorn-button-group treatment="connected" size="sm" aria-label="Video source">
            {groups.map((group) => {
              const isSelected = group.id === selected?.id;
              const available = group.artifacts.length > 0;
              return (
                <acorn-button
                  key={group.id}
                  variant="secondary"
                  size="sm"
                  class={isSelected ? "bugspray-review-pressed" : undefined}
                >
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    disabled={!available}
                    title={available ? `${group.label} · ${formatDateTime(group.timestamp)}` : "No video was uploaded with the original report"}
                    onClick={() => props.onSelectEvidence(group.id)}
                  >
                    {group.label}
                  </button>
                </acorn-button>
              );
            })}
          </acorn-button-group> : null}
        </div>

        <div className="flex min-w-0 flex-col gap-5">
          <ReproductionSteps steps={detail.reproSteps} timings={timings} artifact={artifact} activeStep={props.activeStep} onSeek={props.onSeek} />
          <acorn-information-list layout="list" separators="none" class="bugspray-review-behavior">
            <dl aria-label="Reported behavior">
              {expected && <div><dt>Expected behavior</dt><dd><InlineCodeText>{expected}</InlineCodeText></dd></div>}
              {actual && <div><dt>Actual behavior</dt><dd><InlineCodeText>{actual}</InlineCodeText></dd></div>}
              {!expected && !actual && <div><dt>Description</dt><dd><FindingDescription description={detail.description} /></dd></div>}
            </dl>
          </acorn-information-list>
        </div>
      </div>
    </div>
  );
}

function ReproductionSteps({ steps, timings, artifact, activeStep, onSeek }: {
  steps: string[];
  timings: ReproStepTiming[];
  artifact: Artifact | undefined;
  activeStep: number | null;
  onSeek: (startMs: number, index: number) => void;
}) {
  const jumpTarget = timings.at(-1);
  return (
    <div className="flex flex-col gap-2 border-t border-[#e5e5e5] pt-4">
      <h2 className="text-[13px] font-medium leading-4 text-[#171717]">Reproduction</h2>
      {steps.length === 0 ? (
        <p className="text-sm text-[#6b6b6b]">No reproduction steps were reported.</p>
      ) : (
        <ol className="flex flex-col gap-1">
          {steps.map((step, index) => {
            const timing = timings.find((candidate) => candidate.index === index + 1);
            const active = timing && timing.index === activeStep;
            const content = (
              <>
                <span className="bugspray-next-mono w-4 shrink-0 pt-0.5 text-[13px] leading-4 text-[#6b6b6b]" aria-hidden="true">{index + 1}</span>
                <span className="min-w-0 flex-1 text-sm leading-5 text-[#171717]"><ReproStepText codeClassName={nextCodeClassName}>{step}</ReproStepText></span>
              </>
            );
            return (
              <li key={`${index}-${step}`}>
                {timing && artifact ? (
                  <button
                    type="button"
                    className={`-mx-1.5 flex w-[calc(100%+12px)] gap-2 rounded-md px-1.5 py-0.5 text-left transition-colors hover:bg-[#f5f5f5] focus-visible:outline-2 focus-visible:outline-[#171717] ${active ? "bg-[var(--acorn-app-danger-background,#fef2f2)]" : ""}`}
                    aria-current={active ? "step" : undefined}
                    aria-label={`Jump to repro step ${timing.index} at ${formatVideoTime(timing.startMs / 1000)}`}
                    onClick={() => onSeek(timing.startMs, timing.index)}
                  >
                    {content}
                  </button>
                ) : (
                  <div className="flex gap-2 py-0.5">{content}</div>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {jumpTarget && artifact && (
        <div className="pt-0.5">
          <acorn-button variant="link" size="xs" class="bugspray-review-jump">
            <button type="button" onClick={() => onSeek(jumpTarget.startMs, jumpTarget.index)}>
              Jump to step {jumpTarget.index} · {formatVideoTime(jumpTarget.startMs / 1000)}
            </button>
          </acorn-button>
        </div>
      )}
    </div>
  );
}

function DetailsTab({ detail, authProfiles }: { detail: FindingDetail; authProfiles: AuthProfile[] }) {
  const authentication = !detail.requiresAuth
    ? "Logged out"
    : authProfiles.find((profile) => profile.id === detail.authProfileId)?.name || (detail.authProfileId ? "Authentication profile missing" : "No authentication profile assigned");
  const rows: Array<[string, ReactNode]> = [
    ["Status", statusLabel(detail.status)],
    ["Severity", `${findingSeverityLevel(detail.severity)} (${findingSeverityScoreLabel(detail.severity)})`],
    ["Assignee", detail.assigneeEmail || "Unassigned"],
    ["Reported by", detail.agentName || "Unknown"],
    ["Reported", formatDateTime(detail.createdAt)],
    ["Updated", formatDateTime(detail.updatedAt)],
    ["Page", detail.url ? <a className="underline decoration-[#d4d4d4] underline-offset-2 hover:decoration-[#171717]" href={detail.url} target="_blank" rel="noreferrer">{detail.url}</a> : "No URL"],
    ["Authentication", authentication],
    ["Tags", detail.tags.length ? (
      <span className="flex flex-wrap gap-1">
        {detail.tags.map((tag) => <acorn-badge key={tag}><span data-acorn-badge-label>{tag}</span></acorn-badge>)}
      </span>
    ) : "None"]
  ];
  if (detail.linearIssueUrl) rows.push(["Linear issue", <a className="underline underline-offset-2" href={detail.linearIssueUrl} target="_blank" rel="noreferrer">{detail.linearIssueIdentifier || "Open in Linear"}</a>]);
  if (detail.githubIssueUrl) rows.push(["GitHub issue", <a className="underline underline-offset-2" href={detail.githubIssueUrl} target="_blank" rel="noreferrer">{detail.githubIssueNumber ? `#${detail.githubIssueNumber}` : "Open in GitHub"}</a>]);
  if (detail.analysis) rows.push([`Analysis${detail.analysisConfidence ? ` (${detail.analysisConfidence} confidence)` : ""}`, <InlineCodeText>{detail.analysis}</InlineCodeText>]);
  if (detail.falsePositiveFeedback) rows.push(["False positive feedback", <span className="whitespace-pre-wrap">{detail.falsePositiveFeedback}</span>]);

  return (
    <div className="flex flex-col gap-6 px-8 py-6">
      <acorn-information-list class="bugspray-review-details">
        <dl aria-label="Finding details">
          {rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
      </acorn-information-list>
      <div className="flex flex-col gap-2">
        <h2 className="text-[13px] font-medium leading-4 text-[#171717]">Description</h2>
        <FindingDescription description={detail.description} />
      </div>
    </div>
  );
}

function ReproHistoryTab({ detail, attempts, now }: { detail: FindingDetail; attempts: Map<string, number>; now: number }) {
  const runs = detail.reproRuns.filter(isVisibleReproRun).sort((left, right) => byQueued(right, left));
  if (!runs.length) return <p className="px-8 py-6 text-sm text-[#6b6b6b]">No repro runs yet.</p>;
  return (
    <div className="px-8 py-6">
      <acorn-table variant="management" row-dividers="header-only">
        <table>
          <caption className="sr-only">Repro history</caption>
          <thead>
            <tr>
              <th scope="col" className="whitespace-nowrap">Attempt</th>
              <th scope="col" className="whitespace-nowrap">Started</th>
              <th scope="col" className="whitespace-nowrap">Outcome</th>
              <th scope="col">Summary</th>
              <th scope="col" className="whitespace-nowrap">Duration</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((run) => {
              const outcome = run.outcome
                ? reproPresentation(run.outcome)
                : { label: pendingReproLabel(run.runnerStatus), className: "font-medium text-[#1d4ed8]" };
              return (
                <tr key={run.id}>
                  <th scope="row" className="bugspray-next-mono whitespace-nowrap font-normal">{attempts.get(run.id)}</th>
                  <td className="whitespace-nowrap" title={formatDateTime(run.startedAt || run.queuedAt)}>
                    {!run.startedAt && "Queued "}{formatRelativeTime(run.startedAt || run.queuedAt, now)}
                  </td>
                  <td className={`whitespace-nowrap ${outcome.className}`}>{outcome.label}</td>
                  <td><InlineCodeText>{run.summary || run.error || pendingReproLabel(run.runnerStatus)}</InlineCodeText></td>
                  <td className="whitespace-nowrap">{runDuration(run, now)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </acorn-table>
    </div>
  );
}

function ActivityTab({ detail, canContribute, now, onComment }: {
  detail: FindingDetail; canContribute: boolean; now: number; onComment: (body: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const items = [...detail.activity].sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));

  async function submit(event: FormEvent) {
    event.preventDefault();
    const body = draft.trim();
    if (!body || busy) return;
    setError("");
    await runBusy(setBusy, setError, async () => {
      await onComment(body);
      setDraft("");
    });
  }

  return (
    <div className="flex flex-col gap-5 px-8 py-6">
      {canContribute && (
        <form className="flex flex-col gap-2" onSubmit={(event) => void submit(event)}>
          <acorn-textarea>
            <textarea
              aria-label="Add a comment"
              placeholder="Add a comment"
              rows={3}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void submit(event);
              }}
            />
          </acorn-textarea>
          {error && <ErrorAlert message={error} />}
          <div className="flex justify-end">
            <acorn-button variant="primary" size="sm" loading={busy}>
              <button type="submit" disabled={busy || !draft.trim()}>Comment</button>
            </acorn-button>
          </div>
        </form>
      )}
      {items.length === 0 ? (
        <p className="text-sm text-[#6b6b6b]">No activity yet.</p>
      ) : (
        <acorn-list>
          <ul aria-label="Activity" className="flex flex-col">
            {items.map((item) => (
              <li key={item.id} className="border-b border-[#f0f0f0] py-3 last:border-b-0">
                <acorn-list-item>
                  <acorn-avatar slot="leading" name={item.actorName} size={24}></acorn-avatar>
                  <div className="flex min-w-0 flex-col gap-1">
                    <p className="text-[13px] leading-[18px] text-[#171717]">
                      <span className="font-medium">{item.actorName}</span>
                      {item.kind !== "comment" && <span className="text-[#6b6b6b]"> {findingActivityDescription(item)}</span>}
                      <span className="text-[#6b6b6b]"> · <time dateTime={item.createdAt} title={formatDateTime(item.createdAt)}>{formatActivityTime(item.createdAt, now)}</time></span>
                    </p>
                    {item.kind === "comment" && item.body && <p className="whitespace-pre-wrap text-sm leading-[21px] text-[#404040]"><InlineCodeText>{item.body}</InlineCodeText></p>}
                  </div>
                </acorn-list-item>
              </li>
            ))}
          </ul>
        </acorn-list>
      )}
    </div>
  );
}

// Screen-local styling for Acorn elements whose defaults differ from the Paper artboard.
const reviewStyles = `
.bugspray-review acorn-split-layout { block-size: 100%; --acorn-split-layout-border-color: #e5e5e5; }
.bugspray-review-panel { container-type: inline-size; --app-header-inset: 16px 32px 12px; --app-border-color: transparent; }
.bugspray-review-evidence { display: grid; grid-template-columns: minmax(0, 1fr) 280px; gap: 24px; }
@container (max-width: 640px) { .bugspray-review-evidence { grid-template-columns: minmax(0, 1fr); } }
.bugspray-review-tabs > [data-acorn-tabs-list] { gap: 20px; margin: 4px 32px 0; padding-block-end: 0; border-block-end: 1px solid #e5e5e5; }
.bugspray-review-tabs > [data-acorn-tabs-list] > [data-acorn-tabs-tab] { min-block-size: 40px; padding: 0; gap: 6px; border-radius: 0; border-block-end: 2px solid transparent; color: #6b6b6b; font-size: 14px; line-height: 18px; font-weight: 400; background: transparent; }
.bugspray-review-tabs > [data-acorn-tabs-list] > [aria-selected='true'] { color: #171717; font-weight: 500; border-block-end-color: #171717; background: transparent; }
.bugspray-review-tabs > [data-acorn-tabs-indicator] { display: none; }
.bugspray-review acorn-inline-alert { --acorn-inline-alert-critical-border: transparent; --acorn-inline-alert-warning-border: transparent; --acorn-inline-alert-radius: 8px; font-size: 13px; line-height: 18px; }
.bugspray-review acorn-inline-alert strong { font-weight: 500; }
.bugspray-review-jump { --acorn-button-link-foreground: #2563eb; }
.bugspray-review-jump > button { padding-inline: 0; min-block-size: 0; font-size: 13px; line-height: 16px; }
.bugspray-review-pressed { --acorn-button-secondary-background: var(--acorn-app-pressed-background, #ebebeb); --acorn-button-border-color: #171717; }
.bugspray-review-sort { --acorn-select-border-color: transparent; --acorn-select-background: transparent; }
.bugspray-review-filter { --acorn-select-border-color: #d4d4d4; }
.bugspray-review-filter [data-acorn-select-trigger] { border-style: dashed; }
.bugspray-review-behavior dt { font-size: 13px; line-height: 16px; font-weight: 500; color: #171717; }
.bugspray-review-behavior dd { font-size: 14px; line-height: 21px; color: #6b6b6b; margin: 0; }
.bugspray-review-behavior dl { display: flex; flex-direction: column; gap: 20px; }
.bugspray-review-behavior dl > div { display: flex; flex-direction: column; gap: 4px; padding: 0; margin: 0; border: 0; }
.bugspray-review-behavior dt, .bugspray-review-behavior dd { padding: 0; }
.bugspray-review-video { background: #000; }
.bugspray-review-video [data-video-player] > video { max-block-size: 60vh; object-fit: contain; }
`;
