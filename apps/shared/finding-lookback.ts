export const findingLookbackUnits = ["day", "week", "month", "year"] as const;
export type FindingLookback = { quantity: number; unit: typeof findingLookbackUnits[number] };

/** Read a positive whole-number lookback from URL query values. */
export function readFindingLookback(quantity: unknown, unit: unknown): FindingLookback | null {
  if (typeof quantity !== "string" || !/^\d+$/.test(quantity) ||
      !Number.isSafeInteger(Number(quantity)) || Number(quantity) < 1 ||
      !findingLookbackUnits.includes(unit as FindingLookback["unit"])) return null;
  return { quantity: Number(quantity), unit: unit as FindingLookback["unit"] };
}

/** Subtract calendar months/years in UTC, clamping month ends (including leap days). */
export function findingLookbackStart({ quantity, unit }: FindingLookback, now = new Date()): string | null {
  const start = new Date(now);
  if (unit === "day" || unit === "week") {
    start.setUTCDate(start.getUTCDate() - quantity * (unit === "week" ? 7 : 1));
  } else {
    const day = start.getUTCDate();
    start.setUTCDate(1);
    start.setUTCMonth(start.getUTCMonth() - quantity * (unit === "year" ? 12 : 1));
    const monthEnd = new Date(start);
    monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1, 0);
    start.setUTCDate(Math.min(day, monthEnd.getUTCDate()));
  }
  return Number.isFinite(start.getTime()) && start.getUTCFullYear() >= 0 ? start.toISOString() : null;
}
