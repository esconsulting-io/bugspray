import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { suiteManifestSchema } from "../apps/shared/suite-registry.js";
import { suiteCiRequestSchema, suiteCiResultSchema, type SuiteCiResult } from "../apps/shared/suite-ci.js";
import { registeredSuiteRunUrl } from "../apps/shared/registered-suites.js";

// Bugspray's own registered suites (.bugspray/suites.json), run by .github/workflows/bugspray-suites.yml.
// Each suite is a list of package.json scripts or single commands from the candidate checkout; every leaf
// command is one test, so a suite passes only when each of its self-checks ran and exited 0.
//
//   tsx scripts/registered-suites.ts run <suite-id> <app-dir> <reports-dir>
//   tsx scripts/registered-suites.ts result <reports-dir> <out/result.json>   (REQUEST_JSON, GITHUB_*)
//   tsx scripts/registered-suites.ts check                                      (manifest, map and scripts agree)
export const REGISTERED_SUITES: Record<string, string[]> = {
  smoke: ["tsx apps/server/src/self-check.ts", "tsx apps/server/src/api-self-check.ts", "tsx apps/server/src/mcp-self-check.ts"],
  "automatic-pr": ["pnpm test:ci-contract"],
  "suite-planning": ["pnpm test:planning", "pnpm test:registry", "pnpm test:discovery"],
  "pr-suite-report": ["pnpm test:pr-report"],
  catalog: ["pnpm test:catalog"]
};
export const MANIFEST_PATH = ".bugspray/suites.json";
type Summary = { tests: number; failed: string[]; durationMs: number };

/** Expands `pnpm <script>` through the app's own package.json, so a suite follows the candidate's check list. */
export function leafCommands(commands: readonly string[], scripts: Record<string, string>, seen = new Set<string>()): string[] {
  return commands.flatMap(command => {
    const script = /^pnpm (test(?::[a-z0-9:-]+)?)$/.exec(command)?.[1];
    if (!script) return [command];
    if (seen.has(script) || !scripts[script]) throw new Error(`Unknown or recursive package script ${script}.`);
    return leafCommands(scripts[script].split(" && ").map(c => c.trim()), scripts, new Set([...seen, script]));
  });
}

function run(suiteId: string, appDir: string, reportsDir: string) {
  const commands = REGISTERED_SUITES[suiteId];
  if (!commands) throw new Error(`${suiteId} is not a registered suite.`);
  const scripts = JSON.parse(readFileSync(path.join(appDir, "package.json"), "utf8")).scripts as Record<string, string>;
  const leaves = leafCommands(commands, scripts), started = Date.now(), failed: string[] = [];
  for (const command of leaves) {
    console.log(`::group::${command}`);
    const [bin, ...args] = command.split(/\s+/);
    const result = spawnSync("pnpm", ["exec", bin!, ...args], { cwd: appDir, stdio: "inherit", env: process.env });
    console.log("::endgroup::");
    if (result.status !== 0) { failed.push(command); console.log(`::error::${command} exited ${result.status ?? result.signal}`); }
  }
  const summary: Summary = { tests: leaves.length, failed, durationMs: Date.now() - started };
  mkdirSync(path.join(reportsDir, suiteId), { recursive: true });
  writeFileSync(path.join(reportsDir, suiteId, "summary.json"), JSON.stringify(summary));
  return failed.length ? 1 : 0;
}

/** The result envelope Bugspray reads from bugspray-ci-<requestId>/result.json. A suite with no summary never ran. */
export function result(rawRequest: string, reportsDir: string, run: { repository: string; runId: string; runAttempt: number }): SuiteCiResult {
  const request = suiteCiRequestSchema.parse(JSON.parse(rawRequest));
  const read = (id: string): Summary | null => { try { return JSON.parse(readFileSync(path.join(reportsDir, id, "summary.json"), "utf8")); } catch { return null; } };
  // Runner-local: the suites ran against this checkout of the candidate, so it is the served commit.
  const environment = { ...request.environment, services: request.environment.services.map(s => ({ ...s, servedCommit: request.identity.candidate.headCommit })) };
  return suiteCiResultSchema.parse({ schemaVersion: 1, requestId: request.requestId, attempt: request.attempt, runId: run.runId, runAttempt: run.runAttempt,
    // The verifier binds the result to this exact run attempt (registered-suites.ts readUploadedResult).
    artifactUrl: registeredSuiteRunUrl(run.repository, Number(run.runId), run.runAttempt), before: environment, after: environment,
    outcomes: request.selectedSuiteIds.map(suiteId => {
      const summary = read(suiteId);
      if (!summary) return { suiteId, status: "blocked", tests: 0, skipped: 0, durationMs: 0, detail: "The suite produced no report; see the run logs." };
      return { suiteId, status: summary.tests > 0 && !summary.failed.length ? "passed" : "failed", tests: summary.tests, skipped: 0, durationMs: summary.durationMs,
        detail: summary.failed.length ? `${summary.failed.length} of ${summary.tests} checks failed: ${summary.failed.join(", ")}`.slice(0, 200).trim() : `${summary.tests} checks passed.` };
    }) });
}

export function check(root: string) {
  const manifest = suiteManifestSchema.parse(JSON.parse(readFileSync(path.join(root, MANIFEST_PATH), "utf8")));
  const scripts = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).scripts as Record<string, string>;
  const ids = manifest.suites.map(s => s.id);
  if (ids.join() !== Object.keys(REGISTERED_SUITES).join()) throw new Error(`${MANIFEST_PATH} suites (${ids}) must match REGISTERED_SUITES (${Object.keys(REGISTERED_SUITES)}).`);
  for (const suite of manifest.suites) {
    if (suite.runner.workflow !== ".github/workflows/bugspray-suites.yml" || suite.runner.job !== "registered-suites" || suite.runner.suite !== suite.id) throw new Error(`${suite.id} must run in bugspray-suites.yml registered-suites as itself.`);
    leafCommands(REGISTERED_SUITES[suite.id]!, scripts);
  }
  return manifest;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "run") process.exitCode = run(args[0]!, path.resolve(args[1]!), path.resolve(args[2]!));
  else if (command === "result") {
    const value = result(process.env.REQUEST_JSON ?? "", path.resolve(args[0]!), { repository: process.env.GITHUB_REPOSITORY!, runId: process.env.GITHUB_RUN_ID!, runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT) });
    mkdirSync(path.dirname(path.resolve(args[1]!)), { recursive: true });
    writeFileSync(path.resolve(args[1]!), `${JSON.stringify(value, null, 2)}\n`);
    console.log(JSON.stringify(value.outcomes));
  } else if (command === "check") console.log(`${check(process.cwd()).suites.length} registered suites agree with package.json`);
  else { console.error("usage: registered-suites.ts run <suite> <app-dir> <reports-dir> | result <reports-dir> <out> | check"); process.exitCode = 2; }
}
