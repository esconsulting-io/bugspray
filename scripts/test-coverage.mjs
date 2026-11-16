// Runs a test command under Node's built-in test coverage, so CI can publish lcov without a coverage
// dependency. `node --test --experimental-test-coverage` points NODE_V8_COVERAGE at its own directory
// for this file's process; every process the command starts (pnpm, each tsx self-check) inherits it
// and writes its V8 coverage there, and the runner turns all of it into one report, mapped through
// tsx's source maps back to the TypeScript sources. See .github/workflows/ci.yml. Nothing is added to
// package.json: this is the platform's own coverage.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const command = (process.env.BUGSPRAY_COVERAGE_COMMAND ?? "pnpm test").split(" ");

test(command.join(" "), () => {
  const result = spawnSync(command[0], command.slice(1), { stdio: "inherit" });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, `${command.join(" ")} exited with ${result.status ?? result.signal}`);
});
