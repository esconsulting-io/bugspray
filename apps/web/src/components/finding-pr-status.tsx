import type { LinkedPullRequestReadiness, PullRequestChecks, PullRequestDiff } from "@shared/types";
import { AFTooltip } from "@useagentflow/ui/react/primitives";
import { Check, Circle, Clock3, GitMerge, GitPullRequest, GitPullRequestClosed, MessageSquare, X } from "lucide-react";
import { useRef, type ReactNode } from "react";
import { cn } from "./ui";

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
  return <span ref={anchor} className="inline-flex" onPointerEnter={position} onFocusCapture={position}><AFTooltip className="linked-pr-tooltip" content={content} placement="bottom" dismissOnClick>{children}</AFTooltip></span>;
}

export function PrState({ state, loading }: { state: LinkedPullRequestReadiness["pullRequestState"] | null; loading: boolean }) {
  const label = state ? state[0].toUpperCase() + state.slice(1) : loading ? "Loading" : "Unavailable";
  const Icon = state === "merged" ? GitMerge : state === "closed" ? GitPullRequestClosed : GitPullRequest;
  return <span data-testid="linked-pr-state" className={prStatusClass(state === "open" ? "green" : state === "merged" ? "purple" : state === "closed" ? "red" : "gray")}><Icon className="h-3 w-3" aria-hidden="true" />{label}</span>;
}

export function PrDiff({ diff, url }: { diff: PullRequestDiff | null; url: string }) {
  const labels = { implementation: "Implementation", tests: "Tests", documentation: "Documentation" } as const;
  const content = diff ? <div className="min-w-64 space-y-2 p-1 text-xs">
    <p className="font-semibold">Files changed</p>
    <table className="w-full text-left tabular-nums"><tbody>{Object.entries(labels).map(([key, label]) => {
      const stat = diff[key as keyof PullRequestDiff];
      return <tr key={key}><th className="py-1 pr-4 font-normal">{label} <span className="text-slate-400">{stat.files}</span></th><td className="pr-2 text-right text-emerald-600">+{stat.additions.toLocaleString()}</td><td className="text-right text-red-600">−{stat.deletions.toLocaleString()}</td></tr>;
    })}</tbody></table><p className="border-t border-slate-200 pt-2 text-slate-500">Inline count excludes tests and docs. Classified by file path.</p>
  </div> : "Diff unavailable. Open GitHub to inspect the changes.";
  return <PrStatusHint content={content}><a data-testid="linked-pr-diff" href={`${url}/files`} target="_blank" rel="noopener noreferrer" aria-label="View diff and file breakdown" className="inline-flex items-center gap-1 rounded px-0.5 text-[11px] font-medium tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-slate-400">
    {diff ? <><span className="text-emerald-600">+{diff.implementation.additions.toLocaleString()}</span><span className="text-red-600">−{diff.implementation.deletions.toLocaleString()}</span></> : <span className="text-slate-400">Diff unavailable</span>}
  </a></PrStatusHint>;
}

const checkLabels: Record<keyof PullRequestChecks, string> = { passed: "passed", failed: "failed", pending: "pending", skipped: "skipped or neutral", cancelled: "cancelled", unknown: "unknown or stale" };
const checkColors: Record<keyof PullRequestChecks, string> = { passed: "bg-emerald-500", failed: "bg-red-500", pending: "bg-amber-400", skipped: "bg-slate-300", cancelled: "bg-slate-400", unknown: "bg-slate-500" };

export function PrChecks({ checks, url }: { checks: PullRequestChecks | null; url: string }) {
  const total = checks ? Object.values(checks).reduce((sum, value) => sum + value, 0) : 0;
  const tone = checks?.failed ? "red" : checks?.pending ? "amber" : checks?.unknown || checks?.cancelled || !total ? "gray" : checks?.passed ? "green" : "gray";
  const summary = checks ? total ? Object.entries(checks).filter(([, value]) => value > 0).map(([key, value]) => `${value} ${checkLabels[key as keyof PullRequestChecks]}`).join(" · ") : "No checks reported for this commit." : "Check status unavailable.";
  return <PrStatusHint content={<div className="space-y-1"><p className="font-semibold">Checks</p><p>{summary}</p><p className="text-xs opacity-70">GitHub enforces required checks before merging.</p></div>}>
    <a href={`${url}/checks`} target="_blank" rel="noopener noreferrer" data-testid="linked-pr-checks" aria-label={`Checks: ${summary}`} className={cn(prStatusClass(tone), "outline-none focus-visible:ring-2 focus-visible:ring-slate-400")}>
      Checks <span className="ml-0.5 flex h-1.5 w-12 overflow-hidden rounded-full bg-slate-200" aria-hidden="true">{checks && total > 0 && Object.entries(checks).map(([key, value]) => value > 0 && <span key={key} className={checkColors[key as keyof PullRequestChecks]} style={{ width: `${value / total * 100}%` }} />)}</span>
    </a>
  </PrStatusHint>;
}

export function reviewStatus(decision: LinkedPullRequestReadiness["reviewDecision"] | undefined) {
  return decision === "APPROVED" ? { tone: "green" as const, Icon: Check, detail: "GitHub reports the review requirements are satisfied." }
    : decision === "CHANGES_REQUESTED" ? { tone: "red" as const, Icon: X, detail: "Changes requested. Address the review before merging." }
    : decision === "REVIEW_REQUIRED" ? { tone: "amber" as const, Icon: Clock3, detail: "Approval required. An eligible reviewer must approve before merging." }
    : { tone: "gray" as const, Icon: MessageSquare, detail: "No review decision reported by GitHub." };
}

export function PrMergeIcon({ tone }: { tone: PrStatusTone }) {
  const Icon = tone === "green" ? Check : tone === "red" ? X : tone === "amber" ? Clock3 : Circle;
  return <Icon className="h-3 w-3" aria-hidden="true" />;
}
