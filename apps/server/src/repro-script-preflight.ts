export type ReproScriptIssue = {
  severity: "error" | "warning";
  ruleId: string;
  line: number;
  message: string;
};

export type ReproScriptPreflight = {
  accepted: boolean;
  errors: ReproScriptIssue[];
  warnings: ReproScriptIssue[];
};

const allowedImports = new Set(["@playwright/test"]);

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function reproStepNumbers(source: string) {
  const scannable = maskComments(source);
  return [...scannable.matchAll(/\bawait\s+test\s*\.\s*step\s*\(\s*(["'`])Repro ([1-9]\d*)\1\s*,/g)]
    .map((match) => ({ number: Number(match[2]), index: match.index ?? 0 }));
}

export function validateReproScript(source: string, expectedReproStepCount?: number): ReproScriptPreflight {
  const issues: ReproScriptIssue[] = [];
  const scannable = maskComments(source);
  const structure = maskComments(source, true);
  const textLocatorNames = new Set(
    [...scannable.matchAll(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;]{0,1000}\.getByText\s*\([^;]{0,1000};/g)]
      .map((match) => match[1])
  );
  const aggregateTextLocatorNames = new Set(
    [...scannable.matchAll(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;]{0,1000}(?:getByRole\s*\(\s*["'](?:dialog|grid|list|main|region|rowgroup|table)["']|locator\s*\(\s*["'](?:body|main|table)["'])[^;]{0,1000};/g)]
      .map((match) => match[1])
  );
  const formControlLocators = [...scannable.matchAll(
    /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;]{0,1000}?\.getByRole\s*\(\s*["'](checkbox|radio|switch)["']/g
  )].map((match) => ({ name: match[1], role: match[2], index: match.index }));
  const terminalRaces = [...structure.matchAll(
    /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]{0,2000}\.or\s*\([^;]{0,2000});/g
  )].map((match) => ({ name: match[1], expression: match[2] }));
  const viewportEvidenceRaceNames = new Set(
    [...structure.matchAll(/\bexpect\s*\(\s*([A-Za-z_$][\w$]*)\s*\)\s*\.\s*toBeInViewport\s*\(/g)]
      .map((match) => match[1])
  );
  const add = (
    severity: ReproScriptIssue["severity"],
    ruleId: string,
    index: number,
    message: string
  ) => issues.push({ severity, ruleId, line: lineAt(source, index), message });

  for (const match of structure.matchAll(/\\[nr][ \t]+(?=\.)/g)) {
    add(
      "error",
      "escaped-line-break",
      match.index,
      "A literal escaped line break appears between statements; replace it with a real newline."
    );
  }

  if (!/\bQA_REPRO_RESULT_PATH\b/.test(scannable)) {
    add("error", "missing-result-path", 0, "Read QA_REPRO_RESULT_PATH and write the final JSON outcome there.");
  }
  for (const finallyBlock of structure.matchAll(/\bfinally\s*\{/g)) {
    const openingBrace = finallyBlock.index + finallyBlock[0].lastIndexOf("{");
    const closingBrace = matchingDelimiterIndex(structure, openingBrace, "{", "}");
    const finallyBodyStart = openingBrace + 1;
    const cleanupCall = structure.slice(finallyBodyStart, closingBrace)
      .match(/^\s*await\s+test\s*\.\s*step\s*\(/);
    const openingParenthesis = cleanupCall
      ? finallyBodyStart + cleanupCall[0].lastIndexOf("(")
      : -1;
    const closingParenthesis = matchingDelimiterIndex(structure, openingParenthesis, "(", ")");
    const cleanupHeader = scannable.slice(openingParenthesis + 1, closingParenthesis)
      .match(/^\s*(["'`])Cleanup\1\s*,\s*async\s*\(\s*\)\s*=>\s*\{/);
    const callbackBrace = cleanupHeader
      ? openingParenthesis + 1 + cleanupHeader[0].lastIndexOf("{")
      : -1;
    const callbackClosingBrace = matchingDelimiterIndex(structure, callbackBrace, "{", "}");
    const wrapsFinally = openingParenthesis >= 0
      && closingParenthesis < closingBrace
      && callbackClosingBrace < closingParenthesis
      && /^\s*$/.test(structure.slice(callbackClosingBrace + 1, closingParenthesis))
      && /^\s*;?\s*$/.test(structure.slice(closingParenthesis + 1, closingBrace));
    if (!wrapsFinally) {
      add(
        "error",
        "missing-cleanup-step",
        finallyBlock.index,
        'Wrap teardown in literal await test.step("Cleanup", async () => { ... }) inside finally so it is excluded from the retained video.'
      );
    }
  }
  const markers = reproStepNumbers(source);
  if (expectedReproStepCount !== undefined) {
    if (markers.length !== expectedReproStepCount) {
      add(
        "error",
        "repro-step-count",
        markers.at(-1)?.index ?? 0,
        `Expected ${expectedReproStepCount} literal await test.step("Repro N", ...) marker${expectedReproStepCount === 1 ? "" : "s"} to match reproSteps, but found ${markers.length}.`
      );
    }
    const invalidMarker = markers.find((marker, index) => marker.number !== index + 1);
    if (invalidMarker) {
      add(
        "error",
        "repro-step-order",
        invalidMarker.index,
        `Repro step markers must be sequential from Repro 1; expected Repro ${markers.indexOf(invalidMarker) + 1} but found Repro ${invalidMarker.number}.`
      );
    }
    const lastMarkerIndex = markers.at(-1)?.index;
    if (lastMarkerIndex !== undefined) {
      const prematureOutcome = [
        ...scannable.matchAll(/\b(?:finish|reportOutcome|writeResult|setOutcome)\s*\(\s*["'](?:reproduced|not_reproduced)["']/g),
        ...scannable.matchAll(/\boutcome\s*:\s*["'](?:reproduced|not_reproduced)["']/g)
      ].find((match) => (match.index ?? 0) < lastMarkerIndex);
      if (prematureOutcome) {
        add(
          "error",
          "premature-conclusive-outcome",
          prematureOutcome.index,
          "Write conclusive outcomes only after every Repro N block so both terminal paths execute the complete submitted sequence."
        );
      }
    }
  }
  for (const outcome of ["reproduced", "not_reproduced"]) {
    if (!new RegExp(`\\b${outcome}\\b`).test(scannable)) {
      add("error", `missing-${outcome.replace("_", "-")}`, 0, `Define the ${outcome} terminal outcome.`);
    }
  }
  if (["reproduced", "not_reproduced"].every((outcome) => new RegExp(`\\b${outcome}\\b`).test(scannable)) &&
      !/\.or\s*\(/.test(structure)) {
    add(
      "error",
      "missing-terminal-locator-race",
      0,
      "Wait on one explicit bug.or(healthy) locator race before selecting a conclusive outcome."
    );
  }
  if (["reproduced", "not_reproduced"].every((outcome) => new RegExp(`\\b${outcome}\\b`).test(scannable)) &&
      !/\.toBeInViewport\s*\(\s*\{[^}]*\bratio\s*:\s*1(?:\.0+)?\s*(?:,[^}]*)?\}\s*\)/.test(structure)) {
    add(
      "error",
      "missing-terminal-viewport-proof",
      0,
      "Ensure the rendered evidence locator that proves the selected terminal outcome is in view and assert expect(evidence).toBeInViewport({ ratio: 1 }) before writing a conclusive outcome."
    );
  }
  for (const match of scannable.matchAll(/\bfailed_to_run\b/g)) {
    add(
      "error",
      "runner-owned-outcome",
      match.index,
      "failed_to_run is runner-owned; use inconclusive when the script cannot verify setup, final state, or cleanup."
    );
  }

  for (const match of scannable.matchAll(/^[ \t]*(?:import|export)\s+(?:[^'";]+?\s+from\s+)?["']([^"']+)["']/gm)) {
    const specifier = match[1];
    if (!allowedImports.has(specifier) && !specifier.startsWith("node:")) {
      add(
        "error",
        "unsupported-import",
        match.index,
        `Import ${JSON.stringify(specifier)} is unavailable to a self-contained repro; use @playwright/test or a node: built-in.`
      );
    }
  }
  for (const match of scannable.matchAll(/\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    const specifier = match[1];
    if (!allowedImports.has(specifier) && !specifier.startsWith("node:")) {
      add(
        "error",
        "unsupported-import",
        match.index,
        `Import ${JSON.stringify(specifier)} is unavailable to a self-contained repro; use @playwright/test or a node: built-in.`
      );
    }
  }

  for (const match of scannable.matchAll(/\.waitForTimeout\s*\(\s*([^)]*)\)/g)) {
    const expression = match[1].replaceAll("_", "").trim();
    if (/^\d+$/.test(expression) && Number(expression) > 1_000) {
      add(
        "error",
        "presentation-timeout-too-long",
        match.index,
        "waitForTimeout may only be a final readability pause of at most 1000 ms; use a concrete ready or terminal-state assertion instead."
      );
    } else if (!/^\d+$/.test(expression)) {
      add(
        "warning",
        "dynamic-timeout",
        match.index,
        "A dynamic waitForTimeout cannot be verified as a final pause; prefer a concrete ready or terminal-state assertion."
      );
    }
  }

  for (const match of scannable.matchAll(/\.(isVisible|isHidden)\s*\(([^)]*)\)/g)) {
    const prefix = scannable.slice(0, match.index);
    if (/\btimeout\s*:/.test(match[2])) {
      add(
        "error",
        "ignored-state-query-timeout",
        match.index,
        `.${match[1]}() ignores its timeout and returns immediately; use a web-first expect assertion or locator.waitFor() before sampling state.`
      );
    } else if (!hasConcreteWait(prefix)) {
      add(
        "error",
        "nonwaiting-state-query-before-ready",
        match.index,
        `.${match[1]}() returns immediately, but no concrete ready-state wait precedes it; establish readiness with a web-first expect assertion or locator.waitFor().`
      );
    }
  }
  // ponytail: canonical repros use direct Playwright methods; add a real parser only if computed or template access becomes supported.
  for (const match of structure.matchAll(/\.\s*count\s*\(/g)) {
    add(
      "error",
      "nonwaiting-locator-count",
      match.index,
      "Locator.count() returns immediately and is not allowed in canonical repro scripts. Use explicit positive bug-or-healthy terminal locators."
    );
  }
  for (const match of structure.matchAll(/\.\s*toHaveCount\s*\(\s*([^,)]*)/g)) {
    if (/^[1-9](?:_?\d)*$/.test(match[1].trim())) continue;
    add(
      "error",
      "absence-only-count-assertion",
      match.index,
      "toHaveCount requires a positive integer literal in canonical repro scripts; use locator.waitFor({ state: \"detached\" }) for setup or cleanup absence checks, and explicit positive bug-or-healthy terminal locators for outcome evidence."
    );
  }

  for (const match of scannable.matchAll(/\bpage\s*\.\s*(?:locator\s*\(\s*["']body["']\s*\)\s*\.\s*(?:innerText|textContent|allInnerTexts)\s*\(|(?:innerText|textContent)\s*\(\s*["']body["'])/g)) {
    add(
      "error",
      "whole-page-outcome-sampling",
      match.index,
      "Whole-page text can match unrelated persistent copy; scope outcome evidence to the exact field, alert, status, or symptom container."
    );
  }

  for (const match of scannable.matchAll(/\.toContainText\s*\(/g)) {
    const statementStart = [...scannable.slice(0, match.index).matchAll(/\bexpect\s*\(/g)].at(-1)?.index;
    if (statementStart === undefined) continue;
    const statement = scannable.slice(statementStart, match.index);
    const usesAggregateLocator =
      /(?:getByRole\s*\(\s*["'](?:dialog|grid|list|main|region|rowgroup|table)["']|locator\s*\(\s*["'](?:body|main|table)["'])/.test(statement) ||
      [...aggregateTextLocatorNames].some((name) =>
        new RegExp(`\\bexpect\\s*\\(\\s*${escapeRegExp(name)}\\s*\\)`).test(statement)
      );
    if (!usesAggregateLocator) continue;
    add(
      "error",
      "aggregate-text-outcome",
      statementStart,
      "Aggregate container text can concatenate unrelated cells or copy. Assert the exact field, row, cell, alert, or status that distinguishes the bug and healthy states."
    );
  }

  for (const match of scannable.matchAll(/\?\s*["']reproduced["']\s*:\s*["']not_reproduced["']/g)) {
    add(
      "error",
      "absence-only-healthy-outcome",
      match.index,
      "Do not infer not_reproduced only because the bug signal is absent. Select it only after independently verifying a positive visible healthy signal."
    );
  }

  const inconclusiveReasonPattern = /^(?:fixture_changed|selector_drift|no_terminal_state|cleanup_failed):\s+\S/i;
  for (const match of scannable.matchAll(/\b(?:finish|reportOutcome|writeResult|setOutcome)\s*\(\s*["']inconclusive["']\s*,\s*["']([^"']*)["']/g)) {
    if (inconclusiveReasonPattern.test(match[1])) continue;
    add(
      "error",
      "unclassified-inconclusive",
      match.index,
      "Prefix an inconclusive summary with fixture_changed:, selector_drift:, no_terminal_state:, or cleanup_failed: so drift is actionable."
    );
  }
  for (const match of scannable.matchAll(/\boutcome\s*:\s*["']inconclusive["'][\s\S]{0,300}?\bsummary\s*:\s*["']([^"']*)["']/g)) {
    if (inconclusiveReasonPattern.test(match[1])) continue;
    add(
      "error",
      "unclassified-inconclusive",
      match.index,
      "Prefix an inconclusive summary with fixture_changed:, selector_drift:, no_terminal_state:, or cleanup_failed: so drift is actionable."
    );
  }

  for (const match of scannable.matchAll(/\bexpect\s*\.\s*poll\s*\(|\.waitForFunction\s*\(/g)) {
    add(
      "error",
      "opaque-terminal-predicate",
      match.index,
      "A boolean predicate can hide which terminal signal never appeared. Prefer an explicit bug-or-healthy locator race and verify the winning locator."
    );
  }

  for (const match of scannable.matchAll(/\b(?:finish|reportOutcome|writeResult|setOutcome)\s*\(\s*["']reproduced["']/g)) {
    if (isConditionallyGuarded(structure, match.index)) continue;
    add(
      "error",
      "unguarded-reproduced-outcome",
      match.index,
      "A literal reproduced outcome must be guarded by the exact named bug symptom; use inconclusive for ambiguous or merely inconsistent fallback states."
    );
  }

  for (const match of scannable.matchAll(/\.(first|nth)\s*\(/g)) {
    const nearby = scannable.slice(Math.max(0, match.index - 180), match.index);
    if (match[1] === "first" && nearby.includes(".or(")) continue;
    add(
      "warning",
      "list-order-locator",
      match.index,
      `.${match[1]}() can select stale or unrelated shared data; scope the locator to stable identity and behavioral preconditions.`
    );
  }
  for (const locator of formControlLocators) {
    const locatorReference = new RegExp(`(?<![\\w$])${escapeRegExp(locator.name)}(?![\\w$])`);
    const usedAsViewportEvidence = terminalRaces.some((race) =>
      viewportEvidenceRaceNames.has(race.name) && locatorReference.test(race.expression)
    );
    if (!usedAsViewportEvidence) continue;
    add(
      "warning",
      "form-control-terminal-evidence",
      locator.index,
      `A ${locator.role} role locator in the viewport-proven terminal race may resolve to a visually hidden native input in a custom control. Use it to detect state or interact, but prove the outcome with a separate rendered label, row, or status locator.`
    );
  }
  for (const match of scannable.matchAll(/\.toHaveCount\s*\(\s*(\d[\d_]*)/g)) {
    add(
      "warning",
      "hardcoded-displayed-count",
      match.index,
      `Displayed count ${JSON.stringify(match[1])} may drift; use it only when that exact count is the named symptom, otherwise derive the expected state at runtime.`
    );
  }

  for (const match of scannable.matchAll(/(["'`])([^"'`\n]*\b[A-Z][A-Z0-9]{2,}(?:_[A-Z0-9]{2,})+\b[^"'`\n]*)\1/g)) {
    const marker = match[2].match(/\b[A-Z][A-Z0-9]{2,}(?:_[A-Z0-9]{2,})+\b/)?.[0];
    add(
      "warning",
      "synthetic-input-marker",
      match.index,
      `Sentinel-style token ${JSON.stringify(marker)} can make recorded product input unrealistic. Use a fixed natural value for user-visible test data; deterministic assertions do not require QA markers. Ignore only when the exact token is the named symptom.`
    );
  }

  for (const match of scannable.matchAll(/\.getByPlaceholder\s*\(/g)) {
    add(
      "warning",
      "placeholder-locator",
      match.index,
      "Placeholder copy commonly changes during form redesigns; prefer a field label or stable data-testid."
    );
  }
  for (const match of scannable.matchAll(/\bname\s*:\s*\/\^([^/\n]{48,})\$\/[a-z]*/g)) {
    add(
      "warning",
      "generated-accessible-name",
      match.index,
      "A long exact accessible-name regex can couple the repro to generated card or row copy; scope stable roles and assert independent fields instead."
    );
  }
  for (const match of scannable.matchAll(/(?:\bname\s*:\s*|\.getByText\s*\(\s*)["']([^"'\n]{48,})["']/g)) {
    add(
      "warning",
      "generated-visible-copy",
      match.index,
      "Long exact visible copy can drift when generated cards, recommendations, or saved results change. Treat quoted generated values as examples unless the exact value is the defect; express the outcome as a runtime, value-agnostic invariant."
    );
  }
  for (const match of scannable.matchAll(/\bwaitUntil\s*:\s*["']domcontentloaded["']/g)) {
    add(
      "warning",
      "domcontentloaded-readiness",
      match.index,
      "domcontentloaded does not prove that a client-rendered workflow is ready; follow navigation with a functional ready-state assertion."
    );
  }
  for (const match of scannable.matchAll(/\.toBeVisible\s*\(/g)) {
    const priorExpects = [...scannable.slice(0, match.index).matchAll(/\bexpect\s*\(/g)];
    const statementStart = priorExpects.at(-1)?.index;
    if (statementStart === undefined) continue;
    const statement = scannable.slice(statementStart, match.index);
    const prior = scannable.slice(0, statementStart);
    const lastInteraction = [...prior.matchAll(/\.(?:click|dblclick|fill|press|selectOption|check|uncheck|setInputFiles|dragTo)\s*\(/g)].at(-1);
    const lastNavigation = [...prior.matchAll(/\.(?:goto|reload)\s*\(/g)].at(-1);
    const stateSpecificTextGate =
      /\bexpect\s*\([\s\S]*\.getByText\s*\([\s\S]*\)\s*\)\s*$/.test(statement) ||
      [...textLocatorNames].some((name) =>
        new RegExp(`\\bexpect\\s*\\(\\s*${escapeRegExp(name)}\\s*\\)\\s*$`).test(statement)
      );
    if (!stateSpecificTextGate ||
        /\.or\s*\(/.test(statement) ||
        !lastInteraction ||
        (lastNavigation && lastInteraction.index! < lastNavigation.index!)) {
      continue;
    }
    add(
      "error",
      "single-state-text-gate",
      statementStart,
      "Do not require one text state after the repro action before choosing an outcome. Put bug and healthy locators in one terminal race, or wait on a branch-neutral settled marker."
    );
  }
  for (const match of scannable.matchAll(/\/workflows\/[0-9a-f]{8}-[0-9a-f-]{27,}/gi)) {
    const firstMarkerIndex = markers[0]?.index;
    const preconditionRegion = firstMarkerIndex !== undefined && match.index < firstMarkerIndex
      ? scannable.slice(match.index, firstMarkerIndex)
      : "";
    if (!/\bawait\s+expect\s*\(|\.(?:waitFor|waitForURL|waitForLoadState|waitForResponse)\s*\(/.test(preconditionRegion)) {
      add(
        "error",
        "unverified-shared-workflow-fixture",
        match.index,
        "Assert the hard-coded workflow's behavioral preconditions before its first Repro N block."
      );
    }
    const handlesFixtureDrift =
      /\b(?:finish|reportOutcome|writeResult|setOutcome)\s*\(\s*["'`]inconclusive["'`]\s*,\s*["'`]fixture_changed:\s+\S/i.test(scannable) ||
      /\boutcome\s*:\s*["'`]inconclusive["'`][\s\S]{0,300}?\bsummary\s*:\s*["'`]fixture_changed:\s+\S/i.test(scannable);
    if (!handlesFixtureDrift) {
      add(
        "error",
        "unhandled-shared-workflow-drift",
        match.index,
        "Handle a missing or changed hard-coded workflow with an inconclusive fixture_changed: result."
      );
    }
    add(
      "warning",
      "shared-workflow-fixture",
      match.index,
      "A hard-coded workflow can drift between runs; mentioning QA_REPRO_RUN_ID elsewhere does not isolate it. Explicitly establish and restore every mutable precondition."
    );
  }

  for (const match of scannable.matchAll(/[$€£]\s?\d[\d,]*(?:\.\d+)?/g)) {
    add(
      "warning",
      "hardcoded-displayed-value",
      match.index,
      `Displayed value ${JSON.stringify(match[0])} may drift; read it at runtime unless the exact value is the symptom.`
    );
  }
  for (const match of scannable.matchAll(/\b20\d{2}-[01]\d-[0-3]\d\b/g)) {
    add(
      "warning",
      "hardcoded-date",
      match.index,
      `Date ${JSON.stringify(match[0])} may drift; read it at runtime unless the exact date is the symptom.`
    );
  }
  for (const match of scannable.matchAll(/\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+[0-3]?\d,\s+20\d{2}\b/gi)) {
    add(
      "warning",
      "hardcoded-date",
      match.index,
      `Date ${JSON.stringify(match[0])} may drift; read it at runtime unless the exact date is the symptom.`
    );
  }
  for (const match of scannable.matchAll(/\b(?:Date\.now\s*\(|new\s+Date\s*\()/g)) {
    add(
      "warning",
      "wall-clock-state",
      match.index,
      "Wall-clock state makes repros harder to rerun; prefer a descriptive fixture name and product-assigned identity, adding a short run-ID suffix only when unique names are required."
    );
  }
  for (const match of scannable.matchAll(/\.(?:dispatchEvent|\$eval|\$\$eval|evaluate)\s*\(/g)) {
    add(
      "warning",
      "direct-dom-interaction",
      match.index,
      "Direct DOM interaction can bypass Playwright actionability and recorded cursor behavior; prefer locator actions."
    );
  }

  const errors = issues.filter((issue) => issue.severity === "error");
  return {
    accepted: errors.length === 0,
    errors,
    warnings: issues.filter((issue) => issue.severity === "warning")
  };
}

export function reproScriptErrorDetails(result: ReproScriptPreflight) {
  return result.errors.map((issue) => `${issue.ruleId} at line ${issue.line}: ${issue.message}`);
}

function lineAt(source: string, index: number) {
  return source.slice(0, index).split("\n").length;
}

function matchingDelimiterIndex(source: string, openingIndex: number, opening: string, closing: string) {
  if (openingIndex < 0) return source.length;
  let depth = 1;
  for (let index = openingIndex + 1; index < source.length; index += 1) {
    if (source[index] === opening) depth += 1;
    else if (source[index] === closing && --depth === 0) return index;
  }
  return source.length;
}

function hasConcreteWait(prefix: string) {
  const actions = [...prefix.matchAll(/\.(?:goto|reload|click|dblclick|fill|press|selectOption|check|uncheck|setInputFiles|dragTo)\s*\(/g)];
  const sinceLastAction = prefix.slice(actions.at(-1)?.index ?? 0);
  return /\bexpect(?:\s*\.\s*poll)?\s*\(/.test(sinceLastAction)
    || /\.(?:waitFor|waitForURL|waitForLoadState|waitForResponse|waitForFunction)\s*\(/.test(sinceLastAction);
}

function isConditionallyGuarded(structure: string, index: number) {
  // ponytail: rescanning is bounded by the 2 MB upload limit; parse once if that ceiling grows.
  const blocks: boolean[] = [];
  let statementStart = 0;
  let parenthesisDepth = 0;
  for (let cursor = 0; cursor < index; cursor += 1) {
    const character = structure[cursor];
    if (character === "(") parenthesisDepth += 1;
    else if (character === ")") parenthesisDepth = Math.max(0, parenthesisDepth - 1);
    else if (character === "{") {
      const header = structure.slice(statementStart, cursor);
      blocks.push(/\b(?:if|else|switch)\b/.test(header));
      statementStart = cursor + 1;
    } else if (character === "}") {
      blocks.pop();
      statementStart = cursor + 1;
    } else if (character === ";" && parenthesisDepth === 0) {
      statementStart = cursor + 1;
    }
  }
  if (blocks.includes(true)) return true;
  return /\bif\s*\([\s\S]*\)\s*(?:return\s+)?$/.test(structure.slice(statementStart, index));
}

function maskComments(source: string, maskStrings = false) {
  let result = "";
  let quote = "";
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (quote) {
      result += maskStrings && character !== "\n" ? " " : character;
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = "";
      continue;
    }
    if (character === '"' || character === "'" || character === "`") {
      quote = character;
      result += maskStrings ? " " : character;
      continue;
    }
    if (character === "/" && next === "/") {
      while (index < source.length && source[index] !== "\n") {
        result += " ";
        index += 1;
      }
      if (index < source.length) result += "\n";
      continue;
    }
    if (character === "/" && next === "*") {
      result += "  ";
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) {
        result += source[index] === "\n" ? "\n" : " ";
        index += 1;
      }
      if (index < source.length) {
        result += "  ";
        index += 1;
      }
      continue;
    }
    result += character;
  }
  return result;
}
