import type {
  Artifact,
  Finding,
  FindingDetail,
  FindingStatus,
  IngestionEvent,
  IngestionOutcome,
  IngestionStats,
  Settings,
  SubmissionSkill
} from "@shared/types";
import {
  Bug,
  Clipboard,
  Download,
  ExternalLink,
  FileCode2,
  Maximize2,
  Minimize2,
  Search,
  Settings as SettingsIcon,
  Trash2
} from "lucide-react";
import { Link, NavLink, Route, Routes, useNavigate, useParams } from "react-router-dom";
import type { FormEvent, KeyboardEvent, ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, EmptyState, Input, Select, Skeleton, Table, Td, Th, cn } from "./components/ui";

const statuses: FindingStatus[] = ["needs_review", "open", "addressed", "dismissed", "duplicate"];

function App() {
  return (
    <div className="min-h-screen">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex h-14 max-w-[1800px] items-center justify-between px-4">
          <Link to="/" className="flex items-center gap-2 text-base font-semibold text-slate-950">
            <Bug className="h-5 w-5 text-red-600" />
            bugspray
          </Link>
          <nav className="flex items-center gap-1 text-sm">
            <NavLink className={navClass} to="/">Findings</NavLink>
            {/* <NavLink className={navClass} to="/sessions">Sessions</NavLink> */}
            <NavLink className={navClass} to="/settings">Settings</NavLink>
          </nav>
        </div>
      </header>
      <main className="mx-auto max-w-[1800px] px-4 py-6">
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/findings/:id" element={<FindingPage />} />
          <Route path="/sessions" element={<SessionsPage />} />
          <Route path="/settings" element={<SettingsPage />} />
        </Routes>
      </main>
    </div>
  );
}

function navClass({ isActive }: { isActive: boolean }) {
  return cn(
    "rounded-md px-3 py-2 text-slate-600 hover:bg-slate-100 hover:text-slate-950",
    isActive && "bg-slate-100 text-slate-950"
  );
}

function Dashboard() {
  const [findings, setFindings] = useState<Finding[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [sortMode, setSortMode] = useState("newest");
  const [status, setStatus] = useState("");
  const [q, setQ] = useState("");
  const lastSearch = useRef(q);
  const [includedTags, setIncludedTags] = useState<string[]>([]);
  const [excludedTags, setExcludedTags] = useState<string[]>([]);
  const [falsePositiveFinding, setFalsePositiveFinding] = useState<Finding | null>(null);
  const navigate = useNavigate();

  async function load() {
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams();
      const sort = sortMode === "severity_desc" || sortMode === "severity_asc" ? "severity" : "createdAt";
      const direction = sortMode === "oldest" || sortMode === "severity_asc" ? "asc" : "desc";
      params.set("sort", sort);
      params.set("direction", direction);
      if (status) params.set("status", status);
      if (q.trim()) params.set("q", q.trim());
      const data = await api<{ findings: Finding[] }>(`/api/findings?${params.toString()}`);
      setFindings(data.findings);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, [sortMode, status]);

  useEffect(() => {
    if (q === lastSearch.current) return;
    lastSearch.current = q;
    const timer = window.setTimeout(() => void load(), 1000);
    return () => window.clearTimeout(timer);
  }, [q]);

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

  function openFindingFromKeyboard(event: KeyboardEvent<HTMLTableRowElement>, id: string) {
    if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
    event.preventDefault();
    navigate(`/findings/${id}`);
  }

  const tags = [...new Set([...findings.flatMap((finding) => finding.tags), ...includedTags, ...excludedTags])].sort();
  const visibleFindings = findings.filter((finding) => (includedTags.length === 0 || includedTags.some((tag) => finding.tags.includes(tag))) && !excludedTags.some((tag) => finding.tags.includes(tag)));

  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="flex flex-wrap items-center gap-2">
          <Select value={sortMode} onChange={(event) => setSortMode(event.target.value)} aria-label="Sort findings">
            <option value="newest">Newest</option>
            <option value="oldest">Oldest</option>
            <option value="severity_desc">Severity high to low</option>
            <option value="severity_asc">Severity low to high</option>
          </Select>
          <Select value={status} onChange={(event) => setStatus(event.target.value)} aria-label="Filter by status">
            <option value="">All statuses</option>
            {statuses.map((item) => (
              <option key={item} value={item}>{statusLabel(item)}</option>
            ))}
          </Select>
          <TagFilter label="Include tags" tags={tags} selected={includedTags} onChange={setIncludedTags} />
          <TagFilter label="Exclude tags" tags={tags} selected={excludedTags} onChange={setExcludedTags} />
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
              <Input
                className="w-72 pl-9"
                value={q}
                onChange={(event) => setQ(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void load();
                }}
                placeholder="Search findings or tags"
              />
            </div>
            <Button variant="secondary" onClick={() => void load()}>
              <Search className="h-4 w-4" />
              Search
            </Button>
          </div>
        </CardContent>
      </Card>

      {error && <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</div>}
      {loading ? (
        <Skeleton className="h-72" />
      ) : (
        <Card>
          <div className="overflow-x-auto">
            <Table>
              <thead>
                <tr className="bg-slate-50">
                  <Th>Status</Th>
                  <Th>Severity</Th>
                  <Th>Title</Th>
                  <Th>Page/URL</Th>
                  <Th>Found at</Th>
                  <Th>Agent</Th>
                  <Th>Actions</Th>
                </tr>
              </thead>
              <tbody>
                {visibleFindings.map((finding) => (
                  <tr
                    key={finding.id}
                    className="cursor-pointer hover:bg-slate-50 focus:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-inset focus:ring-slate-300"
                    role="link"
                    tabIndex={0}
                    aria-label={`Open finding ${finding.title}`}
                    onClick={() => navigate(`/findings/${finding.id}`)}
                    onKeyDown={(event) => openFindingFromKeyboard(event, finding.id)}
                  >
                    <Td className="whitespace-nowrap"><StatusBadge status={finding.status} /></Td>
                    <Td className="whitespace-nowrap"><SeverityBadge severity={finding.severity} /></Td>
                    <Td>
                      <Link
                        className="font-medium text-slate-950 hover:underline"
                        to={`/findings/${finding.id}`}
                        onClick={(event) => event.stopPropagation()}
                      >
                        {finding.title}
                      </Link>
                      <FindingTags tags={finding.tags} limit={7} className="mt-2" />
                    </Td>
                    <Td className="max-w-xs truncate">{finding.url || "No URL"}</Td>
                    <Td className="whitespace-nowrap">{formatDate(finding.createdAt)}</Td>
                    <Td>{finding.agentName || "Unknown"}</Td>
                    <Td>
                      <div className="flex gap-2" onClick={(event) => event.stopPropagation()}>
                        <Select
                          value={finding.status}
                          onChange={(event) => void updateStatus(finding, event.target.value as FindingStatus)}
                          aria-label={`Update ${finding.title} status`}
                        >
                          {statuses.map((item) => (
                            <option key={item} value={item}>{statusLabel(item)}</option>
                          ))}
                        </Select>
                      </div>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
          {visibleFindings.length === 0 && <CardContent><EmptyState>No findings match the current filters.</EmptyState></CardContent>}
        </Card>
      )}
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
  const [detail, setDetail] = useState<FindingDetail | null>(null);
  const [findings, setFindings] = useState<Finding[]>([]);
  const [error, setError] = useState("");
  const [findingsError, setFindingsError] = useState("");
  const [theaterMode, setTheaterMode] = useState(false);
  const [falsePositiveMode, setFalsePositiveMode] = useState<"mark" | "edit" | null>(null);

  async function load() {
    if (!id) return;
    try {
      setDetail(await api<FindingDetail>(`/api/findings/${id}`));
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function loadFindings() {
    try {
      const data = await api<{ findings: Finding[] }>("/api/findings?sort=createdAt&direction=desc");
      setFindings(data.findings);
      setFindingsError("");
    } catch (err) {
      setFindingsError(err instanceof Error ? err.message : String(err));
    }
  }

  useEffect(() => {
    void load();
  }, [id]);

  useEffect(() => {
    void loadFindings();
  }, []);

  if (error) return <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</div>;
  if (!detail) return <Skeleton className="h-96" />;

  const originalVideo = detail.artifacts.find((artifact) => artifact.kind === "video");
  const condensedVideo = detail.artifacts.find((artifact) => artifact.kind === "condensed_video");
  const video = condensedVideo || originalVideo;

  async function patch(update: Partial<Finding>) {
    if (!detail) return;
    await api<Finding>(`/api/findings/${detail.id}`, {
      method: "PATCH",
      body: JSON.stringify(update)
    });
    await load();
    await loadFindings();
  }

  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4 xl:grid-cols-[300px_minmax(0,1fr)]">
      <FindingsSideNav findings={findings} currentId={detail.id} error={findingsError} />
      <div className="min-w-0 space-y-4">
        <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-2xl font-semibold tracking-normal text-slate-950">{detail.title}</h1>
              <SeverityBadge severity={detail.severity} />
              <StatusBadge status={detail.status} />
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
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Select
              className="border-slate-300"
              value={detail.status}
              onChange={(event) => {
                const nextStatus = event.target.value as FindingStatus;
                if (nextStatus === "dismissed") setFalsePositiveMode("mark");
                else void patch({ status: nextStatus });
              }}
              aria-label="Update finding status"
            >
              {statuses.map((status) => (
                <option key={status} value={status}>{statusLabel(status)}</option>
              ))}
            </Select>
          </div>
        </div>
        {detail.falsePositiveFeedback && (
          <Card>
            <CardHeader className="flex items-center justify-between gap-3">
              <CardTitle>False positive feedback</CardTitle>
              <Button variant="secondary" onClick={() => setFalsePositiveMode("edit")}>Edit</Button>
            </CardHeader>
            <CardContent><p className="whitespace-pre-wrap text-sm leading-6 text-slate-700">{detail.falsePositiveFeedback}</p></CardContent>
          </Card>
        )}

        <div
          className={cn(
            "grid items-start gap-4",
            theaterMode
              ? "lg:grid-cols-1"
              : "lg:grid-cols-[minmax(0,1fr)_360px] 2xl:grid-cols-[minmax(0,1fr)_400px]"
          )}
        >
          <Card>
            <CardContent>
              {video ? (
                <div className="space-y-3">
                  <FindingVideo artifact={video} />
                  <div className="flex flex-wrap items-center gap-2">
                    {condensedVideo && <ArtifactButton artifact={condensedVideo} label="Download condensed video" />}
                    {originalVideo && (
                      <ArtifactButton artifact={originalVideo} label={condensedVideo ? "Download original video" : "Download video"} />
                    )}
                    <Button
                      className="ml-auto w-9 px-0"
                      variant="secondary"
                      onClick={() => setTheaterMode((enabled) => !enabled)}
                      aria-pressed={theaterMode}
                      aria-label={theaterMode ? "Exit theater mode" : "Enter theater mode"}
                      title={theaterMode ? "Exit theater mode" : "Enter theater mode"}
                    >
                      {theaterMode ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
                    </Button>
                  </div>
                </div>
              ) : (
                <EmptyState>No video was uploaded for this finding.</EmptyState>
              )}
            </CardContent>
          </Card>

          <div className={cn("space-y-4", theaterMode && "lg:grid lg:grid-cols-2 lg:gap-4 lg:space-y-0")}>
            <Card>
              <CardHeader><CardTitle>Description</CardTitle></CardHeader>
              <CardContent>
                <p className="whitespace-pre-wrap text-sm leading-6 text-slate-700">{detail.description}</p>
              </CardContent>
            </Card>
            <Card>
              <CardHeader><CardTitle>Repro Steps</CardTitle></CardHeader>
              <CardContent>
                <ol className="list-decimal space-y-2 pl-5 text-sm text-slate-700">
                  {detail.reproSteps.map((step, index) => <li key={`${step}-${index}`}>{step}</li>)}
                </ol>
                <div className="mt-4 flex flex-wrap gap-2">
                  <Button
                    variant="secondary"
                    onClick={() => void navigator.clipboard.writeText(detail.reproSteps.map((step, index) => `${index + 1}. ${step}`).join("\n"))}
                  >
                    <Clipboard className="h-4 w-4" />
                    Copy repro steps
                  </Button>
                  {detail.url && (
                    <Button variant="secondary" onClick={() => window.open(detail.url!, "_blank", "noopener")}>
                      <ExternalLink className="h-4 w-4" />
                      Open URL
                    </Button>
                  )}
                </div>
              </CardContent>
            </Card>
          </div>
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
      className="w-[min(32rem,calc(100%-2rem))] rounded-lg border border-slate-200 p-0 shadow-xl backdrop:bg-slate-950/50"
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
              Explain why “{finding?.title}” is not a bug so future reviews can avoid the same false positive.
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

function FindingVideo({ artifact }: { artifact: Artifact }) {
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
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

    if (video.readyState >= 1) discoverDuration();
    video.addEventListener("loadedmetadata", discoverDuration);
    return () => {
      video.removeEventListener("loadedmetadata", discoverDuration);
      removeDurationListener?.();
    };
  }, [artifact.url]);

  return <video ref={videoRef} className="aspect-video w-full rounded-md bg-black" src={artifact.url} controls preload="metadata" />;
}

function FindingsSideNav({
  findings,
  currentId,
  error
}: {
  findings: Finding[];
  currentId: string;
  error: string;
}) {
  const [sideSortMode, setSideSortMode] = useState("newest");
  const sortedFindings = [...findings].sort((a, b) => sortSideFinding(a, b, sideSortMode));

  return (
    <aside className="xl:sticky xl:top-6 xl:self-start">
      <Card>
        <CardHeader>
          <Select
            className="w-full"
            value={sideSortMode}
            onChange={(event) => setSideSortMode(event.target.value)}
            aria-label="Sort side panel findings"
          >
            <option value="newest">Newest</option>
            <option value="oldest">Oldest</option>
            <option value="severity_desc">Severity high to low</option>
            <option value="severity_asc">Severity low to high</option>
            <option value="status">Status</option>
          </Select>
        </CardHeader>
        <CardContent className="max-h-[calc(100vh-9rem)] space-y-2 overflow-auto p-2">
          {error && <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</div>}
          {findings.length === 0 && !error ? (
            <EmptyState>No findings yet.</EmptyState>
          ) : (
            sortedFindings.map((finding) => (
              <Link
                key={finding.id}
                to={`/findings/${finding.id}`}
                className={cn(
                  "block rounded-md border p-3 text-sm transition hover:border-slate-300 hover:bg-slate-50",
                  finding.id === currentId ? "border-slate-900 bg-slate-50" : "border-transparent"
                )}
              >
                <div className="line-clamp-2 font-medium text-slate-950">{finding.title}</div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  <StatusBadge status={finding.status} />
                  <SeverityBadge severity={finding.severity} />
                </div>
                <FindingTags tags={finding.tags} limit={2} className="mt-2" />
                <div className="mt-2 truncate text-xs text-slate-500">{finding.url || "No URL"}</div>
              </Link>
            ))
          )}
        </CardContent>
      </Card>
    </aside>
  );
}

function sortSideFinding(a: Finding, b: Finding, sortMode: string) {
  if (sortMode === "oldest") return Date.parse(a.createdAt) - Date.parse(b.createdAt);
  if (sortMode === "severity_desc") return b.severity - a.severity;
  if (sortMode === "severity_asc") return a.severity - b.severity;
  if (sortMode === "status") return statuses.indexOf(a.status) - statuses.indexOf(b.status);
  return Date.parse(b.createdAt) - Date.parse(a.createdAt);
}

function SettingsPage() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [submissionSkill, setSubmissionSkill] = useState<SubmissionSkill | null>(null);
  const [linearApiKey, setLinearApiKey] = useState("");
  const [ingestionStats, setIngestionStats] = useState<IngestionStats | null>(null);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [skillError, setSkillError] = useState("");
  const [skillSuccess, setSkillSuccess] = useState("");
  const [skillSaving, setSkillSaving] = useState(false);

  useEffect(() => {
    void Promise.all([api<Settings>("/api/settings"), api<IngestionStats>("/api/ingestion-stats")])
      .then(([settingsResponse, ingestionResponse]) => {
        setSettings(settingsResponse);
        setIngestionStats(ingestionResponse);
      })
      .catch((err) => setError(err.message));
    void api<SubmissionSkill>("/api/settings/submission-skill")
      .then(setSubmissionSkill)
      .catch((err) => setSkillError(err instanceof Error ? err.message : String(err)));
  }, []);

  async function updateSettings(body: object) {
    setSuccess("");
    try {
      setSettings(await api<Settings>("/api/settings", {
        method: "PATCH",
        body: JSON.stringify(body)
      }));
      setLinearApiKey("");
      setError("");
      setSuccess("Settings saved.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function save() {
    if (!settings) return;
    await updateSettings({ ...settings, ...(linearApiKey.trim() ? { linearApiKey: linearApiKey.trim() } : {}) });
  }

  async function saveSubmissionSkill() {
    if (!submissionSkill) return;
    setSkillSaving(true);
    setSkillSuccess("");
    try {
      setSubmissionSkill(await api<SubmissionSkill>("/api/settings/submission-skill", {
        method: "PATCH",
        body: JSON.stringify({ markdown: submissionSkill.markdown })
      }));
      setSkillError("");
      setSkillSuccess("Submission skill saved.");
    } catch (err) {
      setSkillError(err instanceof Error ? err.message : String(err));
    } finally {
      setSkillSaving(false);
    }
  }

  if (!settings) return <Skeleton className="h-72" />;
  return (
    <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><SettingsIcon className="h-4 w-4" /> Settings</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4 [&_input]:ml-4">
          {error && <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</div>}
          <label className="block space-y-1 text-sm">
            <span className="font-medium text-slate-700">App base URL</span>
            <Input value={settings.appBaseUrl} onChange={(event) => setSettings({ ...settings, appBaseUrl: event.target.value })} />
          </label>
          <label className="flex items-center gap-2 text-sm font-medium text-slate-700">
            <input
              type="checkbox"
              checked={settings.trustedReproExecution}
              onChange={(event) => setSettings({ ...settings, trustedReproExecution: event.target.checked })}
            />
            Trusted repro execution
          </label>
          <label className="flex items-center gap-2 text-sm font-medium text-slate-700">
            <input
              type="checkbox"
              checked={settings.condenseVideos}
              onChange={(event) => setSettings({ ...settings, condenseVideos: event.target.checked })}
            />
            Condense uploaded videos
          </label>
          <label className="block space-y-1 text-sm">
            <span className="font-medium text-slate-700">Repro timeout seconds</span>
            <Input
              type="number"
              min="1"
              max="600"
              value={settings.reproTimeoutSeconds}
              onChange={(event) => setSettings({ ...settings, reproTimeoutSeconds: Number(event.target.value) })}
            />
          </label>
          <label className="block space-y-1 text-sm">
            <span className="flex items-center justify-between font-medium text-slate-700">
              Linear API key
              <Badge className={settings.linearApiKeyConfigured ? "border-emerald-200 bg-emerald-50 text-emerald-700" : "border-slate-200 bg-slate-50 text-slate-600"}>
                {settings.linearApiKeyConfigured ? "Configured" : "Not configured"}
              </Badge>
            </span>
            <Input
              type="password"
              autoComplete="new-password"
              value={linearApiKey}
              placeholder={settings.linearApiKeyConfigured ? "Saved" : "lin_api_..."}
              onChange={(event) => setLinearApiKey(event.target.value)}
            />
          </label>
          <label className="block space-y-1 text-sm">
            <span className="font-medium text-slate-700">Linear team ID</span>
            <Input
              value={settings.linearTeamId}
              onChange={(event) => setSettings({ ...settings, linearTeamId: event.target.value })}
            />
          </label>
          <div className="flex gap-2">
            <Button onClick={() => void save()}>Save settings</Button>
            {settings.linearApiKeyConfigured && (
              <Button variant="danger" onClick={() => void updateSettings({ linearApiKey: null })}>
                <Trash2 className="h-4 w-4" /> Remove key
              </Button>
            )}
            {success && <span role="status" className="self-center text-sm text-emerald-700">{success}</span>}
          </div>
        </CardContent>
      </Card>

      <Card className="min-w-0">
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><FileCode2 className="h-4 w-4" /> Agent submission skill</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {skillError && <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">{skillError}</div>}
          {submissionSkill ? (
            <>
              <p className="text-sm text-slate-500">
                Agents read <code className="rounded bg-slate-100 px-1 py-0.5 text-xs text-slate-700">{submissionSkill.path}</code> before submitting findings.
              </p>
              <label className="block space-y-1 text-sm">
                <span className="font-medium text-slate-700">SKILL.md</span>
                <textarea
                  className="min-h-[32rem] w-full resize-y rounded-md border border-slate-200 bg-white p-3 font-mono text-xs leading-5 outline-none focus:border-slate-400 focus:ring-2 focus:ring-slate-200"
                  value={submissionSkill.markdown}
                  onChange={(event) => setSubmissionSkill({ ...submissionSkill, markdown: event.target.value })}
                  spellCheck={false}
                />
              </label>
              <div className="flex items-center gap-2">
                <Button disabled={skillSaving} onClick={() => void saveSubmissionSkill()}>
                  {skillSaving ? "Saving skill" : "Save skill"}
                </Button>
                {skillSuccess && <span role="status" className="text-sm text-emerald-700">{skillSuccess}</span>}
              </div>
            </>
          ) : !skillError && <Skeleton className="h-96" />}
        </CardContent>
      </Card>

      {ingestionStats && <div className="xl:col-span-2"><IngestionStatsCard stats={ingestionStats} /></div>}
    </div>
  );
}

function SessionsPage() {
  return <EmptyState>QA sessions are optional in the MVP and are not stored yet.</EmptyState>;
}

function IngestionStatsCard({ stats }: { stats: IngestionStats }) {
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
                {stats.recentEvents.map((event) => (
                  <tr key={event.id}>
                    <Td className="whitespace-nowrap">{formatDate(event.createdAt)}</Td>
                    <Td><IngestionOutcomeBadge outcome={event.outcome} /></Td>
                    <Td>{event.agentName || "Unknown"}</Td>
                    <Td className="max-w-xs truncate">{event.metadataTitle || event.findingId || "No title"}</Td>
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
      </CardContent>
    </Card>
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

function SeverityBadge({ severity }: { severity: number }) {
  const level = severity >= 9 ? "Critical" : severity >= 7 ? "High" : severity >= 4 ? "Medium" : "Low";
  const classes = {
    Low: "border-emerald-200 bg-emerald-50 text-emerald-800",
    Medium: "border-amber-200 bg-amber-50 text-amber-800",
    High: "border-orange-200 bg-orange-50 text-orange-800",
    Critical: "border-red-200 bg-red-50 text-red-800"
  }[level];
  return <Badge className={classes}>{severity.toFixed(1)} {level}</Badge>;
}

function StatusBadge({ status }: { status: FindingStatus }) {
  return <Badge className="border-slate-200 bg-slate-50 text-slate-700">{statusLabel(status)}</Badge>;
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
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const visibleTags = tags.filter((tag) => tag.toLowerCase().includes(search.trim().toLowerCase()));

  useEffect(() => {
    function closeOnOutsideClick(event: PointerEvent) {
      const details = detailsRef.current;
      if (details && !details.contains(event.target as Node)) details.open = false;
    }
    document.addEventListener("pointerdown", closeOnOutsideClick);
    return () => document.removeEventListener("pointerdown", closeOnOutsideClick);
  }, []);

  return (
    <details ref={detailsRef} className="relative" onToggle={(event) => event.currentTarget.open && event.currentTarget.querySelector<HTMLInputElement>('input[type="search"]')?.focus()}>
      <summary className="flex h-9 min-w-40 cursor-pointer list-none items-center gap-2 rounded-md border border-slate-200 bg-white px-3 text-sm outline-none focus:border-slate-400 focus:ring-2 focus:ring-slate-200">
        {label}
        {selected.length > 0 && (
          <>
            <Badge className="border-slate-200 bg-slate-50 text-slate-700">{selected.length}</Badge>
            <button
              type="button"
              className="inline-flex h-5 w-5 items-center justify-center rounded text-base leading-none text-slate-500 hover:bg-slate-100 hover:text-slate-900"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onChange([]);
              }}
              aria-label={`Clear ${label.toLowerCase()}`}
            >
              ×
            </button>
          </>
        )}
        <span className="ml-auto text-slate-400" aria-hidden="true">▾</span>
      </summary>
      <div className="absolute left-0 z-30 mt-1 w-64 rounded-md border border-slate-200 bg-white p-2 shadow-lg">
        <Input
          className="w-full"
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search tags"
          aria-label={`Search ${label.toLowerCase()}`}
        />
        <div className="mt-2 max-h-64 space-y-1 overflow-auto">
          {visibleTags.map((tag) => (
            <label key={tag} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-slate-50">
              <input
                type="checkbox"
                checked={selected.includes(tag)}
                onChange={() => onChange(selected.includes(tag) ? selected.filter((item) => item !== tag) : [...selected, tag])}
                aria-label={`${label} ${tag}`}
              />
              <span>{tag}</span>
            </label>
          ))}
          {visibleTags.length === 0 && <p className="px-2 py-1.5 text-sm text-slate-500">No tags match.</p>}
        </div>
      </div>
    </details>
  );
}

function FindingTags({ tags, limit, className }: { tags: string[]; limit?: number; className?: string }) {
  if (tags.length === 0) return null;
  const visibleTags = limit ? tags.slice(0, limit) : tags;
  return (
    <div className={cn("flex flex-wrap gap-1.5", className)} data-testid="finding-tags">
      {visibleTags.map((tag) => (
        <Badge key={tag} className="border-sky-200 bg-sky-50 text-sky-800">#{tag}</Badge>
      ))}
      {limit && tags.length > limit && (
        <Badge className="border-slate-200 bg-slate-50 text-slate-600">+{tags.length - limit}</Badge>
      )}
    </div>
  );
}

function ArtifactButton({ artifact, label, icon }: { artifact: Artifact; label: string; icon?: ReactNode }) {
  return (
    <a href={`${artifact.url}?download=1`} className="inline-flex h-9 items-center justify-center gap-2 rounded-md border border-slate-200 bg-white px-3 text-sm font-medium text-slate-900 hover:bg-slate-50">
      {icon || <Download className="h-4 w-4" />}
      {label}
    </a>
  );
}

function statusLabel(status: FindingStatus) {
  return status === "dismissed" ? "false positive" : status.replaceAll("_", " ");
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

export default App;
