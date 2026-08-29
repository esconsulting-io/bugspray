import type { FindingStatus } from "@shared/types";

const labels: Record<FindingStatus, string> = {
  needs_review: "Untriaged",
  open: "Open",
  in_progress: "In progress",
  fixed: "Fixed",
  dismissed: "False positive",
  duplicate: "Duplicate"
};

export function statusLabel(status: FindingStatus) {
  return labels[status];
}
