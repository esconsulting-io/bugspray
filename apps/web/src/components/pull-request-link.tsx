import type { GitHubPullRequestStatus, ReproRun } from "@shared/types";
import { ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import { Badge } from "./ui";

export function pullRequestLabel(url: string) {
  const number = new URL(url).pathname.match(/\/pull\/(\d+)(?:\/|$)/)?.[1];
  return number ? `PR #${number}` : "PR";
}

export function CommitSha({ sha }: { sha: string }) {
  return <code className="mt-1 block text-xs" title={sha}>{sha.slice(0, 7)}</code>;
}

export function PullRequestLink({ run, status, header = false, renderStatus }: { run: ReproRun; status: GitHubPullRequestStatus | null; header?: boolean; renderStatus?: (status: GitHubPullRequestStatus) => ReactNode }) {
  const url = run.verificationPullRequestUrl!;
  const color = status && {
    draft: "border-slate-200 bg-slate-50 text-slate-700",
    open: "border-emerald-200 bg-emerald-50 text-emerald-800",
    closed: "border-red-200 bg-red-50 text-red-800",
    merged: "border-violet-200 bg-violet-50 text-violet-800"
  }[status];
  return (
    <>
      <span className="inline-flex items-center gap-2 whitespace-nowrap">
        <a
          className="inline-flex items-center gap-1 font-medium text-slate-950 underline decoration-slate-300 underline-offset-2 hover:decoration-slate-700"
          href={url}
          target="_blank"
          rel="noreferrer"
        >
          {header && "Linked "}{pullRequestLabel(url)}
          <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
        </a>
        {status && (renderStatus ? renderStatus(status) : <Badge className={color || undefined}>{status[0]!.toUpperCase()}{status.slice(1)}</Badge>)}
      </span>
      {!header && run.verificationCommitSha && <CommitSha sha={run.verificationCommitSha} />}
    </>
  );
}

