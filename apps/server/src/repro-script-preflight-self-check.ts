import { strict as assert } from "node:assert";
import { validateReproScript } from "./repro-script-preflight.js";

const valid = `import { expect, test } from "@playwright/test";
import { writeFileSync } from "node:fs";
const resultPath = process.env.QA_REPRO_RESULT_PATH!;
test("checks both outcomes", async ({ page }) => {
  const bug = page.getByText("Bug");
  const healthy = page.getByText("Healthy");
  const terminal = bug.or(healthy).first();
  await expect(terminal).toBeVisible();
  await terminal.scrollIntoViewIfNeeded();
  await expect(terminal).toBeInViewport({ ratio: 1 });
  if (await bug.isVisible()) {
    writeFileSync(resultPath, JSON.stringify({ outcome: "reproduced" }));
  } else if (await healthy.isVisible()) {
    writeFileSync(resultPath, JSON.stringify({ outcome: "not_reproduced" }));
  }
});`;
assert.deepEqual(validateReproScript(valid), { accepted: true, errors: [], warnings: [] });
const missingViewportProof = validateReproScript(valid.replace(
  "  await expect(terminal).toBeInViewport({ ratio: 1 });\n",
  ""
));
assert.deepEqual(missingViewportProof.errors.map(({ ruleId, line }) => ({ ruleId, line })), [
  { ruleId: "missing-terminal-viewport-proof", line: 1 }
]);
const chaptered = valid.replace(
  '  const bug = page.getByText("Bug");',
  `  await test.step("Repro 1", async () => {
    await page.getByRole("button", { name: "Open" }).click();
  });
  await test.step("Repro 2", async () => {
    await page.getByLabel("Name").fill("Example");
    await page.getByRole("button", { name: "Save" }).click();
  });
  const bug = page.getByText("Bug");`
);
assert.equal(validateReproScript(chaptered, 2).accepted, true);
assert.deepEqual(
  validateReproScript(chaptered, 3).errors.map(({ ruleId }) => ruleId),
  ["repro-step-count"]
);
assert.deepEqual(
  validateReproScript(chaptered.replace("Repro 2", "Repro 1"), 2).errors.map(({ ruleId }) => ruleId),
  ["repro-step-order"]
);
assert.ok(
  validateReproScript(chaptered.replace('await test.step("Repro 1"', 'test.step("Repro 1"'), 2)
    .errors.some(({ ruleId }) => ruleId === "repro-step-count")
);
assert.ok(validateReproScript(valid, 1).errors.some(({ ruleId }) => ruleId === "repro-step-count"));
assert.deepEqual(
  validateReproScript(valid.replace('"reproduced" }', '"not_reproduced" }')).errors.map(({ ruleId }) => ruleId),
  ["missing-reproduced"]
);
assert.deepEqual(
  validateReproScript(valid.replace('"not_reproduced" }', '"failed_to_run" }')).errors.map(({ ruleId }) => ruleId),
  ["missing-not-reproduced", "runner-owned-outcome"]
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

const brittle = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  `await page.goto("/workflows/adc8eadd-926c-4983-b5cc-7d699e779795", { waitUntil: "domcontentloaded" });
  const field = page.getByPlaceholder("https://example.com/webhook");
  const bug = page.getByRole("button", { name: /^Drag Exit to reorder Exit Exit completed goal Open node actions$/ });`
));
assert.deepEqual(brittle.warnings.map(({ ruleId }) => ruleId), [
  "placeholder-locator",
  "generated-accessible-name",
  "domcontentloaded-readiness",
  "shared-workflow-fixture"
]);

const superficiallyIsolated = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  `const runId = process.env.QA_REPRO_RUN_ID;
  await page.goto("/workflows/adc8eadd-926c-4983-b5cc-7d699e779795");
  const bug = page.getByRole("button", { name: /Scheduled run · Jul 23, 2026, 8:27 PM/ });`
));
assert.deepEqual(superficiallyIsolated.warnings.map(({ ruleId }) => ruleId), [
  "shared-workflow-fixture",
  "hardcoded-date"
]);

const guardedLiteralOutcome = validateReproScript(valid.replace(
  'if (await bug.isVisible()) {',
  `await expect(bug.or(healthy).first()).toBeVisible();
  if (await bug.isVisible()) {`
));
assert.equal(guardedLiteralOutcome.errors.some(({ ruleId }) => ruleId === "unguarded-reproduced-outcome"), false);

const absenceOnlyHealthy = validateReproScript(valid.replace(
  `if (await bug.isVisible()) {
    writeFileSync(resultPath, JSON.stringify({ outcome: "reproduced" }));
  } else if (await healthy.isVisible()) {
    writeFileSync(resultPath, JSON.stringify({ outcome: "not_reproduced" }));
  }`,
  'writeFileSync(resultPath, JSON.stringify({ outcome: await bug.isVisible() ? "reproduced" : "not_reproduced" }));'
));
assert.ok(absenceOnlyHealthy.errors.some(({ ruleId }) => ruleId === "absence-only-healthy-outcome"));

const classifiedInconclusive = validateReproScript(`${valid}
function classify() {
  finish("inconclusive", "selector_drift: The expected field is no longer present.");
}`);
assert.equal(classifiedInconclusive.errors.some(({ ruleId }) => ruleId === "unclassified-inconclusive"), false);

const unclassifiedInconclusive = validateReproScript(`${valid}
function classify() {
  finish("inconclusive", "Could not verify the settled state.");
}`);
assert.ok(unclassifiedInconclusive.errors.some(({ ruleId }) => ruleId === "unclassified-inconclusive"));

const aggregateText = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  `const table = page.getByRole("table");
  await expect(table).toContainText(/Healthy/);
  const bug = page.getByText("Bug");`
));
assert.ok(aggregateText.warnings.some(({ ruleId }) => ruleId === "aggregate-text-outcome"));

const opaquePredicate = validateReproScript(valid.replace(
  "await expect(terminal).toBeVisible();",
  "await expect.poll(async () => (await bug.count()) > 0 || (await healthy.count()) > 0).toBe(true);"
));
assert.ok(opaquePredicate.warnings.some(({ ruleId }) => ruleId === "opaque-terminal-predicate"));

const immediateCountOutcome = validateReproScript(valid.replace(
  "if (await bug.isVisible()) {",
  "if ((await bug. count()) > 0) {"
));
assert.ok(immediateCountOutcome.errors.some(({ ruleId }) => ruleId === "nonwaiting-locator-count"));

const commentedCount = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  `const buttonCount = await page.getByRole("button"). /* exact target */ count();
  void buttonCount;
  const bug = page.getByText("Bug");`
));
assert.ok(commentedCount.errors.some(({ ruleId }) => ruleId === "nonwaiting-locator-count"));

for (const countAssertion of [
  ".toHaveCount(0)",
  ".toHaveCount(-0)",
  ".toHaveCount(+0)",
  ".toHaveCount(0.0)",
  ".toHaveCount(0e0)",
  ".toHaveCount(0x0)",
  ".toHaveCount(expectedCount)"
]) {
  const terminalCountAssertion = validateReproScript(valid.replace(
    'const bug = page.getByText("Bug");',
    `const expectedCount = 0;
  await page.getByRole("button", { name: "Check" }).click();
  const missing = page.locator("iframe[title=wrong]");
  await expect(missing)${countAssertion};
  const bug = page.getByText("Bug");`
  ));
  assert.ok(terminalCountAssertion.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"));
}

const setupCountAssertion = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  'const missing = page.locator("iframe[title=wrong]");\n  await expect(missing).toHaveCount(0);\n  await page.getByRole("button", { name: "Check" }).click();\n  const bug = page.getByText("Bug");'
));
assert.ok(setupCountAssertion.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"));

const setupDetachedWait = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  'const missing = page.locator("iframe[title=wrong]");\n  await missing.waitFor({ state: "detached" });\n  const bug = page.getByText("Bug");'
));
assert.equal(setupDetachedWait.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"), false);

const cleanupCountAssertion = validateReproScript(valid.replace(
  "  }\n});",
  '  }\n  await expect(page.getByRole("dialog")).toHaveCount(0);\n});'
));
assert.ok(cleanupCountAssertion.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"));

const countText = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  'const bug = page.getByText("Locator.count() is unsupported");'
));
assert.equal(countText.errors.some(({ ruleId }) => ruleId === "nonwaiting-locator-count"), false);

const hardcodedCount = validateReproScript(valid.replace(
  "await expect(terminal).toBeVisible();",
  "await expect(bug).toHaveCount(2);"
));
assert.equal(hardcodedCount.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"), false);
assert.ok(hardcodedCount.warnings.some(({ ruleId }) => ruleId === "hardcoded-displayed-count"));

const guardedLiteralFinish = validateReproScript(valid.replace(
  `if (await bug.isVisible()) {
    writeFileSync(resultPath, JSON.stringify({ outcome: "reproduced" }));
  } else if (await healthy.isVisible()) {
    writeFileSync(resultPath, JSON.stringify({ outcome: "not_reproduced" }));
  }`,
  `if (await bug.isVisible()) finish("reproduced");
  else if (await healthy.isVisible()) finish("not_reproduced");`
));
assert.equal(guardedLiteralFinish.errors.some(({ ruleId }) => ruleId === "unguarded-reproduced-outcome"), false);

const lowQuality = validateReproScript(`${valid}
async function badOutcome(page: any) {
  const symptom = page.getByText("Bug");
  if (!(await symptom.isVisible({ timeout: 15_000 }))) return;
  const pageText = await page.locator("body").innerText();
  if (pageText.includes("Healthy")) finish("not_reproduced");
  finish("reproduced");
}`);
assert.deepEqual(lowQuality.errors.slice(-3).map(({ ruleId }) => ruleId), [
  "ignored-state-query-timeout",
  "whole-page-outcome-sampling",
  "unguarded-reproduced-outcome"
]);

const immediateSample = validateReproScript(valid.replace(
  "await expect(terminal).toBeVisible();",
  "if (!(await bug.isVisible())) return;"
));
assert.ok(immediateSample.errors.some(({ ruleId }) => ruleId === "nonwaiting-state-query-before-ready"));

const exactCopyGate = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  `await page.getByRole("textbox", { name: "Search" }).fill("missing");
  const noResults = page.getByText("No views found", { exact: true });
  await expect(noResults).toBeVisible();
  const bug = page.getByText("Bug");`
));
assert.ok(exactCopyGate.errors.some(({ ruleId, line }) =>
  ruleId === "exact-copy-terminal-gate" && line === 7
));

const malformed = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  'const bug = page.getByText("Bug")\\n  .first();'
));
assert.ok(malformed.errors.some(({ ruleId, message }) =>
  ruleId === "escaped-line-break" && /real newline/.test(message)
));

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
