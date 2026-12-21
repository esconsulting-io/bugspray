import { githubPullRequestIdentity, GITHUB_REVIEW_BODY_MAX_LENGTH, type GitHubMergeContext, type GitHubMergeMethod, type GitHubMergeResult, type EditableGitHubPrState, type GitHubReviewEvent, type LinkedPullRequestReviewContext } from "@shared/github-pull-request";
import { AFModal, AFRadio } from "@useagentflow/ui/react/primitives";
import type { LinkedPullRequestReadiness, ReproRun } from "@shared/types";
import { ExternalLink, RefreshCw } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { api, errorMessage } from "../api";
import { Button, Checkbox, MenuSelect, TextArea } from "./ui";
import { PrChecks, PrDiff, PrMergeIcon, PrState, PrStatusHint, prStatusClass, reviewStatus, type PrStatusTone } from "./finding-pr-status";

/** Each PR uses its newest linked verification; keyed controls discard state when the target changes. */
export function FindingPullRequests({ runs, canMerge, onMerged }: { runs: ReproRun[]; canMerge: boolean; onMerged?: () => void }) {
  const latest = new Map<string, ReproRun>();
  for (const run of [...runs].sort((a, b) => Date.parse(a.queuedAt) - Date.parse(b.queuedAt))) {
    if (run.verificationPullRequestUrl) latest.set(githubPullRequestIdentity(run.verificationPullRequestUrl)?.url ?? run.verificationPullRequestUrl, run);
  }
  return <div className="flex flex-wrap items-center gap-3">
    {[...latest.values()].map(run => <LinkedPullRequest key={`${run.id}:${run.verificationPullRequestUrl}:${run.verificationCommitSha}`} run={run} canMerge={canMerge} onMerged={onMerged} />)}
  </div>;
}

const mergeMethodLabels: Record<GitHubMergeMethod, string> = { squash: "Squash and merge", merge: "Create a merge commit", rebase: "Rebase and merge" };

function LinkedPullRequest({ run, canMerge, onMerged }: { run: ReproRun; canMerge: boolean; onMerged?: () => void }) {
  const url = run.verificationPullRequestUrl!;
  const [readiness, setReadiness] = useState<LinkedPullRequestReadiness | null>(null);
  const [loading, setLoading] = useState(true);
  const [mergeContext, setMergeContext] = useState<GitHubMergeContext | null>(null);
  const [method, setMethod] = useState<GitHubMergeMethod>("squash");
  const [bypassRules, setBypassRules] = useState(false);
  const [mergeNotice, setMergeNotice] = useState("");
  const mergeRequestId = useRef<string | undefined>(undefined);
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const [statusError, setStatusError] = useState("");
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [error, setError] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const mounted = useRef(false);
  const interacting = useRef(false);
  const fastUntil = useRef(0);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const identity = githubPullRequestIdentity(url);
  const label = identity ? `${identity.repository} PR ${identity.number}` : url;

  const paused = confirming || reviewOpen || busy;
  useEffect(() => {
    mounted.current = true;
    if (paused) {
      setLoading(false);
      return () => { mounted.current = false; };
    }
    let timer: number | undefined, controller: AbortController | undefined;
    let disposed = false, terminal = false, failures = 0;
    // One request at a time; pausing cancels the request as well as the next timer.
    async function refresh() {
      if (disposed || terminal || document.hidden || controller || interacting.current || pending.current) return;
      window.clearTimeout(timer);
      const request = new AbortController();
      controller = request;
      setLoading(true);
      try {
        const [result, personal] = await Promise.all([
          api<LinkedPullRequestReadiness>(`/api/repro-runs/${encodeURIComponent(run.id)}/pull-request-readiness`, { signal: request.signal }),
          canMerge ? api<{ mergeContext: GitHubMergeContext | null; mergeResult?: GitHubMergeResult }>(`/api/repro-runs/${encodeURIComponent(run.id)}/pull-request-merge-context${mergeRequestId.current ? `?requestId=${encodeURIComponent(mergeRequestId.current)}` : ""}`, { signal: request.signal }) : { mergeContext: null, mergeResult: undefined }
        ]);
        if (request.signal.aborted || interacting.current || pending.current) return;
        if (personal.mergeContext && personal.mergeContext.headSha !== result.headSha) throw new Error("The PR changed while checking status. Retrying automatically.");
        setMergeContext(personal.mergeContext);
        setMethod(selected => personal.mergeContext?.methods.includes(selected) ? selected : personal.mergeContext?.methods[0] ?? "squash");
        result.canMerge = Boolean(personal.mergeContext?.canMerge);
        if (personal.mergeResult && personal.mergeResult.status !== "pending") {
          mergeRequestId.current = undefined;
          if (personal.mergeResult.status === "failed") { setError(personal.mergeResult.message || "GitHub refused the merge."); setMergeNotice(""); }
          else setMergeNotice(personal.mergeResult.status === "enqueued" ? "Added to GitHub’s merge queue." : "Merged on GitHub.");
        }
        failures = 0;
        terminal = result.state === "merged" || result.state === "closed";
        setReadiness(result); setCheckedAt(Date.now()); setStatusError("");
      } catch (err) {
        if (request.signal.aborted || interacting.current || pending.current) return;
        failures++;
        setStatusError(errorMessage(err));
      } finally {
        if (!disposed) {
          controller = undefined;
          setLoading(false);
          if (!terminal && !document.hidden) timer = window.setTimeout(() => void refresh(), request.signal.aborted ? 0 : failures
            ? Math.min(300_000, 30_000 * 2 ** failures) : Date.now() < fastUntil.current ? 5000 : 30_000);
        }
      }
    }
    function visibilityChanged() {
      if (document.hidden) {
        window.clearTimeout(timer); controller?.abort();
      } else resume();
    }
    // A closed PR can be reopened elsewhere; returning to the tab always rechecks it.
    function resume() { terminal = false; void refresh(); }
    void refresh();
    document.addEventListener("visibilitychange", visibilityChanged);
    window.addEventListener("focus", resume);
    return () => {
      mounted.current = false; disposed = true; window.clearTimeout(timer); controller?.abort();
      document.removeEventListener("visibilitychange", visibilityChanged);
      window.removeEventListener("focus", resume);
    };
  }, [run.id, paused, refreshVersion, canMerge]);

  function refreshAfterAction() {
    fastUntil.current = Date.now() + 60_000;
    setRefreshVersion(version => version + 1);
  }

  async function connectGitHub() {
    const connection = await api<{ url: string }>("/api/github-review/connect", { method: "POST", body: JSON.stringify({ returnTo: window.location.pathname }) });
    if (mounted.current) window.location.assign(connection.url);
  }

  async function changePrState(state: EditableGitHubPrState) {
    if (pending.current || statusError || !readiness || !identity || readiness.pullRequestState === "merged") return;
    pending.current = true; setBusy(true); setError("");
    try {
      if (!mergeContext) {
        await connectGitHub();
        return;
      }
      await api(`/api/repro-runs/${encodeURIComponent(run.id)}/pull-request-state`, { method: "POST", body: JSON.stringify({
        expectedHeadSha: readiness.headSha, expectedPullRequestUrl: identity.url, expectedState: readiness.pullRequestState, state, reviewer: mergeContext.login
      }) });
    } catch (failure) {
      if (mounted.current) setError(errorMessage(failure));
    } finally {
      pending.current = false;
      if (mounted.current) { setBusy(false); refreshAfterAction(); }
    }
  }

  function closeConfirmation() { interacting.current = false; setConfirming(false); }

  async function performMerge() {
    if (pending.current || statusError || !readiness || !identity) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      if (!mergeContext) {
        await connectGitHub();
        return;
      }
      const result = await api<{ mergeResult: GitHubMergeResult }>(`/api/repro-runs/${encodeURIComponent(run.id)}/merge-pull-request`, {
        method: "POST", body: JSON.stringify({ expectedHeadSha: readiness.headSha, expectedPullRequestUrl: identity.url, reviewer: mergeContext.login, method, bypassRules })
      });
      if (mounted.current) {
        if (result.mergeResult.status === "failed") throw new Error(result.mergeResult.message || "GitHub refused the merge.");
        mergeRequestId.current = result.mergeResult.status === "pending" ? result.mergeResult.requestId : undefined;
        setMergeNotice(result.mergeResult.status === "enqueued" ? "Added to GitHub’s merge queue." : result.mergeResult.status === "pending" ? "GitHub is processing the merge…" : "Merged on GitHub.");
        if (result.mergeResult.status === "merged") {
          setReadiness({ ...readiness, state: "merged", pullRequestState: "merged", canMerge: false, canUpdate: false }); onMerged?.();
        }
        closeConfirmation(); refreshAfterAction();
      }
    } catch (err) {
      if (mounted.current) {
        setError(errorMessage(err));
      }
    } finally {
      pending.current = false;
      if (mounted.current) { setLoading(false); setBusy(false); }
    }
  }

  const messages = {
    ready: ["Ready to merge", "Required checks and branch rules have passed."],
    behind: ["Branch out of date", "Merge the latest target branch into this PR before merging."],
    conflicts: ["Merge conflicts", "Resolve conflicts on GitHub or in a local checkout before merging."],
    blocked: ["Merge blocked", "GitHub is blocking this merge. Review checks, conversations and branch rules on GitHub."],
    checks_not_passing: ["Checks not passing", "Checks are pending or failing. Inspect their results on GitHub before merging."],
    checking: ["Checking mergeability", "GitHub is calculating merge readiness. Status updates automatically."],
    draft: ["Draft", "Mark this PR ready for review on GitHub before merging."],
    closed: ["Closed", "This PR was closed without merging."],
    merged: ["Merged", "This PR has been merged."],
    unprotected: ["No required checks", "GitHub does not require status checks for this target branch."]
  };
  const reviewRequired = readiness?.reviewDecision === "REVIEW_REQUIRED";
  const changesRequested = readiness?.reviewDecision === "CHANGES_REQUESTED";
  const stateLabel = readiness ? messages[readiness.state][0] : error ? "Status unavailable" : "Checking PR status…";
  const reviewMessage = reviewRequired ? "Required approval is missing. Approve with an eligible GitHub account."
    : changesRequested ? "A reviewer requested changes. Address the review on GitHub before merging." : "";
  const openConfirmation = () => { interacting.current = true; setError(""); setBypassRules(false); setConfirming(true); };

  const current = statusError ? null : readiness;
  const mergeTone: PrStatusTone = !current || ["draft", "closed", "checking"].includes(current.state) ? "gray" : current.state === "merged" ? "purple" : current.state === "conflicts" ? "red" : current.canMerge ? "green" : "amber";
  const mergeDetail = !canMerge ? stateLabel : statusError ? "Status unavailable. Retrying automatically." : !mergeContext ? "Connect your GitHub account to merge with your permissions." : mergeContext.reason ?? `${stateLabel}. ${reviewMessage}`;
  const review = reviewStatus(current?.reviewDecision);
  return <div className="min-w-0 space-y-2 text-sm" data-testid="linked-pr-controls">
    <div className="flex flex-wrap items-center gap-x-2 gap-y-2">
    <a className="inline-flex items-center gap-1 rounded px-0.5 text-slate-600 hover:text-slate-950" href={url} target="_blank" rel="noopener noreferrer">
      {label}<ExternalLink className="h-3 w-3" aria-hidden="true" />
    </a>
    <PrState state={current?.pullRequestState ?? null} loading={!readiness && loading} disabled={busy || !!statusError} onChange={canMerge ? state => void changePrState(state) : undefined} />
    <PrDiff diff={current?.diff ?? null} url={identity?.url ?? url} />
    <PrChecks checks={current?.checks ?? null} details={current?.checkDetails ?? null} url={identity?.url ?? url} />
    <PrStatusHint content={current?.canMerge ? null : mergeDetail}>
      {canMerge && identity && readiness && !["merged", "closed", "draft"].includes(readiness.state) ? <Button variant="secondary" labelClassName="inline-flex items-center gap-1" className={`!h-6 !min-h-6 !rounded-full !px-2 !py-0 !text-xs ${prStatusClass(mergeTone)} ${mergeTone === "green" ? "enabled:cursor-pointer enabled:hover:!border-emerald-400 enabled:hover:!bg-emerald-100 enabled:hover:!text-emerald-800 transition-colors" : ""}`} data-testid="merge-linked-pr" disabled={(!!mergeContext && !readiness.canMerge) || !!statusError || busy || !!mergeRequestId.current} onClick={openConfirmation}>
        <PrMergeIcon tone={mergeTone} />Merge
      </Button> : <span tabIndex={0} className={prStatusClass(mergeTone)}><PrMergeIcon tone={mergeTone} />Merge</span>}
    </PrStatusHint>
    {canMerge && readiness && !["merged", "closed", "draft"].includes(readiness.state) ? <FindingPrReview label={label} key={readiness.headSha} run={run} headSha={readiness.headSha} decision={current?.reviewDecision} statusUnavailable={!!statusError || busy} onReviewed={refreshAfterAction} onDialogChange={open => { interacting.current = open; setReviewOpen(open); }} /> : <PrStatusHint content={review.detail}><span tabIndex={0} className={prStatusClass(review.tone)}><review.Icon className="h-3 w-3" aria-hidden="true" />Review</span></PrStatusHint>}
    <PrStatusHint content={loading ? "Checking status…" : checkedAt ? `Checked ${new Date(checkedAt).toLocaleTimeString("en-US", { timeZone: "America/New_York", timeZoneName: "short" })}. Status updates automatically.` : "Status not checked"}>
      <span tabIndex={0} className="inline-flex text-slate-400" data-testid="linked-pr-status-freshness"><RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} aria-hidden="true" /><span className="sr-only">{loading ? "Checking status…" : checkedAt ? "Checked" : "Status not checked"}</span></span>
    </PrStatusHint>
    {statusError && <Button variant="ghost" data-testid="retry-linked-pr-status" disabled={loading || busy} onClick={() => setRefreshVersion(version => version + 1)}>Retry</Button>}
    </div>
    {readiness && !statusError && <div className="space-y-1 text-xs text-slate-500" aria-live="polite">
      <p className="sr-only">{reviewMessage} {messages[readiness.state].join(". ")}</p>

    </div>}
    {mergeNotice && <p role="status" className="text-xs text-slate-600">{mergeNotice}</p>}
    {!confirming && error && <span role="alert" className="text-red-700">{error}</span>}
    {statusError && <span role="alert" className="text-red-700">Could not refresh PR status: {statusError}</span>}
    <AFModal open={confirming} onClose={() => { if (!pending.current) closeConfirmation(); }} title={`Merge ${label}?`}
      description={mergeContext ? `Merge as @${mergeContext.login}. GitHub enforces your permissions and the repository’s rules.` : "Connect your GitHub account to merge with your own permissions."}
      initialFocusRef={cancelRef} closeOnEscape={!busy} closeOnOverlayClick={!busy} hideCloseButton={busy}>
      <div className="space-y-3 p-5 text-sm text-slate-900">
        <p>Current commit</p>
        <code className="block break-all">{readiness?.headSha}</code>
        {mergeContext && <MenuSelect aria-label="Merge method" value={method} onValueChange={value => setMethod(value as GitHubMergeMethod)} disabled={busy} options={mergeContext.methods.map(value => ({ value, label: mergeMethodLabels[value] }))} />}
        {mergeContext?.canBypass && <Checkbox checked={bypassRules} onCheckedChange={value => setBypassRules(value === true)} disabled={busy} label="Override branch requirements" />}
        {bypassRules && <p className="text-amber-800">Use your GitHub permission to bypass checks or review requirements. GitHub still validates this override.</p>}
        <p>The finding’s status stays unchanged. Repository workflows may run after merging.</p>
        {error && <p role="alert" className="text-red-700">{error}</p>}
      </div>
      <div className="flex justify-end gap-2 border-t border-slate-200 px-5 py-4">
        <Button ref={cancelRef} variant="secondary" disabled={busy} onClick={closeConfirmation}>Cancel</Button>
        <Button data-testid="confirm-merge-linked-pr" disabled={busy} onClick={() => void performMerge()}>{busy ? "Working…" : !mergeContext ? "Connect GitHub" : mergeMethodLabels[method]}</Button>
      </div>
    </AFModal>
  </div>;
}


const reviewChoices: { event: GitHubReviewEvent; label: string; description: string }[] = [
  { event: "COMMENT", label: "Comment", description: "Submit feedback without approving." },
  { event: "APPROVE", label: "Approve", description: "Approve the changes in this commit." },
  { event: "REQUEST_CHANGES", label: "Request changes", description: "Ask for changes before merging." }
];

function FindingPrReview({ run, headSha, onReviewed, onDialogChange, label, decision, statusUnavailable }: { decision: LinkedPullRequestReadiness["reviewDecision"] | undefined; statusUnavailable: boolean; run: ReproRun; headSha: string; onReviewed: () => void; onDialogChange: (open: boolean) => void; label: string }) {
  const id = useId();
  const [login, setLogin] = useState<string | null>(null);
  const [reviewerKnown, setReviewerKnown] = useState(false);
  const [submitted, setSubmitted] = useState<GitHubReviewEvent | null>(null);
  const [dialog, setDialog] = useState(false);
  const [context, setContext] = useState<LinkedPullRequestReviewContext | null>(null);
  const [event, setEvent] = useState<GitHubReviewEvent>("COMMENT");
  const [body, setBody] = useState("");
  const [working, setWorking] = useState(false);
  const [problem, setProblem] = useState("");
  const active = useRef(false);
  const submitting = useRef(false);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    active.current = true;
    const controller = new AbortController();
    void api<{ login: string | null }>("/api/github-review/session", { signal: controller.signal }).then(
      session => { if (!controller.signal.aborted) { setLogin(session.login); setReviewerKnown(true); } },
      failure => { if (!controller.signal.aborted) { setProblem(errorMessage(failure)); setReviewerKnown(true); } }
    );
    return () => { active.current = false; controller.abort(); };
  }, []);
  useEffect(() => {
    if (!dialog) return;
    const controller = new AbortController();
    setContext(null);
    void (async () => {
      try {
        const result = await api<LinkedPullRequestReviewContext>(`/api/repro-runs/${encodeURIComponent(run.id)}/pull-request-review-context`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (result.login !== login) throw new Error("The connected GitHub reviewer changed. Reconnect before reviewing.");
        if (result.headSha !== headSha) throw new Error("The PR commit changed. Close this dialog to refresh its status before reviewing.");
        setContext(result);
      } catch (failure) {
        if (!controller.signal.aborted) setProblem(errorMessage(failure));
      }
    })();
    return () => controller.abort();
  }, [dialog, run.id, headSha, login]);
  const canSubmit = Boolean(context && !working && (event === "APPROVE" || body.trim()) && (!context.isAuthor || event === "COMMENT"));
  function closeDialog() { setDialog(false); onDialogChange(false); }
  async function submit(operation: "connect" | "review") {
    if (submitting.current || (operation === "review" && !canSubmit)) return;
    submitting.current = true; setWorking(true); setProblem("");
    try {
      if (operation === "connect") {
        const result = await api<{ url: string }>("/api/github-review/connect", { method: "POST", body: JSON.stringify({ returnTo: window.location.pathname }) });
        if (active.current) window.location.assign(result.url);
      } else {
        await api(`/api/repro-runs/${encodeURIComponent(run.id)}/review-pull-request`, { method: "POST", body: JSON.stringify({ expectedHeadSha: headSha, reviewer: login, expectedPullRequestUrl: githubPullRequestIdentity(run.verificationPullRequestUrl!)!.url, review: { event, body } }) });
        if (active.current) { closeDialog(); setSubmitted(event); onReviewed(); }
      }
    } catch (failure) {
      if (active.current) setProblem(errorMessage(failure));
    } finally {
      submitting.current = false;
      if (active.current) setWorking(false);
    }
  }
  const receipt = submitted === "APPROVE" ? "Approved" : submitted === "REQUEST_CHANGES" ? "Changes requested" : "Comment submitted";
  const status = reviewStatus(decision);
  return <>
    <PrStatusHint content={statusUnavailable ? "Status unavailable. Retry before reviewing." : status.detail}><Button variant="secondary" labelClassName="inline-flex items-center gap-1" className={`!h-6 !min-h-6 !rounded-full !px-2 !py-0 !text-xs ${prStatusClass(status.tone)}`} data-testid="review-linked-pr" disabled={working || !reviewerKnown || statusUnavailable} onClick={() => {
      if (!login) { void submit("connect"); return; }
      setEvent("COMMENT"); setBody(""); setContext(null); setProblem(""); setDialog(true); onDialogChange(true);
    }}><status.Icon className="h-3 w-3" aria-hidden="true" />Review</Button></PrStatusHint>
    {submitted && <span role="status">{receipt} as @{login} for commit {headSha.slice(0, 7)}. GitHub decides whether review requirements are satisfied.</span>}
    {!dialog && problem && <span role="alert" className="text-red-700">{problem}</span>}
    <AFModal size="lg" open={dialog} onClose={() => { if (!submitting.current) closeDialog(); }} title={`Review ${label}`} description={<><span>Submit a GitHub review as @{login}.</span><span className="mt-1 block">Commit <code className="break-all">{headSha}</code></span></>} initialFocusRef={cancel} closeOnEscape={!working} closeOnOverlayClick={!working} hideCloseButton={working}
      footer={<div className="flex justify-end gap-2">
        <Button ref={cancel} variant="secondary" disabled={working} onClick={closeDialog}>Cancel</Button>
        <Button data-testid="confirm-review-linked-pr" disabled={!canSubmit} onClick={() => void submit("review")}>{working ? "Submitting…" : "Submit review"}</Button>
      </div>}>
      <div className="space-y-4 p-5 text-sm">
        <div className="space-y-2">
          <label htmlFor={`${id}-comment`} className="block font-medium">Review comment</label>
          <TextArea id={`${id}-comment`} rows={4} value={body} maxLength={GITHUB_REVIEW_BODY_MAX_LENGTH} disabled={working} onChange={e => setBody(e.target.value)} placeholder="Leave a review comment" aria-describedby={`${id}-comment-help`} />
          <p id={`${id}-comment-help`} className="text-slate-600">Required for Comment and Request changes. Up to {GITHUB_REVIEW_BODY_MAX_LENGTH.toLocaleString()} characters.</p>
        </div>
        {!context && !problem && <p role="status">Checking review permissions…</p>}
        <AFRadio label="Review outcome" name={`${id}-event`} value={event} onValueChange={value => setEvent(value as GitHubReviewEvent)} disabled={working || !context}
          description={context?.isAuthor ? "Pull request authors can only leave a comment on their own PR." : undefined}
          options={reviewChoices.map(choice => ({ value: choice.event, label: choice.label, description: choice.description, disabled: context?.isAuthor && choice.event !== "COMMENT" }))} />
        <p>GitHub enforces review permissions and branch rules. New commits may dismiss approvals.</p>
        {problem && <p role="alert" className="text-red-700">{problem}</p>}
      </div>
    </AFModal>
  </>;
}
