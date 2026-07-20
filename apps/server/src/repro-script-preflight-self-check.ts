import { strict as assert } from "node:assert";
import { validateReproScript } from "./repro-script-preflight.js";

const valid = `import { expect, test } from "@playwright/test";
import { writeFileSync } from "node:fs";
const resultPath = process.env.QA_REPRO_RESULT_PATH!;
test("checks both outcomes", async ({ page }) => {
  const bug = page.getByText("Bug");
  const healthy = page.getByText("Healthy");
  await expect(bug.or(healthy).first()).toBeVisible();
  writeFileSync(resultPath, JSON.stringify({ outcome: await bug.isVisible() ? "reproduced" : "not_reproduced" }));
});`;
assert.deepEqual(validateReproScript(valid), { accepted: true, errors: [], warnings: [] });
assert.deepEqual(
  validateReproScript(valid.replace('"reproduced" : ', '"not_reproduced" : ')).errors.map(({ ruleId }) => ruleId),
  ["missing-reproduced"]
);

const risky = validateReproScript(valid.replace(
  "const bug = page.getByText(\"Bug\");",
  "const bug = page.getByRole(\"row\").first().getByText(\"$420\");"
));
assert.equal(risky.accepted, true);
assert.deepEqual(risky.warnings.map(({ ruleId, line }) => ({ ruleId, line })), [
  { ruleId: "list-order-locator", line: 5 },
  { ruleId: "hardcoded-displayed-value", line: 5 }
]);

const invalid = validateReproScript(`import helper from "./target-repo-helper";
test("bad", async ({ page }) => {
  await page.waitForTimeout(2_000);
  return helper;
});`);
assert.equal(invalid.accepted, false);
assert.deepEqual(invalid.errors.map(({ ruleId }) => ruleId), [
  "missing-result-path",
  "missing-reproduced",
  "missing-not-reproduced",
  "unsupported-import",
  "presentation-timeout-too-long"
]);

console.log("repro script preflight self-check passed");
