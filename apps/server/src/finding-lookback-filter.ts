import { findingLookbackStart, readFindingLookback } from "../../shared/finding-lookback.js";
import { badRequest } from "./validation.js";

/** Resolve one request-time cutoff for both the result rows and pagination count. */
export function findingLookbackCutoff(quantity: unknown, unit: unknown) {
  if (quantity == null && unit == null) return null;
  const lookback = readFindingLookback(quantity, unit);
  const cutoff = lookback && findingLookbackStart(lookback);
  if (!cutoff) throw badRequest("Use a positive whole-number lookback and day, week, month, or year within the supported date range.");
  return cutoff;
}
