import type { ReproRun } from "@shared/types";
import { formatDateTime } from "../format";
import { reproStateLabel } from "../findings-query";
import { outcomeColor, pullRequestLabel, reproState } from "../repro-presentation";

/** Selects recorded evidence while keeping its result separate from the build being verified. */
export function EvidenceSourceButton({ label, run, timestamp, available, selected, onSelect }: {
  label: string;
  run: ReproRun | null;
  timestamp: string;
  available: boolean;
  selected: boolean;
  onSelect: () => void;
}) {
  const state = run ? reproState(run.outcome, run.runnerStatus) || "not_run" : null;
  const outcome = state ? reproStateLabel(state) : "Original report";
  const verification = run?.verificationPullRequestUrl
    ? `Fix verification · ${pullRequestLabel(run.verificationPullRequestUrl)}`
    : null;
  return (
    <acorn-button variant="secondary" size="sm" class={selected ? "bugspray-review-pressed" : undefined}>
      <button
        type="button"
        aria-pressed={selected}
        disabled={!available}
        title={available ? `${label} · ${outcome}${verification ? ` · ${verification}` : ""} · ${formatDateTime(timestamp)}` : "No video was uploaded with the original report"}
        onClick={onSelect}
      >
        <span className="flex flex-col items-start gap-1 py-1 text-left">
          <span className="inline-flex items-center gap-1">
            <span>{label}</span>
            {state && <span className={`rounded border-b-2 px-1 text-xs ${outcomeColor(state)}`}>{outcome}</span>}
          </span>
          {verification && selected && <span className="text-xs text-[#6b6b6b]">{verification}</span>}
        </span>
      </button>
    </acorn-button>
  );
}
