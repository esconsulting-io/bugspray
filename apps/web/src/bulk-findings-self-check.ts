import { strict as assert } from "node:assert";
import { runBulkAction } from "./bulk-findings.js";

const findings = [
  { id: "success", title: "Successful finding" },
  { id: "skip", title: "Skipped finding" },
  { id: "failure", title: "Failed finding" }
];

const result = await runBulkAction(
  findings,
  (finding) => finding.id === "skip" ? "Already handled" : null,
  async (finding) => {
    if (finding.id === "failure") throw new Error("Provider unavailable");
  }
);

assert.equal(result.succeeded, 1);
assert.deepEqual(result.skipped, [{ id: "skip", title: "Skipped finding", reason: "Already handled" }]);
assert.deepEqual(result.failed, [{ id: "failure", title: "Failed finding", reason: "Provider unavailable" }]);

console.log("bulk findings self-check passed");
