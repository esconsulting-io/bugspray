export const FINDING_SEVERITY_BUCKETS = [
  { level: "Negligible", rangeLabel: "1.0 to <3.0", min: 1, maxExclusive: 3, score: 2 },
  { level: "Low", rangeLabel: "3.0 to <5.0", min: 3, maxExclusive: 5, score: 4 },
  { level: "Medium", rangeLabel: "5.0 to <7.0", min: 5, maxExclusive: 7, score: 6 },
  { level: "High", rangeLabel: "7.0 to <9.0", min: 7, maxExclusive: 9, score: 8 },
  { level: "Critical", rangeLabel: "9.0-10.0", min: 9, maxExclusive: null, score: 9.5 }
] as const;

export type FindingSeverityLevel = typeof FINDING_SEVERITY_BUCKETS[number]["level"];

export function findingSeverityBucket(level: string) {
  return FINDING_SEVERITY_BUCKETS.find((bucket) => bucket.level === level) || null;
}

export function findingSeverityLevel(severity: number): FindingSeverityLevel {
  return FINDING_SEVERITY_BUCKETS.find(({ maxExclusive }) => maxExclusive === null || severity < maxExclusive)!.level;
}

export function findingSeverityScoreLabel(severity: number) {
  return Number.isInteger(severity) ? severity.toFixed(1) : String(severity);
}
