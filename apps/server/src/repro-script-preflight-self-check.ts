import { strict as assert } from "node:assert";
import { reproStepNumbers, validateReproScript } from "./repro-script-preflight.js";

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
assert.deepEqual(reproStepNumbers('const fake = `await test.step("Repro 1",`;'), []);
assert.deepEqual(reproStepNumbers('const fake = /await test.step("Repro 1",)/;'), []);
const declarationsBeforeRegex = [
  "class Helper {}",
  "interface Helper {}",
  "class Helper extends (class { static options = { option: true }; }) {}",
  "interface Helper<T extends { value: string }> { item: T }",
  "interface Helper<T extends () => { value: string }> { item: T }",
  'function helper(): { value: string } { return { value: "x" }; }'
];
for (const declaration of declarationsBeforeRegex) {
  assert.deepEqual(reproStepNumbers(`${declaration}\n/await test.step("Repro 1",)/.test("marker");`), []);
}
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

for (const countExpression of [
  'page.getByRole("button"). /* exact target */ count(/* no arguments */)',
  'page.getByRole("button")["count"]()'
]) {
  const disguisedCount = validateReproScript(valid.replace(
    'const bug = page.getByText("Bug");',
    `const buttonCount = await ${countExpression};\n  void buttonCount;\n  const bug = page.getByText("Bug");`
  ));
  assert.ok(disguisedCount.errors.some(({ ruleId }) => ruleId === "nonwaiting-locator-count"));
}

for (const countAssertion of [
  ".toHaveCount(0)",
  ".toHaveCount(-0)",
  ".toHaveCount(+0)",
  ".toHaveCount(0.0)",
  ".toHaveCount(0e0)",
  ".toHaveCount(0x0)",
  '["toHaveCount"](expectedCount)'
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

const setupCountSource = valid.replace(
  'const bug = page.getByText("Bug");',
  `await test.step("Setup", async () => {
    await expect(page.locator("iframe[title=wrong]")).toHaveCount(0);
  });
  await test.step("Repro 1", async () => {
    await page.getByRole("button", { name: "Check" }).click();
  });
  const bug = page.getByText("Bug");`
);
const setupCountAssertion = validateReproScript(setupCountSource);
assert.equal(setupCountAssertion.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"), false);

const setupOutcomeGate = validateReproScript(setupCountSource.replace(
  '    await expect(page.locator("iframe[title=wrong]")).toHaveCount(0);',
  `    await expect(page.locator("iframe[title=wrong]")).toHaveCount(0);
    writeFileSync(resultPath, JSON.stringify({ outcome: "not_reproduced" }));`
));
assert.ok(setupOutcomeGate.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"));

const earlySetupOutcomeGate = validateReproScript(setupCountSource.replace(
  '    await expect(page.locator("iframe[title=wrong]")).toHaveCount(0);',
  `    writeFileSync(resultPath, JSON.stringify({ outcome: "not_reproduced" }));
    await expect(page.locator("iframe[title=wrong]")).toHaveCount(0);`
));
assert.ok(earlySetupOutcomeGate.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"));

for (const nonexecutingSetupCount of [
  '    expect(page.locator("iframe[title=wrong]")).toHaveCount(0);',
  '    false && await expect(page.locator("iframe[title=wrong]")).toHaveCount(0);'
]) {
  const invalidSetupCount = validateReproScript(setupCountSource.replace(
    '    await expect(page.locator("iframe[title=wrong]")).toHaveCount(0);',
    nonexecutingSetupCount
  ));
  assert.ok(invalidSetupCount.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"));
}

const unscopedCountBeforeAction = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  'await expect(page.locator("iframe[title=wrong]")).toHaveCount(0);\n  await page.getByRole("button", { name: "Check" }).click();\n  const bug = page.getByText("Bug");'
));
assert.ok(unscopedCountBeforeAction.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"));

const helperCountAfterRepro = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  `async function requireBugAbsent() {
    await expect(page.locator("iframe[title=wrong]")).toHaveCount(0);
  }
  await test.step("Repro 1", async () => {
    await page.getByRole("button", { name: "Check" }).click();
  });
  await requireBugAbsent();
  const bug = page.getByText("Bug");`
));
assert.ok(helperCountAfterRepro.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"));

const deferredSetupCountAfterRepro = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  `let runLateCount;
  await test.step("Setup", async () => {
    runLateCount = async () => {
      await expect(page.locator("iframe[title=wrong]")).toHaveCount(0);
    };
  });
  await test.step("Repro 1", async () => {
    await page.getByRole("button", { name: "Check" }).click();
  });
  await runLateCount();
  const bug = page.getByText("Bug");`
));
assert.ok(deferredSetupCountAfterRepro.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"));

const conciseDeferredSetupCountAfterRepro = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  `let runLateCount;
  await test.step("Setup", async () => {
    runLateCount = async () => await expect(page.locator("iframe[title=wrong]")).toHaveCount(0);
  });
  await test.step("Repro 1", async () => {
    await page.getByRole("button", { name: "Check" }).click();
  });
  await runLateCount();
  const bug = page.getByText("Bug");`
));
assert.ok(conciseDeferredSetupCountAfterRepro.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"));

for (const lateSetupHelper of [
  `async function runLateSetup() {
    await test.step("Setup", async () => {
      await expect(page.locator("iframe[title=wrong]")).toHaveCount(0);
    });
  }`,
  `const runLateSetup = async () => await test.step("Setup", async () => {
    await expect(page.locator("iframe[title=wrong]")).toHaveCount(0);
  });`
]) {
  const wrappedSetupCountAfterRepro = validateReproScript(valid.replace(
    'const bug = page.getByText("Bug");',
    `${lateSetupHelper}
  await test.step("Repro 1", async () => {
    await page.getByRole("button", { name: "Check" }).click();
  });
  await runLateSetup();
  const bug = page.getByText("Bug");`
  ));
  assert.ok(wrappedSetupCountAfterRepro.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"));
}

const cleanupCountSource = valid.replace(
  "  if (await bug.isVisible()) {",
  `  try {
    // Outcome reporting intentionally follows cleanup.
  } finally {
    await test.step("Cleanup", async () => {
      await expect(page.getByRole("dialog")).toHaveCount(0);
    });
  }
  if (await bug.isVisible()) {`
);
const cleanupCountAssertion = validateReproScript(cleanupCountSource);
assert.equal(cleanupCountAssertion.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"), false);

const cleanupOutcomeGate = validateReproScript(cleanupCountSource.replace(
  '      await expect(page.getByRole("dialog")).toHaveCount(0);',
  `      await expect(page.getByRole("dialog")).toHaveCount(0);
      writeFileSync(resultPath, JSON.stringify({ outcome: "not_reproduced" }));`
));
assert.ok(cleanupOutcomeGate.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"));

for (const unusedViewportProof of [
  `async function unusedViewportProof() {
    await expect(terminal).toBeInViewport({ ratio: 1 });
  }`,
  `const unusedViewportProof = async () => {
    await expect(terminal).toBeInViewport({ ratio: 1 });
  };`,
  "const unusedViewportProof = async () => await expect(terminal).toBeInViewport({ ratio: 1 });",
  `await test.step("Repro 1", async () => {
    const unusedViewportProof = async () => {
      await expect(terminal).toBeInViewport({ ratio: 1 });
    };
  });`,
  `class ProofHelper {
    async unusedViewportProof() {
      await expect(terminal).toBeInViewport({ ratio: 1 });
    }
  }`,
  `class TypedProofHelper {
    async unusedViewportProof(): Promise<void> {
      await expect(terminal).toBeInViewport({ ratio: 1 });
    }
  }`,
  `const proofHelper = {
    async unusedViewportProof() {
      await expect(terminal).toBeInViewport({ ratio: 1 });
    }
  };`,
  `const typedProofHelper = {
    async unusedViewportProof(): Promise<void> {
      await expect(terminal).toBeInViewport({ ratio: 1 });
    }
  };`,
  `const unusedViewportProof = async () =>
    await test.step("Repro 1", async () =>
      await expect(terminal).toBeInViewport({ ratio: 1 }));`
]) {
  const unusedCleanupProof = validateReproScript(cleanupCountSource.replace(
    "  await expect(terminal).toBeInViewport({ ratio: 1 });",
    `  ${unusedViewportProof}`
  ));
  assert.ok(unusedCleanupProof.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"));
}

const unawaitedCleanupProof = validateReproScript(cleanupCountSource.replace(
  "  await expect(terminal).toBeInViewport({ ratio: 1 });",
  "  expect(terminal).toBeInViewport({ ratio: 1 });"
));
assert.ok(unawaitedCleanupProof.errors.some(({ ruleId }) => ruleId === "missing-terminal-viewport-proof"));
assert.ok(unawaitedCleanupProof.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"));

const unrelatedAwaitCleanupProof = validateReproScript(cleanupCountSource.replace(
  "  await expect(terminal).toBeInViewport({ ratio: 1 });",
  "  await expect(terminal).toBeVisible(), expect(terminal).toBeInViewport({ ratio: 1 });"
));
assert.ok(unrelatedAwaitCleanupProof.errors.some(({ ruleId }) => ruleId === "missing-terminal-viewport-proof"));
assert.ok(unrelatedAwaitCleanupProof.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"));

const conditionalCleanupProof = validateReproScript(cleanupCountSource.replace(
  "  await expect(terminal).toBeInViewport({ ratio: 1 });",
  `  if (false) {
    await expect(terminal).toBeInViewport({ ratio: 1 });
  }`
));
assert.ok(conditionalCleanupProof.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"));

const shortCircuitedCleanupProof = validateReproScript(cleanupCountSource.replace(
  "  await expect(terminal).toBeInViewport({ ratio: 1 });",
  "  false && await expect(terminal).toBeInViewport({ ratio: 1 });"
));
assert.ok(shortCircuitedCleanupProof.errors.some(({ ruleId }) => ruleId === "missing-terminal-viewport-proof"));
assert.ok(shortCircuitedCleanupProof.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"));

const stringTokenCleanupProof = validateReproScript(cleanupCountSource.replace(
  "  await expect(terminal).toBeInViewport({ ratio: 1 });",
  '  await expect(page.getByText("=> expect(")) .toBeInViewport({ ratio: 1 });'
));
assert.equal(stringTokenCleanupProof.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"), false);

const awaitedReproViewportProof = validateReproScript(cleanupCountSource.replace(
  "  await expect(terminal).toBeInViewport({ ratio: 1 });",
  `  await test.step("Repro 1", async () => {
    await expect(terminal).toBeInViewport({ ratio: 1 });
  });`
));
assert.equal(awaitedReproViewportProof.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"), false);

const bareFinallyCountAssertion = validateReproScript(valid.replace(
  "  if (await bug.isVisible()) {",
  `  try {
    // no-op
  } finally {
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }
  if (await bug.isVisible()) {`
));
assert.ok(bareFinallyCountAssertion.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"));

const prematureCleanupCountAssertion = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  `await test.step("Repro 1", async () => {
    await page.getByRole("button", { name: "Check" }).click();
  });
  try {
    // no-op
  } finally {
    await test.step("Cleanup", async () => {
      await expect(page.getByRole("dialog")).toHaveCount(0);
    });
  }
  const bug = page.getByText("Bug");`
));
assert.ok(prematureCleanupCountAssertion.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"));

const variableOutcomeCountAssertion = validateReproScript(valid
  .replace(
    'const bug = page.getByText("Bug");',
    'await expect(page.locator("iframe[title=wrong]")).toHaveCount(0);\n  const bug = page.getByText("Bug");'
  )
  .replace(
    `if (await bug.isVisible()) {
    writeFileSync(resultPath, JSON.stringify({ outcome: "reproduced" }));
  } else if (await healthy.isVisible()) {
    writeFileSync(resultPath, JSON.stringify({ outcome: "not_reproduced" }));
  }`,
    `let outcome = "reproduced";
  if (await healthy.isVisible()) outcome = "not_reproduced";
  writeFileSync(resultPath, JSON.stringify({ outcome }));`
  ));
assert.ok(variableOutcomeCountAssertion.errors.some(({ ruleId }) => ruleId === "absence-only-count-assertion"));

const interpolatedCount = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  'const countText = `${await page.getByRole("button").count()}`;\n  void countText;\n  const bug = page.getByText("Bug");'
));
assert.ok(interpolatedCount.errors.some(({ ruleId }) => ruleId === "nonwaiting-locator-count"));

const countText = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  'const bug = page.getByText("Locator.count() is unsupported");'
));
assert.equal(countText.errors.some(({ ruleId }) => ruleId === "nonwaiting-locator-count"), false);

const regexThenCount = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  `const ready = page.getByText(/It's ready/);
  void ready;
  const buttonCount = await page.getByRole("button").count();
  void buttonCount;
  const bug = page.getByText("Bug");`
));
assert.ok(regexThenCount.errors.some(({ ruleId }) => ruleId === "nonwaiting-locator-count"));

const regexCountText = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  'const bug = page.getByText(/Locator.count()/);'
));
assert.equal(regexCountText.errors.some(({ ruleId }) => ruleId === "nonwaiting-locator-count"), false);

const commentedRegexText = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  'const bug = page.getByText(/* exact */ /Locator.count()/);'
));
assert.equal(commentedRegexText.errors.some(({ ruleId }) => ruleId === "nonwaiting-locator-count"), false);

const postfixCount = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  'const ratio = numerator! / (await page.getByRole("button").count()) / denominator;\n  void ratio;\n  const bug = page.getByText("Bug");'
));
assert.ok(postfixCount.errors.some(({ ruleId }) => ruleId === "nonwaiting-locator-count"));

for (const operator of ["++", "--"]) {
  const incrementCount = validateReproScript(valid.replace(
    'const bug = page.getByText("Bug");',
    `const ratio = numerator${operator} / (await page.getByRole("button").count()) / denominator;
  void ratio;
  const bug = page.getByText("Bug");`
  ));
  assert.ok(incrementCount.errors.some(({ ruleId }) => ruleId === "nonwaiting-locator-count"));
}

const negatedRegexText = validateReproScript(`${valid}
function helper(text: string) { return !/Locator.count()/.test(text); }
void helper;`);
assert.equal(negatedRegexText.errors.some(({ ruleId }) => ruleId === "nonwaiting-locator-count"), false);

const controlledRegexText = validateReproScript(`${valid}
if (true) /Locator.count()/.test("Locator.count()");`);
assert.equal(controlledRegexText.errors.some(({ ruleId }) => ruleId === "nonwaiting-locator-count"), false);

const bracedControlledRegexText = validateReproScript(`${valid}
if (true) {} /Locator.count()/.test("Locator.count()");`);
assert.equal(bracedControlledRegexText.errors.some(({ ruleId }) => ruleId === "nonwaiting-locator-count"), false);

const functionBlockRegexText = validateReproScript(`${valid}
async function helper(): Promise<void> {} /Locator.count()/.test("Locator.count()");`);
assert.equal(functionBlockRegexText.errors.some(({ ruleId }) => ruleId === "nonwaiting-locator-count"), false);

const asiFunctionBlockRegexText = validateReproScript(`${valid}
Promise.resolve()
function helper() {}
/Locator.count()/.test("Locator.count()");`);
assert.equal(asiFunctionBlockRegexText.errors.some(({ ruleId }) => ruleId === "nonwaiting-locator-count"), false);

for (const declaration of declarationsBeforeRegex) {
  const declarationBlockRegexText = validateReproScript(`${valid}
${declaration}
/Locator.count()/.test("Locator.count()");`);
  assert.equal(declarationBlockRegexText.errors.some(({ ruleId }) => ruleId === "nonwaiting-locator-count"), false);
}

const functionExpressionDivisionCount = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  'const ratio = function () {} / (await page.getByRole("button").count()) / denominator;\n  void ratio;\n  const bug = page.getByText("Bug");'
));
assert.ok(functionExpressionDivisionCount.errors.some(({ ruleId }) => ruleId === "nonwaiting-locator-count"));

const classExpressionDivisionCount = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  'const ratio = class {} / (await page.getByRole("button").count()) / denominator;\n  void ratio;\n  const bug = page.getByText("Bug");'
));
assert.ok(classExpressionDivisionCount.errors.some(({ ruleId }) => ruleId === "nonwaiting-locator-count"));

const objectDivisionCount = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  'const ratio = {} / (await page.getByRole("button").count()) / denominator;\n  void ratio;\n  const bug = page.getByText("Bug");'
));
assert.ok(objectDivisionCount.errors.some(({ ruleId }) => ruleId === "nonwaiting-locator-count"));

const keywordPropertyCount = validateReproScript(valid.replace(
  'const bug = page.getByText("Bug");',
  'const ratio = object.return / (await page.getByRole("button").count()) / denominator;\n  void ratio;\n  const bug = page.getByText("Bug");'
));
assert.ok(keywordPropertyCount.errors.some(({ ruleId }) => ruleId === "nonwaiting-locator-count"));

let nestedTemplate = '"value"';
for (let depth = 0; depth < 66; depth += 1) nestedTemplate = "`${" + nestedTemplate + "}`";
const excessiveNesting = validateReproScript(`${valid}\nconst nested = ${nestedTemplate};\nvoid nested;`);
assert.ok(excessiveNesting.errors.some(({ ruleId }) => ruleId === "source-nesting-too-deep"));

const hardcodedCount = validateReproScript(valid.replace(
  "await expect(terminal).toBeVisible();",
  "await expect(bug).toHaveCount(2);"
));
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
