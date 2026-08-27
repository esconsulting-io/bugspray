import type { PrRunReplayOutcome } from "./types.js";

/**
 * How each replay verdict is named wherever a person reads it: the check run body, the advisory
 * pull request comment, and the run page. One vocabulary, so a reviewer moving between the three
 * never has to work out whether two words mean the same thing.
 */
export const PR_RUN_REPLAY_OUTCOME_LABELS: Record<PrRunReplayOutcome, string> = {
  regressed: "Regressed",
  reproduced: "Still reproduces (known open)",
  not_reproduced: "Clean",
  inconclusive: "Inconclusive",
  uncovered: "Uncovered (no repro script)",
  blocked: "Not run",
  skipped: "Skipped (replay cap)",
  pending: "Running"
};

export function prRunReplayOutcomeLabel(outcome: PrRunReplayOutcome) {
  return PR_RUN_REPLAY_OUTCOME_LABELS[outcome];
}
