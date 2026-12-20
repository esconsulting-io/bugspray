// Changed-line coverage for the merge risk score, from a coverage artifact the pull request's own CI
// uploads. The convention, for any repository:
//
//   A workflow run for the PR head SHA uploads an Actions artifact named `bugspray-coverage` that
//   contains one file, `lcov.info`, at the archive root. The newest successful run with that
//   artifact is used.
//
// Only lines the PR adds or modifies count, and only those lcov instruments: a changed line lcov
// does not list (a comment, a type, a blank line, a file the tests never load) counts neither as
// covered nor as uncovered. A file without an lcov record, whose patch GitHub omits (too large or
// binary), or whose lcov path is ambiguous earns no coverage credit at all.
//
// Everything here is pure and bounded so the broker can run it on untrusted artifact and patch
// text and return only per-file counts: never patches, never lcov.
//
// Trust: a `pull_request` run executes the PR's own workflow and scripts, so a PR can fabricate its
// lcov. Only same-repository `pull_request` runs count, and coverage is ignored outright (`untrusted`)
// when the PR changes the CI that produces it: the run's workflow, anything under `.github/`,
// `scripts/test-coverage*`, `scripts/changed_coverage*`, or a `package.json` whose scripts the CI step runs.

/** The artifact name and file a repository's CI uploads for the head SHA. */
export const COVERAGE_ARTIFACT = "bugspray-coverage";
export const COVERAGE_FILE = "lcov.info";

export const LCOV_LIMITS = { bytes: 16 * 1024 * 1024, records: 20_000, lines: 2_000_000 };
const MAX_LINE_NUMBER = 10_000_000;
/** A file with more changed lines than this is scored without coverage rather than tracked line by line. */
export const MAX_CHANGED_LINES_PER_FILE = 50_000;

export type LineHits = Map<number, number>;

/**
 * Whether a changed path can alter what produces the coverage artifact. Any `package.json`, not
 * just the root one, because a workspace's scripts can run under the root's: failing closed here
 * costs only coverage credit.
 */
export function changesCoverageProducer(path: string, workflowPath: string) {
  return path === workflowPath || path.startsWith(".github/") || /^scripts\/(test-coverage|changed_coverage)/.test(path) || /(^|\/)package\.json$/.test(path);
}

function lcovError(code: string, line: number): never {
  throw new Error(`coverage_lcov_${code}:line_${line}`);
}

/** Repo-relative-looking form of an lcov `SF:` path: forward slashes, no leading `./`. */
export function normalizeSourcePath(path: string) {
  return path.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
}

/**
 * Parses lcov `SF:` / `DA:` records strictly and within `limits`. Every line must be blank, a
 * `KEY:value` record, or `end_of_record`; `DA` must sit inside an `SF` record and read
 * `DA:<line>,<hits>[,<checksum>]`. Other record types (FN, BRDA, LF, ...) are checked for shape and
 * otherwise ignored. Only records whose path `keep` accepts are materialized, so a large report
 * costs memory only for the files that matter. Repeated records for one path add their hits.
 */
export function parseLcov(text: string, keep: (sourcePath: string) => boolean = () => true, limits = LCOV_LIMITS): Map<string, LineHits> {
  if (text.length > limits.bytes || new TextEncoder().encode(text).length > limits.bytes) throw new Error("coverage_lcov_budget_exhausted:bytes");
  const files = new Map<string, LineHits>();
  let current: LineHits | null = null, inRecord = false, records = 0, lines = 0, lineNumber = 0;
  for (const raw of text.split("\n")) {
    lineNumber++;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.trim() === "") continue;
    if (line === "end_of_record") {
      if (!inRecord) lcovError("end_without_source", lineNumber);
      inRecord = false; current = null; continue;
    }
    const match = /^([A-Z][A-Z0-9_]{0,15}):(.*)$/.exec(line);
    if (!match) lcovError("malformed", lineNumber);
    const [, key, value] = match;
    if (key === "SF") {
      if (inRecord) lcovError("nested_source", lineNumber);
      if (++records > limits.records) throw new Error("coverage_lcov_budget_exhausted:records");
      const path = normalizeSourcePath(value.trim());
      if (!path || path.length > 4096 || /[\u0000-\u001f\u007f]/.test(path)) lcovError("invalid_source", lineNumber);
      inRecord = true;
      if (keep(path)) {
        current = files.get(path) ?? new Map();
        files.set(path, current);
      }
      continue;
    }
    if (key === "TN" || key === "VER") continue;
    if (!inRecord) lcovError("record_without_source", lineNumber);
    if (key !== "DA") continue;
    const da = /^([1-9][0-9]{0,7}),([0-9]{1,15})(?:,[^,]*)?$/.exec(value);
    if (!da) lcovError("invalid_da", lineNumber);
    const at = Number(da[1]), hits = Number(da[2]);
    if (at > MAX_LINE_NUMBER || !Number.isSafeInteger(hits)) lcovError("invalid_da", lineNumber);
    if (++lines > limits.lines) throw new Error("coverage_lcov_budget_exhausted:lines");
    if (current) current.set(at, (current.get(at) ?? 0) + hits);
  }
  if (inRecord) lcovError("unterminated_record", lineNumber);
  return files;
}

/**
 * New-file line numbers a unified-diff patch adds (an added or modified line is a `+` line). Null
 * when the patch is absent or does not parse, or the hunk counts disagree: such a file earns no
 * coverage credit, never a guessed one.
 */
export function changedLinesFromPatch(patch: string | undefined | null): number[] | null {
  if (typeof patch !== "string" || patch === "") return null;
  const added: number[] = [];
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop();
  let oldLeft = 0, newLeft = 0, next = 0, inHunk = false;
  for (const line of lines) {
    const header = /^@@ -([0-9]+)(?:,([0-9]+))? \+([0-9]+)(?:,([0-9]+))? @@/.exec(line);
    if (header) {
      if (oldLeft !== 0 || newLeft !== 0) return null;
      oldLeft = header[2] === undefined ? 1 : Number(header[2]);
      newLeft = header[4] === undefined ? 1 : Number(header[4]);
      next = Number(header[3]);
      if (next > MAX_LINE_NUMBER || (next === 0 && newLeft !== 0)) return null;
      inHunk = true; continue;
    }
    if (!inHunk) return null;
    const mark = line[0];
    if (mark === "\\") continue; // "\ No newline at end of file"
    if (mark === "+") {
      if (newLeft-- <= 0) return null;
      added.push(next++);
      if (added.length > MAX_CHANGED_LINES_PER_FILE) return null;
    } else if (mark === "-") {
      if (oldLeft-- <= 0) return null;
    } else if (mark === " " || line === "") {
      if (oldLeft-- <= 0 || newLeft-- <= 0) return null;
      next++;
    } else return null;
  }
  if (!inHunk || oldLeft !== 0 || newLeft !== 0) return null;
  return added;
}

/**
 * For each changed path, the one lcov path that names it: the same path, else the only lcov path
 * ending in `/<path>` (CI usually records absolute checkout paths). Two candidates and no exact
 * match is ambiguous and matches nothing.
 */
export function matchSourcePaths(changed: Iterable<string>, sources: Iterable<string>): Map<string, string> {
  const wanted = new Set(changed);
  const candidates = new Map<string, Set<string>>();
  for (const source of sources) {
    for (const suffix of pathSuffixes(source)) {
      if (!wanted.has(suffix)) continue;
      const set = candidates.get(suffix) ?? new Set();
      set.add(source); candidates.set(suffix, set);
    }
  }
  const matched = new Map<string, string>();
  for (const [path, set] of candidates) {
    if (set.has(path)) matched.set(path, path);
    else if (set.size === 1) matched.set(path, [...set][0]);
  }
  return matched;
}

/** The path itself and every tail of it that starts after a `/`. */
export function* pathSuffixes(path: string) {
  yield path;
  for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
    if (i + 1 < path.length) yield path.slice(i + 1);
  }
}

/** A `keep` filter for parseLcov: only lcov paths that could name one of the changed paths. */
export function sourceFilter(changed: Iterable<string>) {
  const wanted = new Set(changed);
  return (source: string) => { for (const suffix of pathSuffixes(source)) if (wanted.has(suffix)) return true; return false; };
}

export type ChangedLineCoverage = { path: string; changedLines: number; coveredChangedLines: number };

/**
 * Per changed file: `changedLines` = changed lines lcov instruments; `coveredChangedLines` = those
 * with hits > 0. Files lcov does not name, or names ambiguously, are left out, which earns them
 * no credit. A file whose changed lines lcov instruments none of is reported with 0 of 0.
 */
export function combineCoverage(changed: Map<string, number[]>, lcov: Map<string, LineHits>): ChangedLineCoverage[] {
  const matched = matchSourcePaths(changed.keys(), lcov.keys());
  const result: ChangedLineCoverage[] = [];
  for (const [path, lines] of changed) {
    const source = matched.get(path);
    const hits = source === undefined ? undefined : lcov.get(source);
    if (!hits) continue;
    let instrumented = 0, covered = 0;
    for (const line of lines) {
      const count = hits.get(line);
      if (count === undefined) continue;
      instrumented++;
      if (count > 0) covered++;
    }
    result.push({ path, changedLines: instrumented, coveredChangedLines: covered });
  }
  return result.sort((a, b) => a.path.localeCompare(b.path));
}

/** Validate every source, even those the changed-file filter would discard. */
export function receiptLineCoverage(changed: Map<string, number[]>, text: string) {
  const keep = sourceFilter(changed.keys());
  let hasSource = false;
  const lcov = parseLcov(text, path => {
    // CI also accepts runner prefixes. Local submissions must use repository paths.
    if (/^(?:\/|[a-z]:)/i.test(path) || path.split("/").some(part => !part || part === "." || part === "..")) {
      throw new Error("preflight_coverage_invalid_path");
    }
    hasSource = true;
    return keep(path);
  });
  if (!hasSource) throw new Error("preflight_coverage_empty");
  return combineCoverage(changed, lcov);
}
