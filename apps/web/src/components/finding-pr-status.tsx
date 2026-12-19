import type { LinkedPullRequestReadiness, PullRequestChecks, PullRequestCheckDetails, PullRequestDiff } from "@shared/types";
import { AFTooltip } from "@useagentflow/ui/react/primitives";
import { Check, ChevronRight, Circle, Clock3, GitMerge, GitPullRequest, GitPullRequestClosed, MessageSquare, X } from "lucide-react";
import { useRef, type ReactNode } from "react";
import { HoverCard } from "./hover-card";
import { cn, MenuSelect } from "./ui";
import type { EditableGitHubPrState } from "@shared/github-pull-request";

export type PrStatusTone = "green" | "red" | "amber" | "purple" | "gray";
const tones: Record<PrStatusTone, string> = {
  green: "!border-emerald-200 !bg-emerald-50 !text-emerald-700", red: "!border-red-200 !bg-red-50 !text-red-700",
  amber: "!border-amber-200 !bg-amber-50 !text-amber-800", purple: "!border-violet-200 !bg-violet-50 !text-violet-700",
  gray: "!border-slate-200 !bg-slate-50 !text-slate-500"
};

/** Shared visual treatment keeps status labels stable while their icon, color and details change. */
export function prStatusClass(tone: PrStatusTone) {
  return cn("inline-flex h-6 shrink-0 items-center gap-1 rounded-full border px-2 text-xs font-medium leading-none", tones[tone]);
}

export function PrStatusHint({ content, children }: { content: ReactNode; children: ReactNode }) {
  const anchor = useRef<HTMLSpanElement>(null);
  function position() {
    const trigger = anchor.current;
    const tooltip = trigger?.querySelector<HTMLElement>('[role="tooltip"]');
    if (!trigger || !tooltip) return;
    const rect = trigger.getBoundingClientRect();
    // A finding panel can be transformed during its entrance animation, creating a fixed-position
    // containing block. Measure its origin instead of assuming fixed coordinates are viewport-relative.
    tooltip.style.left = "0px"; tooltip.style.top = "0px";
    const origin = tooltip.getBoundingClientRect();
    const scaleX = origin.width / tooltip.offsetWidth || 1, scaleY = origin.height / tooltip.offsetHeight || 1;
    const left = Math.max(8, Math.min(rect.left + (rect.width - origin.width) / 2, window.innerWidth - origin.width - 8));
    const top = rect.bottom + origin.height + 8 <= window.innerHeight ? rect.bottom + 8 : Math.max(8, rect.top - origin.height - 8);
    tooltip.style.left = `${(left - origin.left) / scaleX}px`; tooltip.style.top = `${(top - origin.top) / scaleY}px`;
  }
  if (content == null) return children;
  return <span ref={anchor} className="inline-flex" onPointerEnter={position} onFocusCapture={position}><AFTooltip className="linked-pr-tooltip" content={content} placement="bottom" dismissOnClick>{children}</AFTooltip></span>;
}

export function PrState({ state, loading, disabled, onChange }: { state: LinkedPullRequestReadiness["pullRequestState"] | null; loading: boolean; disabled?: boolean; onChange?: (state: EditableGitHubPrState) => void }) {
  const label = state ? state[0].toUpperCase() + state.slice(1) : loading ? "Loading" : "Unavailable";
  const Icon = state === "merged" ? GitMerge : state === "closed" ? GitPullRequestClosed : GitPullRequest;
  const tone = state === "open" ? "green" : state === "merged" ? "purple" : state === "closed" ? "red" : "gray";
  const content = <span className="inline-flex items-center gap-1 whitespace-nowrap"><Icon className="h-3 w-3 shrink-0" aria-hidden="true" /><span data-testid="linked-pr-state">{label}</span></span>;
  return onChange && state && state !== "merged" ? <MenuSelect aria-label="Change pull request status" value={state} showTriggerChevron={false}
    className={cn("linked-pr-state-select", tones[tone])} disabled={disabled || loading} triggerContent={content}
    options={[{value:"open",label:"Open"},{value:"draft",label:"Draft"},{value:"closed",label:"Closed"}]}
    onValueChange={value => onChange(value as EditableGitHubPrState)} /> : <span className={prStatusClass(tone)}>{content}</span>;
}

export function PrDiff({ diff, url }: { diff: PullRequestDiff | null; url: string }) {
  const labels = { implementation: "Implementation", tests: "Tests", documentation: "Documentation" } as const;
  return <HoverCard label="Files changed" href={`${url}/files`} testId="linked-pr-diff"
    className="inline-flex items-center gap-1 rounded px-0.5 text-[11px] font-medium tabular-nums"
    trigger={diff ? <><span className="text-emerald-600">+{diff.implementation.additions.toLocaleString()}</span><span className="text-red-600">−{diff.implementation.deletions.toLocaleString()}</span></> : <span className="text-slate-400">—</span>}>
    <p className="shrink-0 border-b border-slate-100 px-4 py-3 font-semibold text-slate-900">Files changed</p>
    <div className="min-h-0 overflow-y-auto overscroll-contain px-2 py-1 text-xs">
      {diff ? Object.entries(labels).map(([key, label]) => {
        const stat = diff[key as keyof PullRequestDiff];
        return <details key={key} className="group border-t border-slate-100 first:border-t-0">
          <summary className="flex cursor-pointer list-none items-center gap-2 rounded px-2 py-3 hover:bg-slate-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-slate-400 [&::-webkit-details-marker]:hidden">
            <ChevronRight className="h-3 w-3 shrink-0 transition-transform group-open:rotate-90" aria-hidden="true" />
            <span className="min-w-0 flex-1">{label} <span className="text-slate-400">{stat.files}</span></span>
            <span className="text-emerald-600">+{stat.additions.toLocaleString()}</span><span className="text-red-600">−{stat.deletions.toLocaleString()}</span>
          </summary>
          <ul className="space-y-1 pb-2 pl-5 pr-2">{stat.entries.map(file => <li key={file.path} className="flex items-start gap-2 py-1">
            <a href={file.diffUrl} target="_blank" rel="noopener noreferrer" className="min-w-0 flex-1 break-all text-slate-600 underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-slate-400">{file.path}</a>
            <span className="shrink-0 tabular-nums text-emerald-600">+{file.additions.toLocaleString()}</span><span className="shrink-0 tabular-nums text-red-600">−{file.deletions.toLocaleString()}</span>
          </li>)}{!stat.entries.length && <li className="py-1 text-slate-500">No files changed.</li>}</ul>
        </details>;
      }) : <p className="p-2 text-slate-500">Diff unavailable. Open GitHub to inspect the changes.</p>}
    </div>
  </HoverCard>;
}

const checkLabels: Record<keyof PullRequestChecks, string> = { passed: "passed", failed: "failed", pending: "pending", skipped: "skipped or neutral", cancelled: "cancelled", unknown: "unknown or stale" };
const checkColors: Record<keyof PullRequestChecks, string> = { passed: "bg-emerald-500", failed: "bg-red-500", pending: "bg-amber-400", skipped: "bg-slate-300", cancelled: "bg-slate-400", unknown: "bg-slate-500" };

export function PrChecks({ checks, details, url }: { checks: PullRequestChecks | null; details: PullRequestCheckDetails | null; url: string }) {
  const total = checks ? Object.values(checks).reduce((sum, value) => sum + value, 0) : 0;
  const tone = checks?.failed ? "red" : checks?.pending ? "amber" : checks?.unknown || checks?.cancelled || !total ? "gray" : checks?.passed ? "green" : "gray";
  const summary = checks ? total ? Object.entries(checks).filter(([, value]) => value > 0).map(([key, value]) => `${value} ${checkLabels[key as keyof PullRequestChecks]}`).join(" · ") : "No checks reported for this commit." : "Check status unavailable.";
  const labels: Record<string, string> = { SUCCESS: "Passed", FAILURE: "Failed", ERROR: "Error", IN_PROGRESS: "In progress", PENDING: "Pending", EXPECTED: "Expected", QUEUED: "Queued", WAITING: "Waiting", REQUESTED: "Requested", SKIPPED: "Skipped", NEUTRAL: "Neutral", CANCELLED: "Cancelled", TIMED_OUT: "Timed out", ACTION_REQUIRED: "Action required", STARTUP_FAILURE: "Startup failure", STALE: "Stale", COMPLETED: "Completed" };
  const rank = { failed: 0, pending: 1, unknown: 2, cancelled: 3, passed: 4, skipped: 5 };
  const items = [...(details?.items ?? [])].sort((a, b) => rank[a.category] - rank[b.category]);
  return <HoverCard label={`Checks: ${summary}`} href={`${url}/checks`} testId="linked-pr-checks" className={cn(prStatusClass(tone), "!h-6 !min-h-6 !rounded-full !px-2 !py-0 !text-xs")}
    trigger={<>Checks <span className="ml-0.5 flex h-1.5 w-12 overflow-hidden rounded-full bg-slate-200" aria-hidden="true">{checks && total > 0 && Object.entries(checks).map(([key, value]) => value > 0 && <span key={key} className={checkColors[key as keyof PullRequestChecks]} style={{ width: `${value / total * 100}%` }} />)}</span></>}>
    <div className="shrink-0 border-b border-slate-100 px-4 py-3"><p className="font-semibold text-slate-900">Checks</p><p className="mt-1 text-xs text-slate-500">{summary}</p></div>
    <div className="min-h-0 overflow-y-auto overscroll-contain p-2">
      {!details && <p className="p-2 text-xs text-slate-500">Check details unavailable.</p>}
      {details && !items.length && <p className="p-2 text-xs text-slate-500">No checks reported for this commit.</p>}
      {items.map(item => {
        const Icon = item.category === "passed" ? Check : item.category === "failed" ? X : item.category === "pending" ? Clock3 : Circle;
        const content = <><Icon className={cn("mt-0.5 h-3.5 w-3.5 shrink-0", item.category === "passed" ? "text-emerald-600" : item.category === "failed" ? "text-red-600" : item.category === "pending" ? "text-amber-600" : "text-slate-400")} aria-hidden="true" /><span className="min-w-0 flex-1"><span className="block break-words font-medium text-slate-800">{item.name}</span><span className="mt-0.5 block text-xs text-slate-500">{labels[item.status] ?? item.status.replaceAll("_", " ").toLowerCase()}{item.app ? ` · ${item.app}` : ""}{item.required ? " · Required" : ""}</span>{item.description && <span className="mt-1 block break-words text-xs text-slate-500">{item.description}</span>}</span></>;
        const row = "flex items-start gap-2 rounded-md p-2 text-left text-xs";
        return item.url ? <a key={item.id} href={item.url} target="_blank" rel="noopener noreferrer" className={cn(row, "hover:bg-slate-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-slate-400")}>{content}</a> : <div key={item.id} className={row}>{content}</div>;
      })}
    </div>
    {details?.truncated && <p className="shrink-0 border-t border-slate-100 px-4 py-2 text-xs text-slate-500">Showing {items.length} of {details.total} checks.</p>}
  </HoverCard>;
}

export function reviewStatus(decision: LinkedPullRequestReadiness["reviewDecision"] | undefined) {
  return decision === "APPROVED" ? { tone: "green" as const, Icon: Check, detail: "GitHub reports the review requirements are satisfied." }
    : decision === "CHANGES_REQUESTED" ? { tone: "red" as const, Icon: X, detail: "Changes requested. Address the review before merging." }
    : decision === "REVIEW_REQUIRED" ? { tone: "amber" as const, Icon: Clock3, detail: "Approval required. An eligible reviewer must approve before merging." }
    : { tone: "gray" as const, Icon: MessageSquare, detail: "No review decision reported by GitHub." };
}

export function PrMergeIcon({ tone }: { tone: PrStatusTone }) {
  if (tone === "green") return null;
  const Icon = tone === "red" ? X : tone === "amber" ? Clock3 : Circle;
  return <Icon className="h-3 w-3" aria-hidden="true" />;
}
