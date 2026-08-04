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
const terminalViewportProofPattern = /\.toBeInViewport\s*\(\s*\{[^}]*\bratio\s*:\s*1(?:\.0+)?\s*(?:,[^}]*)?\}\s*\)/;

export function reproStepNumbers(source: string) {
  return reproStepMarkers(source, executableCountIndexes(source).awaitTokens)
    .map(({ index, number }) => ({ index, number }));
}

function reproStepMarkers(source: string, awaitTokens: Array<{ blockId: number | null; index: number }>) {
  const scannable = maskComments(source);
  const executableAwaits = new Map(awaitTokens.map((token) => [token.index, token]));
  return [...scannable.matchAll(/\bawait\s+test\s*\.\s*step\s*\(\s*(["'`])Repro ([1-9]\d*)\1\s*,/g)]
    .filter((match) => match.index !== undefined && executableAwaits.has(match.index))
    .map((match) => ({
      blockId: executableAwaits.get(match.index!)?.blockId ?? null,
      number: Number(match[2]),
      index: match.index ?? 0
    }));
}

export function validateReproScript(source: string, expectedReproStepCount?: number): ReproScriptPreflight {
  const issues: ReproScriptIssue[] = [];
  const scannable = maskComments(source);
  const structure = maskComments(source, true);
  const executableCounts = executableCountIndexes(source);
  const reproMarkers = reproStepMarkers(source, executableCounts.awaitTokens);
  const exactTextLocatorNames = new Set(
    [...scannable.matchAll(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;]{0,1000}\.getByText\s*\([^;]{0,1000}\bexact\s*:\s*true[^;]{0,1000};/g)]
      .map((match) => match[1])
  );
  const aggregateTextLocatorNames = new Set(
    [...scannable.matchAll(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;]{0,1000}(?:getByRole\s*\(\s*["'](?:dialog|grid|list|main|region|rowgroup|table)["']|locator\s*\(\s*["'](?:body|main|table)["'])[^;]{0,1000};/g)]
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
  if (expectedReproStepCount !== undefined) {
    if (reproMarkers.length !== expectedReproStepCount) {
      add(
        "error",
        "repro-step-count",
        reproMarkers.at(-1)?.index ?? 0,
        `Expected ${expectedReproStepCount} literal await test.step("Repro N", ...) marker${expectedReproStepCount === 1 ? "" : "s"} to match reproSteps, but found ${reproMarkers.length}.`
      );
    }
    const invalidMarker = reproMarkers.find((marker, index) => marker.number !== index + 1);
    if (invalidMarker) {
      add(
        "error",
        "repro-step-order",
        invalidMarker.index,
        `Repro step markers must be sequential from Repro 1; expected Repro ${reproMarkers.indexOf(invalidMarker) + 1} but found Repro ${invalidMarker.number}.`
      );
    }
  }
  for (const outcome of ["reproduced", "not_reproduced"]) {
    if (!new RegExp(`\\b${outcome}\\b`).test(scannable)) {
      add("error", `missing-${outcome.replace("_", "-")}`, 0, `Define the ${outcome} terminal outcome.`);
    }
  }
  if (["reproduced", "not_reproduced"].every((outcome) => new RegExp(`\\b${outcome}\\b`).test(scannable)) &&
      executableCounts.terminalViewportProofs.length === 0) {
    add(
      "error",
      "missing-terminal-viewport-proof",
      0,
      "Ensure the exact terminal locator is in view and assert expect(locator).toBeInViewport({ ratio: 1 }) before writing a conclusive outcome."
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
  if (executableCounts.nestingExceeded) {
    add("error", "source-nesting-too-deep", 0, "Template interpolation nesting exceeds the deterministic preflight limit.");
  }
  for (const index of executableCounts.indexes) {
    add(
      "error",
      "nonwaiting-locator-count",
      index,
      "Locator.count() returns immediately and is not allowed in canonical repro scripts. Use explicit positive bug-or-healthy terminal locators."
    );
  }
  for (const assertion of executableCounts.countAssertions) {
    const phaseContainsOutcome = assertion.stepContext !== null &&
      /\b(?:not_reproduced|outcome|reproduced)\b/.test(
        scannable.slice(assertion.stepContext.startIndex, assertion.stepContext.endIndex)
      );
    const isSetup = assertion.stepContext?.phase === "setup" && assertion.stepContext.directStatement &&
      reproMarkers[0] !== undefined && assertion.index < reproMarkers[0].index &&
      assertion.stepContext.ownerBlockId === reproMarkers[0].blockId &&
      assertion.executionScopeId === assertion.stepContext.ownerExecutionScopeId &&
      assertion.directlyAwaited && !assertion.deferredConciseArrow && !phaseContainsOutcome;
    const hasTerminalViewportProof = assertion.stepContext !== null &&
      executableCounts.terminalViewportProofs.some((proof) =>
        proof.index < assertion.index &&
        proof.executionScopeId === assertion.stepContext?.ownerExecutionScopeId
      );
    const isCleanup = assertion.stepContext?.phase === "cleanup" && assertion.stepContext.directStatement &&
      assertion.finallyBlockId !== null && assertion.stepContext.ownerBlockId === assertion.finallyBlockId &&
      assertion.executionScopeId === assertion.stepContext.ownerExecutionScopeId &&
      assertion.directlyAwaited && !assertion.deferredConciseArrow &&
      hasTerminalViewportProof && !phaseContainsOutcome;
    if (assertion.positiveInteger || isCleanup || isSetup) continue;
    add(
      "error",
      "absence-only-count-assertion",
      assertion.index,
      "Non-positive or dynamic toHaveCount assertions are allowed only inside a literal Setup step before Repro 1, or inside a literal Cleanup step in finally after terminal viewport proof; those phase steps must not select an outcome. Use explicit positive bug-or-healthy terminal locators for outcome evidence."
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
        new RegExp(`\\bexpect\\s*\\(\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\)`).test(statement)
      );
    if (!usesAggregateLocator) continue;
    add(
      "warning",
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
      "warning",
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
  for (const match of scannable.matchAll(/\.toHaveCount\s*\(\s*(\d[\d_]*)/g)) {
    add(
      "warning",
      "hardcoded-displayed-count",
      match.index,
      `Displayed count ${JSON.stringify(match[1])} may drift; use it only when that exact count is the named symptom, otherwise derive the expected state at runtime.`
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
    const exactTextGate =
      /\bexpect\s*\([\s\S]*\.getByText\s*\([\s\S]*\bexact\s*:\s*true[\s\S]*\)\s*\)\s*$/.test(statement) ||
      [...exactTextLocatorNames].some((name) =>
        new RegExp(`\\bexpect\\s*\\(\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\)\\s*$`).test(statement)
      );
    if (!exactTextGate ||
        /\.or\s*\(/.test(statement) ||
        !lastInteraction ||
        (lastNavigation && lastInteraction.index! < lastNavigation.index!)) {
      continue;
    }
    add(
      "error",
      "exact-copy-terminal-gate",
      statementStart,
      "Do not require exact UI copy after the repro action before choosing an outcome. Put state-specific copy inside the bug-or-healthy terminal race, or wait on a branch-neutral settled marker."
    );
  }
  for (const match of scannable.matchAll(/\/workflows\/[0-9a-f]{8}-[0-9a-f-]{27,}/gi)) {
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

function executableCountIndexes(source: string) {
  // ponytail: keep this streaming lexer bounded for Workers; extend token cases only when repro syntax requires them.
  type StepPhase = "cleanup" | "setup" | null;
  type StepContext = {
    directStatement: boolean;
    endIndex: number;
    ownerBlockId: number | null;
    ownerExecutionScopeId: number | null;
    phase: Exclude<StepPhase, null>;
    startIndex: number;
  };
  const commentsMasked = maskComments(source);
  const structureMasked = maskComments(source, true);
  const awaitTokens: Array<{ blockId: number | null; index: number }> = [];
  const indexes: number[] = [];
  const terminalViewportProofs: Array<{ executionScopeId: number | null; index: number }> = [];
  const countAssertions: Array<{
    deferredConciseArrow: boolean;
    directlyAwaited: boolean;
    executionScopeId: number | null;
    finallyBlockId: number | null;
    index: number;
    positiveInteger: boolean;
    stepContext: StepContext | null;
  }> = [];
  let nestingExceeded = false;
  let nextBlockId = 0;
  const scanQuoted = (start: number, quote: string) => {
    let end = start + 1;
    for (; end < source.length; end += 1) {
      if (source[end] === "\n") return start;
      if (source[end] === quote) break;
      if (source[end] === "\\") end += 1;
    }
    if (end >= source.length) return start;
    return end;
  };
  const skipTrivia = (start: number) => {
    let index = start;
    while (index < source.length) {
      if (/\s/.test(source[index])) index += 1;
      else if (source[index] === "/" && source[index + 1] === "/") {
        index += 2;
        while (index < source.length && source[index] !== "\n") index += 1;
      } else if (source[index] === "/" && source[index + 1] === "*") {
        index += 2;
        while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) index += 1;
        if (index < source.length) index += 2;
      } else break;
    }
    return index;
  };
  const directMethodArgumentStart = (start: number, name: string) => {
    let index = skipTrivia(start + 1);
    if (source.slice(index, index + name.length) !== name || /[\w$]/.test(source[index + name.length] || "")) return -1;
    index = skipTrivia(index + name.length);
    return source[index] === "(" ? skipTrivia(index + 1) : -1;
  };
  const isPositiveIntegerArgument = (start: number) => {
    if (!/[1-9]/.test(source[start] || "")) return false;
    let end = start + 1;
    while (/[\d_]/.test(source[end] || "")) end += 1;
    end = skipTrivia(end);
    return source[end] === "," || source[end] === ")";
  };
  const computedMethodArgumentStart = (start: number, name: string) => {
    let index = skipTrivia(start + 1);
    if (source[index] !== '"' && source[index] !== "'") return -1;
    const end = scanQuoted(index, source[index]);
    if (end <= index || source.slice(index + 1, end) !== name) return -1;
    index = skipTrivia(end + 1);
    if (source[index] !== "]") return -1;
    index = skipTrivia(index + 1);
    return source[index] === "(" ? skipTrivia(index + 1) : -1;
  };
  type PreviousToken = number | "conditionalEnd" | "control" | "declarationPrefix" | "finally" | "functionEnd" | "operand" | "prefix" | "postfix" | "statementEnd" | "try" | null;
  const endsExpression = (token: PreviousToken) => {
    if (token === "operand" || token === "postfix") return true;
    return typeof token === "number" && /[\w$\])}]/.test(source[token]);
  };
  const canStartRegex = (token: PreviousToken) => {
    if (token === null || token === "conditionalEnd" || token === "finally" || token === "prefix" || token === "statementEnd" || token === "try") return true;
    if (token === "control" || token === "declarationPrefix" || token === "functionEnd" || token === "operand" || token === "postfix") return false;
    return "([{=,:;?&|+-*%~<>/".includes(source[token]) || source.slice(token - 1, token + 1) === "=>";
  };
  const regexEnd = (start: number) => {
    let inCharacterClass = false;
    for (let index = start + 1; index < source.length && source[index] !== "\n"; index += 1) {
      if (source[index] === "\\") index += 1;
      else if (source[index] === "[") inCharacterClass = true;
      else if (source[index] === "]") inCharacterClass = false;
      else if (source[index] === "/" && !inCharacterClass) {
        while (/[a-z]/i.test(source[index + 1] || "")) index += 1;
        return index;
      }
    }
    return -1;
  };
  const isDeferredConciseArrow = (statementPrefix: string) => {
    const arrowIndex = statementPrefix.indexOf("=>");
    if (arrowIndex < 0) return false;
    const awaitedStepIndex = statementPrefix.search(/\bawait\s+test\s*\.\s*step\s*\(/);
    return awaitedStepIndex < 0 || arrowIndex < awaitedStepIndex;
  };
  const directlyAwaitsExpect = (statementPrefix: string) => {
    const expectCall = [...statementPrefix.matchAll(/\bexpect\s*\(/g)].at(-1);
    return expectCall?.index !== undefined &&
      /^\s*await\s*$/.test(statementPrefix.slice(0, expectCall.index));
  };
  const statementPrefixAt = (index: number) => structureMasked.slice(Math.max(
    structureMasked.lastIndexOf(";", index),
    structureMasked.lastIndexOf("{", index),
    structureMasked.lastIndexOf("}", index)
  ) + 1, index);
  const awaitedTestStepAtBrace = (index: number) => {
    const prefix = commentsMasked.slice(Math.max(0, index - 300), index);
    return /\bawait\s+test\s*\.\s*step\s*\(\s*(["'`])[^"'`\r\n]+\1\s*,\s*(?:async\s*)?\([^()]*\)\s*=>\s*$/.test(prefix);
  };
  const stepContextAtBrace = (
    index: number,
    ownerBlockId: number | null,
    ownerExecutionScopeId: number | null
  ): StepContext | null => {
    const prefixStart = Math.max(0, index - 300);
    const prefix = commentsMasked.slice(prefixStart, index);
    const match = prefix.match(/\bawait\s+test\s*\.\s*step\s*\(\s*(["'`])(Setup|Cleanup)\1\s*,\s*(?:async\s*)?\([^()]*\)\s*=>\s*$/);
    if (!match || match.index === undefined) return null;
    const awaitIndex = prefixStart + match.index;
    const precedingSource = commentsMasked.slice(0, awaitIndex);
    const precedingStructure = structureMasked.slice(0, awaitIndex);
    const statementBoundary = Math.max(
      precedingStructure.lastIndexOf(";"),
      precedingStructure.lastIndexOf("{"),
      precedingStructure.lastIndexOf("}")
    );
    return {
      directStatement: precedingSource.slice(statementBoundary + 1).trim() === "",
      endIndex: source.length,
      ownerBlockId,
      ownerExecutionScopeId,
      phase: match[2].toLowerCase() as Exclude<StepPhase, null>,
      startIndex: index
    };
  };
  const scanCode = (
    start: number,
    stopAtTemplateBrace = false,
    nesting = 0,
    inheritedBlockId: number | null = null,
    inheritedFinallyBlockId: number | null = null,
    inheritedStepContext: StepContext | null = null,
    inheritedExecutionScopeId: number | null = null
  ): number => {
    if (nesting > 64) {
      nestingExceeded = true;
      return source.length;
    }
    let braceDepth = 0;
    const blockBraces: number[] = [];
    const controlParentheses: boolean[] = [];
    const declarationHeaderBraces: boolean[] = [];
    const executionScopeBraces: Array<number | null> = [];
    const finallyBraces: Array<number | null> = [];
    const functionParentheses: boolean[] = [];
    const functionScopeParentheses: boolean[] = [];
    const statementBraces: boolean[] = [];
    const stepContextBraces: Array<StepContext | null> = [];
    let activeFinallyBlockId = inheritedFinallyBlockId;
    let activeStepContext = inheritedStepContext;
    let activeExecutionScopeId = inheritedExecutionScopeId;
    let currentBlockId = inheritedBlockId;
    let declarationHeaderAngleDepth = 0;
    let declarationHeaderBraceDepth = 0;
    let declarationHeaderBracketDepth = 0;
    let declarationHeaderParenthesisDepth = 0;
    let lineBreakBeforeToken = false;
    let pendingDeclarationBody = false;
    let pendingFunctionBody = false;
    let pendingFunctionDeclaration = false;
    let pendingFunctionReturnType = false;
    let pendingFunctionScopeBody = false;
    let pendingFunctionScopeStart = false;
    let previousToken: PreviousToken = null;
    for (let index = start; index < source.length; index += 1) {
      const codeIndex = skipTrivia(index);
      const followsLineBreak = codeIndex === index && lineBreakBeforeToken;
      if (codeIndex === index) lineBreakBeforeToken = false;
      if (codeIndex !== index) {
        if (/[\r\n]/.test(source.slice(index, codeIndex))) lineBreakBeforeToken = true;
        index = codeIndex - 1;
      } else if (source[index] === "/") {
        const end: number = canStartRegex(previousToken) ? regexEnd(index) : -1;
        previousToken = end >= 0 ? "operand" : index;
        if (end >= 0) index = end;
      } else if (source[index] === '"' || source[index] === "'") {
        const end = scanQuoted(index, source[index]);
        previousToken = end > index ? "operand" : index;
        if (end > index) index = end;
      } else if (source[index] === "`") {
        for (index += 1; index < source.length; index += 1) {
          if (source[index] === "\\") {
            index += 1;
          } else if (source[index] === "`") {
            break;
          } else if (source[index] === "$" && source[index + 1] === "{") {
            index += 1;
            index = scanCode(
              index + 1,
              true,
              nesting + 1,
              currentBlockId,
              activeFinallyBlockId,
              activeStepContext,
              activeExecutionScopeId
            );
          }
        }
        previousToken = "operand";
      } else if (source[index] === "{") {
        if (stopAtTemplateBrace) braceDepth += 1;
        const blockId = ++nextBlockId;
        const startsFinally = previousToken === "finally";
        const startsAwaitedTestStep = awaitedTestStepAtBrace(index);
        const startsStepContext = stepContextAtBrace(index, currentBlockId, activeExecutionScopeId);
        const nestedDeclarationHeader = (pendingDeclarationBody || pendingFunctionScopeBody) &&
          (declarationHeaderAngleDepth > 0 || declarationHeaderBraceDepth > 0 ||
           declarationHeaderBracketDepth > 0 || declarationHeaderParenthesisDepth > 0);
        const startsFunctionTypeLiteral = pendingFunctionScopeBody && pendingFunctionReturnType &&
          !nestedDeclarationHeader && typeof previousToken === "number" &&
          (":|&?([<,=".includes(source[previousToken]) ||
           source.slice(previousToken - 1, previousToken + 1) === "=>");
        const startsDeclarationBody = pendingDeclarationBody && !nestedDeclarationHeader;
        const startsFunctionBody = pendingFunctionScopeBody &&
          !nestedDeclarationHeader && !startsFunctionTypeLiteral;
        const continuesDeclarationHeader = nestedDeclarationHeader || startsFunctionTypeLiteral;
        const blockPrefix = structureMasked.slice(Math.max(
          structureMasked.lastIndexOf(";", index - 1),
          structureMasked.lastIndexOf("{", index - 1),
          structureMasked.lastIndexOf("}", index - 1)
        ) + 1, index);
        const startsMethodBody = previousToken !== "conditionalEnd" && previousToken !== "try" &&
          /\)\s*(?::\s*[^{};=]+)?\s*$/.test(blockPrefix);
        const startsExecutionScope = (previousToken === "conditionalEnd" || startsDeclarationBody || startsFunctionBody ||
          startsMethodBody ||
          (typeof previousToken === "number" && source.slice(previousToken - 1, previousToken + 1) === "=>")) &&
          !startsAwaitedTestStep;
        blockBraces.push(blockId);
        declarationHeaderBraces.push(continuesDeclarationHeader);
        if (continuesDeclarationHeader) declarationHeaderBraceDepth += 1;
        executionScopeBraces.push(startsExecutionScope ? blockId : null);
        if (startsExecutionScope) activeExecutionScopeId = blockId;
        finallyBraces.push(startsFinally ? blockId : null);
        if (startsFinally) activeFinallyBlockId = blockId;
        stepContextBraces.push(startsStepContext);
        if (startsStepContext) activeStepContext = startsStepContext;
        statementBraces.push(
          startsFinally || startsDeclarationBody || (startsFunctionBody && pendingFunctionBody) ||
          previousToken === "conditionalEnd" || previousToken === "try"
        );
        if (startsDeclarationBody) pendingDeclarationBody = false;
        if (startsFunctionBody) {
          pendingFunctionBody = false;
          pendingFunctionReturnType = false;
          pendingFunctionScopeBody = false;
        }
        currentBlockId = blockId;
        previousToken = index;
      } else if (source[index] === "}") {
        if (stopAtTemplateBrace && braceDepth === 0) return index;
        if (stopAtTemplateBrace) braceDepth -= 1;
        if (declarationHeaderBraces.pop()) declarationHeaderBraceDepth -= 1;
        const endedFinallyBlock = finallyBraces.pop();
        if (endedFinallyBlock !== null && endedFinallyBlock !== undefined) {
          activeFinallyBlockId = inheritedFinallyBlockId;
          for (let blockIndex = finallyBraces.length - 1; blockIndex >= 0; blockIndex -= 1) {
            if (finallyBraces[blockIndex] !== null) {
              activeFinallyBlockId = finallyBraces[blockIndex];
              break;
            }
          }
        }
        const endedStepContext = stepContextBraces.pop();
        if (endedStepContext) {
          endedStepContext.endIndex = index;
          activeStepContext = inheritedStepContext;
          for (let contextIndex = stepContextBraces.length - 1; contextIndex >= 0; contextIndex -= 1) {
            if (stepContextBraces[contextIndex]) {
              activeStepContext = stepContextBraces[contextIndex];
              break;
            }
          }
        }
        const endedExecutionScope = executionScopeBraces.pop();
        if (endedExecutionScope !== null && endedExecutionScope !== undefined) {
          activeExecutionScopeId = inheritedExecutionScopeId;
          for (let scopeIndex = executionScopeBraces.length - 1; scopeIndex >= 0; scopeIndex -= 1) {
            if (executionScopeBraces[scopeIndex] !== null) {
              activeExecutionScopeId = executionScopeBraces[scopeIndex];
              break;
            }
          }
        }
        blockBraces.pop();
        currentBlockId = blockBraces.at(-1) ?? inheritedBlockId;
        previousToken = statementBraces.pop() ? "statementEnd" : index;
      } else if (source[index] === "(") {
        if (pendingDeclarationBody || pendingFunctionScopeBody) declarationHeaderParenthesisDepth += 1;
        controlParentheses.push(previousToken === "control");
        functionParentheses.push(pendingFunctionDeclaration);
        functionScopeParentheses.push(pendingFunctionScopeStart);
        pendingFunctionDeclaration = false;
        pendingFunctionScopeStart = false;
        previousToken = index;
      } else if (source[index] === ")") {
        if ((pendingDeclarationBody || pendingFunctionScopeBody) && declarationHeaderParenthesisDepth > 0) {
          declarationHeaderParenthesisDepth -= 1;
        }
        const endsControl = controlParentheses.pop();
        const endsFunction = functionParentheses.pop();
        const endsFunctionScope = functionScopeParentheses.pop();
        if (endsFunction) pendingFunctionBody = true;
        if (endsFunctionScope) {
          declarationHeaderAngleDepth = 0;
          declarationHeaderBraceDepth = 0;
          declarationHeaderBracketDepth = 0;
          declarationHeaderParenthesisDepth = 0;
          pendingFunctionReturnType = false;
          pendingFunctionScopeBody = true;
        }
        previousToken = endsControl ? "conditionalEnd" : endsFunction ? "functionEnd" : index;
      } else if (source[index] === "." || source[index] === "[") {
        if (source[index] === "[" && (pendingDeclarationBody || pendingFunctionScopeBody)) {
          declarationHeaderBracketDepth += 1;
        }
        const viewportProof = source.slice(index).match(terminalViewportProofPattern);
        if (viewportProof?.index === 0) {
          const statementPrefix = statementPrefixAt(index);
          const deferredConciseArrow = isDeferredConciseArrow(statementPrefix);
          if (!deferredConciseArrow && directlyAwaitsExpect(statementPrefix)) {
            terminalViewportProofs.push({ executionScopeId: activeExecutionScopeId, index });
          }
        }
        const argumentStart = source[index] === "."
          ? directMethodArgumentStart(index, "count")
          : computedMethodArgumentStart(index, "count");
        if (argumentStart >= 0 && source[argumentStart] === ")") indexes.push(index);
        const countAssertionArgument = source[index] === "."
          ? directMethodArgumentStart(index, "toHaveCount")
          : computedMethodArgumentStart(index, "toHaveCount");
        if (countAssertionArgument >= 0) {
          const statementPrefix = statementPrefixAt(index);
          countAssertions.push({
            deferredConciseArrow: isDeferredConciseArrow(statementPrefix),
            directlyAwaited: directlyAwaitsExpect(statementPrefix),
            executionScopeId: activeExecutionScopeId,
            finallyBlockId: activeFinallyBlockId,
            index,
            positiveInteger: isPositiveIntegerArgument(countAssertionArgument),
            stepContext: activeStepContext
          });
        }
        previousToken = index;
      } else if (/[A-Za-z_$]/.test(source[index])) {
        const memberName: boolean = typeof previousToken === "number" && source[previousToken] === ".";
        let end = index + 1;
        while (/[\w$]/.test(source[end] || "")) end += 1;
        const word = source.slice(index, end);
        if (!memberName && word === "await") awaitTokens.push({ blockId: currentBlockId, index });
        if (!memberName && word === "function") pendingFunctionScopeStart = true;
        const startsStatement = previousToken === null || previousToken === "statementEnd" ||
          (typeof previousToken === "number" && [";", "{"].includes(source[previousToken])) ||
          (followsLineBreak && endsExpression(previousToken));
        if (!memberName && word === "function" && (startsStatement || previousToken === "declarationPrefix")) {
          pendingFunctionDeclaration = true;
          previousToken = "operand";
        } else if (!memberName && ["class", "enum", "interface", "namespace"].includes(word) &&
                   (startsStatement || previousToken === "declarationPrefix")) {
          declarationHeaderAngleDepth = 0;
          declarationHeaderBraceDepth = 0;
          declarationHeaderBracketDepth = 0;
          declarationHeaderParenthesisDepth = 0;
          pendingDeclarationBody = true;
          previousToken = "operand";
        } else if (!memberName && ["abstract", "async", "declare", "default", "export"].includes(word) &&
                   (startsStatement || previousToken === "declarationPrefix")) {
          previousToken = "declarationPrefix";
        } else if (!memberName && ["catch", "for", "if", "switch", "while", "with"].includes(word)) previousToken = "control";
        else if (!memberName && word === "finally") previousToken = "finally";
        else if (!memberName && ["do", "else"].includes(word)) previousToken = "conditionalEnd";
        else if (!memberName && word === "try") previousToken = "try";
        else if (!memberName && ["await", "case", "delete", "in", "instanceof", "of", "return", "throw", "typeof", "void", "yield"].includes(word)) previousToken = "prefix";
        else previousToken = "operand";
        index = end - 1;
      } else if ((source[index] === "+" || source[index] === "-") && source[index + 1] === source[index]) {
        previousToken = endsExpression(previousToken) ? "postfix" : "prefix";
        index += 1;
      } else if (source[index] === "!") {
        previousToken = endsExpression(previousToken) ? "postfix" : "prefix";
      } else if (source[index] === "]") {
        if ((pendingDeclarationBody || pendingFunctionScopeBody) && declarationHeaderBracketDepth > 0) {
          declarationHeaderBracketDepth -= 1;
        }
        previousToken = index;
      } else if (source[index] === "<" && (pendingDeclarationBody || pendingFunctionScopeBody) &&
                 declarationHeaderParenthesisDepth === 0) {
        declarationHeaderAngleDepth += 1;
        previousToken = index;
      } else if (source[index] === ">" && (pendingDeclarationBody || pendingFunctionScopeBody) &&
                 declarationHeaderAngleDepth > 0 && source[index - 1] !== "=") {
        declarationHeaderAngleDepth -= 1;
        previousToken = index;
      } else if (source[index] === ":" && pendingFunctionScopeBody) {
        pendingFunctionReturnType = true;
        previousToken = index;
      } else if (source[index] === ";") {
        if (declarationHeaderBraceDepth === 0) {
          pendingDeclarationBody = false;
          pendingFunctionBody = false;
          pendingFunctionReturnType = false;
          pendingFunctionScopeBody = false;
          pendingFunctionScopeStart = false;
        }
        previousToken = index;
      } else if (!/\s/.test(source[index])) {
        previousToken = index;
      }
    }
    return source.length;
  };
  scanCode(0);
  return { awaitTokens, countAssertions, indexes, nestingExceeded, terminalViewportProofs };
}
