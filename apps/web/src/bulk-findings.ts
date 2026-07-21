export type BulkActionProblem = {
  id: string;
  title: string;
  reason: string;
};

export type BulkActionResult = {
  succeeded: number;
  skipped: BulkActionProblem[];
  failed: BulkActionProblem[];
};

export async function runBulkAction<T extends { id: string; title: string }>(
  findings: T[],
  skipReason: (finding: T) => string | null,
  action: (finding: T) => Promise<unknown>
): Promise<BulkActionResult> {
  const skipped: BulkActionProblem[] = [];
  const eligible = findings.filter((finding) => {
    const reason = skipReason(finding);
    if (!reason) return true;
    skipped.push({ id: finding.id, title: finding.title, reason });
    return false;
  });
  const results = await Promise.allSettled(eligible.map(action));
  const failed = results.flatMap((result, index) => {
    if (result.status !== "rejected") return [];
    const reason = result.reason instanceof Error ? result.reason.message : String(result.reason ?? "");
    return [{ id: eligible[index].id, title: eligible[index].title, reason: reason || "Unknown error." }];
  });
  return { succeeded: results.length - failed.length, skipped, failed };
}
