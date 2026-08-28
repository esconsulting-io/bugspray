import { findingSeverityBucket } from "../../shared/severity.js";

export function findingSeveritySqlFilter(level: string) {
  const bucket = findingSeverityBucket(level);
  if (!bucket) return null;
  return {
    clauses: ["f.severity >= ?", ...(bucket.maxExclusive === null ? [] : ["f.severity < ?"])],
    parameters: [bucket.min, ...(bucket.maxExclusive === null ? [] : [bucket.maxExclusive])]
  };
}
