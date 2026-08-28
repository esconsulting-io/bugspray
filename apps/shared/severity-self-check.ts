import assert from "node:assert/strict";
import {
  FINDING_SEVERITY_BUCKETS,
  findingSeverityBucket,
  findingSeverityLevel,
  findingSeverityScoreLabel
} from "./severity.js";

assert.deepEqual(
  FINDING_SEVERITY_BUCKETS.map(({ level }) => level),
  ["Negligible", "Low", "Medium", "High", "Critical"]
);
assert.deepEqual(
  FINDING_SEVERITY_BUCKETS.map(({ min, maxExclusive }) => [min, maxExclusive]),
  [[1, 3], [3, 5], [5, 7], [7, 9], [9, null]]
);
assert.deepEqual(
  FINDING_SEVERITY_BUCKETS.map(({ rangeLabel }) => rangeLabel),
  ["1.0 to <3.0", "3.0 to <5.0", "5.0 to <7.0", "7.0 to <9.0", "9.0-10.0"]
);

for (const [severity, expected] of [
  [1, "Negligible"],
  [2.9, "Negligible"],
  [2.95, "Negligible"],
  [3, "Low"],
  [4.9, "Low"],
  [5, "Medium"],
  [6.9, "Medium"],
  [7, "High"],
  [8.9, "High"],
  [9, "Critical"],
  [10, "Critical"]
] as const) {
  assert.equal(findingSeverityLevel(severity), expected);
}

assert.deepEqual(findingSeverityBucket("Negligible"), {
  level: "Negligible",
  rangeLabel: "1.0 to <3.0",
  min: 1,
  maxExclusive: 3,
  score: 2
});
assert.equal(findingSeverityBucket("Unknown"), null);
assert.equal(findingSeverityScoreLabel(2.95), "2.95");
assert.equal(findingSeverityScoreLabel(3), "3.0");

console.log("severity self-check passed");
