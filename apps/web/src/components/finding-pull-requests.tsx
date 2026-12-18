import { githubPullRequestIdentity } from "@shared/github-pull-request";
import { AFModal } from "@useagentflow/ui/react/primitives";
import type { GitHubPullRequestStatus, ReproRun } from "@shared/types";
import { ExternalLink, GitMerge } from "lucide-react";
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
  const [status, setStatus] = useState<GitHubPullRequestStatus | null>(null);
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
    void api<{ status: GitHubPullRequestStatus | null }>(`/api/repro-runs/${encodeURIComponent(run.id)}/pull-request-status`, { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setStatus(result.status); })
      .catch(err => { if (!controller.signal.aborted) setError(errorMessage(err)); });
    return () => { mounted.current = false; controller.abort(); };
  }, [run.id]);

  async function merge() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await api(`/api/repro-runs/${encodeURIComponent(run.id)}/merge-pull-request`, {
        method: "POST", body: JSON.stringify({ expectedHeadSha: sha })
      });
      if (mounted.current) { setStatus("merged"); setConfirming(false); onMerged?.(); }
    } catch (err) {
      if (mounted.current) setError(errorMessage(err));
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return <div className="flex flex-wrap items-center gap-2 text-sm">
    <a className="inline-flex items-center gap-1 text-slate-900 underline underline-offset-2" href={url} target="_blank" rel="noopener noreferrer">
      {label}<ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
    </a>
    {status && <Badge>{status[0]!.toUpperCase()}{status.slice(1)}</Badge>}
    {canMerge && identity && sha && status === "open" && <Button variant="secondary" data-testid="merge-linked-pr" onClick={() => { setError(""); setConfirming(true); }}>
      <GitMerge className="h-3.5 w-3.5" aria-hidden="true" />Merge PR
    </Button>}
    {!confirming && error && <span role="alert" className="text-red-700">{error}</span>}
    <AFModal open={confirming} onClose={() => { if (!pending.current) setConfirming(false); }} title={`Merge ${label}?`}
      description="Squash and merge this fix into its target branch. GitHub's required checks and branch rules must pass."
      initialFocusRef={cancelRef} closeOnEscape={!busy} closeOnOverlayClick={!busy} hideCloseButton={busy}>
      <div className="space-y-3 p-5 text-sm text-slate-900">
        <p>Linked commit</p>
        <code className="block break-all">{sha}</code>
        <p>The finding’s status stays unchanged. Repository workflows may run after merging.</p>
        {error && <p role="alert" className="text-red-700">{error}</p>}
      </div>
      <div className="flex justify-end gap-2 border-t border-slate-200 px-5 py-4">
        <Button ref={cancelRef} variant="secondary" disabled={busy} onClick={() => setConfirming(false)}>Cancel</Button>
        <Button data-testid="confirm-merge-linked-pr" disabled={busy} onClick={() => void merge()}>{busy ? "Merging…" : "Squash and merge"}</Button>
      </div>
    </AFModal>
  </div>;
}
