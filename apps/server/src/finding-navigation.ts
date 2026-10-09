import type { FindingDetail } from "../../shared/types.js";

/** Select the closest strictly older published, open finding, independent of list filters. */
export const NEXT_OPEN_FINDING_SQL = `
  SELECT public_number, title FROM findings
  WHERE created_at < ? AND status = 'open' AND archived_at IS NULL
    AND repro_validation_status IN ('not_required', 'passed')
  ORDER BY created_at DESC, public_number DESC
  LIMIT 1
`;

/** Serialize the small navigation target without loading its evidence or repro runs. */
export function asNextOpenFinding(row: Record<string, unknown> | null | undefined): FindingDetail["nextOpenFinding"] {
  return row ? { publicNumber: Number(row.public_number), title: String(row.title) } : null;
}
