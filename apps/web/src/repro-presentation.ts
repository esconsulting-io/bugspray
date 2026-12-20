import type { ReproOutcome, ReproRunStatus } from "@shared/types";

export function outcomeColor(outcome: ReproOutcome | "queued" | "starting" | "running" | "not_run" | "no_test") {
  return {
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
}

/** Show the active runner phase before a result that may belong to an earlier attempt. */
export function reproState(outcome?: ReproOutcome | null, status?: ReproRunStatus | null) {
  if (status === "queued") return "queued" as const;
  if (status === "starting") return "starting" as const;
  if (status === "running") return "running" as const;
  return outcome;
}

export function pullRequestLabel(url: string) {
  const number = new URL(url).pathname.match(/\/pull\/(\d+)(?:\/|$)/)?.[1];
  return number ? `PR #${number}` : "PR";
}
