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

export function validateReproScript(source: string): ReproScriptPreflight {
  const issues: ReproScriptIssue[] = [];
  const scannable = maskComments(source);
  const add = (
    severity: ReproScriptIssue["severity"],
    ruleId: string,
    index: number,
    message: string
  ) => issues.push({ severity, ruleId, line: lineAt(source, index), message });

  if (!/\bQA_REPRO_RESULT_PATH\b/.test(scannable)) {
    add("error", "missing-result-path", 0, "Read QA_REPRO_RESULT_PATH and write the final JSON outcome there.");
  }
  for (const outcome of ["reproduced", "not_reproduced"]) {
    if (!new RegExp(`\\b${outcome}\\b`).test(scannable)) {
      add("error", `missing-${outcome.replace("_", "-")}`, 0, `Define the ${outcome} terminal outcome.`);
    }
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
  for (const match of scannable.matchAll(/\b(?:Date\.now\s*\(|new\s+Date\s*\()/g)) {
    add(
      "warning",
      "wall-clock-state",
      match.index,
      "Wall-clock state makes repros harder to rerun; prefer QA_REPRO_RUN_ID for isolated records."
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

function maskComments(source: string) {
  let result = "";
  let quote = "";
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (quote) {
      result += character;
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = "";
      continue;
    }
    if (character === '"' || character === "'" || character === "`") {
      quote = character;
      result += character;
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
