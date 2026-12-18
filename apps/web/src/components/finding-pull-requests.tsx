import { githubPullRequestIdentity } from "@shared/github-pull-request";
import { AFModal } from "@useagentflow/ui/react/primitives";
import type { LinkedPullRequestReadiness, ReproRun } from "@shared/types";
import { ExternalLink, GitMerge, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../api";
import { Badge, Button } from "./ui";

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

function LinkedPullRequest({ run, canMerge, onMerged }: { run: ReproRun; canMerge: boolean; onMerged?: () => void }) {
  const url = run.verificationPullRequestUrl!;
  const sha = run.verificationCommitSha;
  const [readiness, setReadiness] = useState<LinkedPullRequestReadiness | null>(null);
  const [loading, setLoading] = useState(true);
  const [action, setAction] = useState<"merge" | "update">("merge");
  const [updateRequested, setUpdateRequested] = useState("");
  const [error, setError] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const mounted = useRef(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const identity = githubPullRequestIdentity(url);
  const label = identity ? `${identity.repository} PR ${identity.number}` : url;

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    void (async () => {
      try {
        const result = await api<LinkedPullRequestReadiness>(`/api/repro-runs/${encodeURIComponent(run.id)}/pull-request-readiness`, { signal: controller.signal });
        if (!controller.signal.aborted) setReadiness(result);
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(errorMessage(err));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => { mounted.current = false; controller.abort(); };
  }, [run.id]);

  async function perform(operation: "refresh" | "merge" | "update") {
    if (pending.current || loading || (operation !== "refresh" && !readiness)) return;
    pending.current = true;
    setLoading(operation === "refresh");
    setBusy(operation !== "refresh");
    setError("");
    try {
      if (operation === "refresh") {
        const result = await api<LinkedPullRequestReadiness>(`/api/repro-runs/${encodeURIComponent(run.id)}/pull-request-readiness`);
        if (mounted.current) setReadiness(result);
      } else {
        await api(`/api/repro-runs/${encodeURIComponent(run.id)}/${operation}-pull-request`, {
          method: "POST", body: JSON.stringify({ expectedHeadSha: operation === "merge" ? sha : readiness!.headSha })
        });
        if (mounted.current) {
          if (operation === "merge") { setReadiness({ ...readiness!, state: "merged", canMerge: false, canUpdate: false }); onMerged?.(); }
          else setUpdateRequested(readiness!.headSha);
          setConfirming(false);
        }
      }
    } catch (err) {
      if (mounted.current) {
        setError(errorMessage(err));
        if (operation === "refresh") setReadiness(null);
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
    checking: ["Checking mergeability", "GitHub is calculating merge readiness. Refresh status shortly."],
    draft: ["Draft", "Mark this PR ready for review on GitHub before merging."],
    closed: ["Closed", "This PR was closed without merging."],
    merged: ["Merged", "This PR has been merged."],
    unprotected: ["Required checks missing", "The target branch must require status checks before Bugspray can merge."]
  };
  const reviewRequired = readiness?.reviewDecision === "REVIEW_REQUIRED";
  const changesRequested = readiness?.reviewDecision === "CHANGES_REQUESTED";
  const updating = Boolean(updateRequested && readiness?.headSha === updateRequested);
  const stateLabel = readiness ? messages[readiness.state][0] : error ? "Status unavailable" : "Checking PR status…";
  const reviewMessage = reviewRequired ? "Required approval is missing. Approve with an eligible GitHub account."
    : changesRequested ? "A reviewer requested changes. Address the review on GitHub before merging." : "";
  const openConfirmation = (value: "merge" | "update") => { setAction(value); setError(""); setConfirming(true); };

  return <div className="min-w-0 space-y-2 rounded-lg border border-slate-200 bg-white p-3 text-sm" data-testid="linked-pr-controls">
    <div className="flex flex-wrap items-center gap-2">
    <a className="inline-flex items-center gap-1 text-slate-900 underline underline-offset-2" href={url} target="_blank" rel="noopener noreferrer">
      {label}<ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
    </a>
    <Badge>{reviewRequired ? "Approval required" : changesRequested ? "Changes requested" : readiness && !readiness.linkedHeadMatches && !["merged", "closed"].includes(readiness.state) ? "Verification required" : stateLabel}</Badge>
    {canMerge && identity && readiness && !["merged", "closed", "draft"].includes(readiness.state) && <Button variant="secondary" data-testid="merge-linked-pr" disabled={!readiness.canMerge || loading || updating || busy} onClick={() => openConfirmation("merge")}>
      <GitMerge className="h-3.5 w-3.5" aria-hidden="true" />Merge PR
    </Button>}
    {canMerge && readiness && !["merged", "closed", "draft"].includes(readiness.state) && <FindingPrApproval label={label} key={readiness.headSha} run={run} headSha={readiness.headSha} onApproved={() => void perform("refresh")} />}
    {canMerge && readiness?.canUpdate && <Button variant="secondary" data-testid="update-linked-pr" disabled={loading || updating || busy} onClick={() => openConfirmation("update")}>
      <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />{updating ? "Update requested" : "Update branch"}
    </Button>}
    <Button variant="ghost" data-testid="refresh-linked-pr" disabled={loading || busy} onClick={() => void perform("refresh")}>{loading ? "Checking…" : "Refresh status"}</Button>
    </div>
    {readiness && <div className="space-y-1 text-slate-600" aria-live="polite">
      {reviewMessage && <p>{reviewMessage}</p>}
      <p>{messages[readiness.state][1]}</p>
      {readiness.state === "behind" && !readiness.canUpdate && <p>Update this fork’s branch on GitHub.</p>}
      {updating && <p>GitHub accepted the branch update. Refresh status to confirm the new commit. If it stays out of date, inspect the update on GitHub.</p>}
      {!readiness.linkedHeadMatches && !["merged", "closed"].includes(readiness.state) && <p className="font-medium text-amber-800">The PR has a new commit. Link and verify the current commit before merging.</p>}
    </div>}
    {!confirming && error && <span role="alert" className="text-red-700">{error}</span>}
    <AFModal open={confirming} onClose={() => { if (!pending.current) setConfirming(false); }} title={`${action === "merge" ? "Merge" : "Update branch for"} ${label}?`}
      description={action === "merge" ? "Squash and merge this fix into its target branch. GitHub’s required checks and branch rules must pass." : `Merge the latest ${readiness?.baseBranch} into this PR branch on GitHub.`}
      initialFocusRef={cancelRef} closeOnEscape={!busy} closeOnOverlayClick={!busy} hideCloseButton={busy}>
      <div className="space-y-3 p-5 text-sm text-slate-900">
        <p>{action === "merge" ? "Linked commit" : "Current PR commit"}</p>
        <code className="block break-all">{action === "merge" ? sha : readiness?.headSha}</code>
        <p>{action === "merge" ? "The finding’s status stays unchanged. Repository workflows may run after merging." : "This creates a new commit and may rerun checks or dismiss approvals. Link and verify the new commit before merging. The finding’s status stays unchanged."}</p>
        {error && <p role="alert" className="text-red-700">{error}</p>}
      </div>
      <div className="flex justify-end gap-2 border-t border-slate-200 px-5 py-4">
        <Button ref={cancelRef} variant="secondary" disabled={busy} onClick={() => setConfirming(false)}>Cancel</Button>
        <Button data-testid={action === "merge" ? "confirm-merge-linked-pr" : "confirm-update-linked-pr"} disabled={busy} onClick={() => void perform(action)}>{busy ? (action === "merge" ? "Merging…" : "Requesting update…") : (action === "merge" ? "Squash and merge" : "Update branch")}</Button>
      </div>
    </AFModal>
  </div>;
}


function FindingPrApproval({ run, headSha, onApproved, label }: { run: ReproRun; headSha: string; onApproved: () => void; label: string }) {
  const [login, setLogin] = useState<string | null>(null);
  const [reviewerKnown, setReviewerKnown] = useState(false);
  const [approved, setApproved] = useState(false);
  const [dialog, setDialog] = useState(false);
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
  async function submit(operation: "connect" | "approve" | "disconnect") {
    if (submitting.current) return;
    submitting.current = true; setWorking(true); setProblem("");
    try {
      if (operation === "connect") {
        const result = await api<{ url: string }>("/api/github-review/connect", { method: "POST", body: JSON.stringify({ returnTo: window.location.pathname }) });
        if (active.current) window.location.assign(result.url);
      } else if (operation === "disconnect") {
        await api("/api/github-review/session", { method: "DELETE" });
        if (active.current) { setLogin(null); setApproved(false); }
      } else {
        await api(`/api/repro-runs/${encodeURIComponent(run.id)}/approve-pull-request`, { method: "POST", body: JSON.stringify({ expectedHeadSha: headSha, reviewer: login, expectedPullRequestUrl: githubPullRequestIdentity(run.verificationPullRequestUrl!)!.url }) });
        if (active.current) { setDialog(false); setApproved(true); onApproved(); }
      }
    } catch (failure) {
      if (active.current) setProblem(errorMessage(failure));
    } finally {
      submitting.current = false;
      if (active.current) setWorking(false);
    }
  }
  return <>
    <Button variant="secondary" data-testid="approve-linked-pr" disabled={working || !reviewerKnown} onClick={() => login ? setDialog(true) : void submit("connect")}>{!reviewerKnown ? "Checking reviewer…" : login ? "Approve PR" : "Connect GitHub to approve"}</Button>
    {login && <Button variant="ghost" disabled={working} onClick={() => void submit("disconnect")}>Disconnect @{login}</Button>}
    {approved && <span role="status">Approved as @{login} for commit {headSha.slice(0, 7)}. GitHub may require additional reviews.</span>}
    {!dialog && problem && <span role="alert" className="text-red-700">{problem}</span>}
    <AFModal open={dialog} onClose={() => { if (!submitting.current) setDialog(false); }} title={`Approve ${label}?`} description={`Submit a GitHub review as @${login}.`} initialFocusRef={cancel} closeOnEscape={!working} closeOnOverlayClick={!working} hideCloseButton={working}>
      <div className="space-y-3 p-5 text-sm">
        <a href={(githubPullRequestIdentity(run.verificationPullRequestUrl!)?.url ?? run.verificationPullRequestUrl!) + "/files"} target="_blank" rel="noopener noreferrer" className="underline">Review the diff on GitHub</a>
        <p>Approve commit <code className="break-all">{headSha}</code></p>
        <p>GitHub decides whether your approval satisfies the required reviews. New commits may dismiss it.</p>
        {problem && <p role="alert" className="text-red-700">{problem}</p>}
      </div>
      <div className="flex justify-end gap-2 border-t px-5 py-4">
        <Button ref={cancel} variant="secondary" disabled={working} onClick={() => setDialog(false)}>Cancel</Button>
        <Button data-testid="confirm-approve-linked-pr" disabled={working} onClick={() => void submit("approve")}>{working ? "Approving…" : `Approve as @${login}`}</Button>
      </div>
    </AFModal>
  </>;
}
