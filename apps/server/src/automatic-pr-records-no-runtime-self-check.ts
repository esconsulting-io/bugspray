import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createAutomaticRecordsProvider } from "./automatic-pr-records.js";
import { planningDigest } from "./suite-planning.js";
import { noSuitesPlannerDetail } from "./suite-check-output.js";
import { standingExecutionPolicySchema } from "../../shared/automatic-pr.js";
import type { RecordsActions } from "./records-github-actions.js";

// The pass with no suite run is published only after GitHub's own diff of the exact candidate shows that every
// changed file matches the reviewed main policy's nonRuntimePaths. This provider runs in the tenant and the broker.
const candidate = "a".repeat(40), pr = 3861;
const base = { ...JSON.parse(readFileSync(new URL("../../../docs/examples/automatic-execution-policy.devnext.v2.json", import.meta.url), "utf8")), enabled: true };
let policy: Record<string, unknown> = base, files: { filename: string; previous_filename?: string }[] = [], published = 0, fileReads = 0;
const actions: RecordsActions = async operation => {
  switch (operation.kind) {
    case "standing-policy": return { encoding: "base64", content: Buffer.from(JSON.stringify(policy)).toString("base64") };
    case "pr": return { number: pr, state: "open", draft: false, base: { ref: "main", repo: { id: 341532874 } }, head: { sha: candidate, repo: { id: 341532874 } } };
    case "candidate-files": assert.equal(operation.candidate, candidate, "the diff is read for the exact candidate"); fileReads++; return { files };
    case "suite-check": published++; return { accepted: true };
    default: throw new Error(`unexpected ${operation.kind}`);
  }
};
const detail = { cause: "no_runtime_change", planner: noSuitesPlannerDetail({ fallback: true }, ["syncly-smoke"]) };
async function publish(paths: string[], nonRuntimePaths?: string[]) {
  policy = nonRuntimePaths ? { ...base, nonRuntimePaths } : base;
  files = paths.map(filename => ({ filename }));
  const digest = await planningDigest(standingExecutionPolicySchema.parse(policy));
  return createAutomaticRecordsProvider({ actions }).publish(pr, candidate, digest, "passed", undefined, undefined, detail);
}
const list = ["docs/**", "**/*.md"];

await publish(["docs/guide.md", "README.md"], list);
assert.equal(published, 1);
await assert.rejects(publish(["docs/guide.md", "src/main.ts"], list), /standing_non_runtime_unverified/);
await assert.rejects(publish(["docs/guide.md"]), /standing_non_runtime_policy_missing/);
await assert.rejects(publish([], list), /standing_non_runtime_unverified/);
await assert.rejects(publish(Array.from({ length: 300 }, (_, i) => `docs/${i}.md`), list), /standing_non_runtime_unverified/, "a truncated diff never passes");
files = [{ filename: "docs/moved.md", previous_filename: "src/old.ts" }];
policy = { ...base, nonRuntimePaths: list };
await assert.rejects(createAutomaticRecordsProvider({ actions }).publish(pr, candidate, await planningDigest(standingExecutionPolicySchema.parse(policy)), "passed", undefined, undefined, detail),
  /standing_non_runtime_unverified/, "a rename out of runtime code counts its former path");
// Without the no-suites detail, a pass still needs a request and its full result.
await assert.rejects(createAutomaticRecordsProvider({ actions }).publish(pr, candidate, await planningDigest(standingExecutionPolicySchema.parse(policy)), "passed", undefined, undefined, { cause: "attempt_passed" }), /standing_receipt_required/);
assert.equal(published, 1);
assert.ok(fileReads >= 5);
console.log("Automatic records no-runtime pass: exact-candidate diff, reviewed main list, truncation, renames and receipt rule verified");
