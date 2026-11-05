import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { planningInputSchema, suitePlanningPolicySchema } from "../apps/shared/suite-planning.js";
import { registryBindingSchema, registryScopeSchema, suiteManifestSchema, type SuiteInventory } from "../apps/shared/suite-registry.js";

// Read-only retrospective reconstruction. This is not the server's current prepare API.
const [sourceCheckout, templateFile, candidate, output] = process.argv.slice(2);
assert.ok(sourceCheckout && templateFile && /^[a-f0-9]{40}$/.test(candidate ?? "") && output,
  "Usage: tsx scripts/prepare-records-benchmark.ts frontend-checkout current-prepared.json frozen-candidate-sha output.json");
const frozen = JSON.parse(await readFile(new URL("./fixtures/records-selection-cases.json", import.meta.url), "utf8"));
assert.ok(frozen.cases.some((c: { candidate: string }) => c.candidate === candidate), "Candidate must be frozen before reconstruction/model evaluation");
const template = JSON.parse(await readFile(templateFile, "utf8"));
assert.equal(template.status, "ready");
const input = planningInputSchema.parse(template.input);
const policy = suitePlanningPolicySchema.parse(template.policy);
const inventory = template.inventory as SuiteInventory;
registryScopeSchema.parse({ workspaceId: inventory.workspaceId, repository: inventory.repository, productId: inventory.productId });
registryBindingSchema.parse({ candidateCommit: inventory.candidateCommit, manifestPath: inventory.manifestPath, manifestDigest: inventory.manifestDigest });
suiteManifestSchema.parse(inventory.manifest);
const git = (...args: string[]) => execFileSync("git", ["-C", sourceCheckout, ...args], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
// The PR's final base contains future commits. Use the candidate's actual merge base
// with that frozen main-line anchor, not today's main or later acceptance text.
const anchor = "7d7143c4d1ae90e9b2550e8ae576ffe11ecbf9f3";
const ancestor = git("merge-base", candidate, anchor).trim();
const baseCommit = ancestor === candidate ? git("rev-parse", `${candidate}^`).trim() : ancestor;
let manifestText: string;
let registrySource = "candidate_git_manifest";
try { manifestText = git("show", `${candidate}:.bugspray/suites.json`); }
catch {
  assert.equal(candidate, "31a0c5b6cc046b5114ab616e7f079296685c6c20", "Unexpected missing historical manifest");
  manifestText = JSON.stringify(inventory.manifest);
  registrySource = "retrospective_current_registered_inventory_historical_manifest_absent";
}
const manifest = suiteManifestSchema.parse(JSON.parse(manifestText));
assert.equal(manifest.repository.toLowerCase(), input.scope.repository.toLowerCase());
assert.equal(manifest.productId, input.scope.productId);
const binding = { candidateCommit: candidate, manifestPath: ".bugspray/suites.json", manifestDigest: hash(manifestText) };
const inventoryId = hash(JSON.stringify([input.scope.workspaceId, input.scope.repository, input.scope.productId, candidate, binding.manifestPath, binding.manifestDigest]));
const names = git("diff", "--name-status", "--no-renames", baseCommit, candidate).trim().split("\n").filter(Boolean);
const changes = names.map(line => {
  const [status, path] = line.split("\t");
  assert.ok(path && ["A", "D", "M"].includes(status), "Unsupported historical change status");
  return { status: ({ A: "added", D: "deleted", M: "modified" } as const)[status as "A" | "D" | "M"], path };
});
const patches: { path: string; patch: string }[] = [];
const gaps = [registrySource, "retrospective_catalog_and_policy_snapshot", "historical_pr_title_body_unavailable", "historical_cross_service_impact_unverified"];
let patchBytes = 0;
for (const change of changes) {
  const patch = git("diff", "--no-ext-diff", "--no-color", "--unified=3", baseCommit, candidate, "--", change.path);
  const bytes = Buffer.byteLength(patch);
  if (patch.length > 3500 || bytes > 3500 || patchBytes + bytes > 3500) {
    gaps.push(`historical_patch_omitted_budget:${change.path}`);
  } else { patches.push({ path: change.path, patch }); patchBytes += bytes; }
}
const subject = git("show", "-s", "--format=%s", candidate).trim();
const prepared = {
  status: "ready",
  input: planningInputSchema.parse({ ...input, version: "retrospective-records-benchmark-v1", candidate: { baseCommit, headCommit: candidate },
    inventory: binding, inventoryId, changes, acceptanceCriteria: [subject],
    providerSources: { patches, acceptanceSources: [{ source: "candidate_git_commit_subject", text: subject }],
      sourceDigest: hash(git("diff", "--no-ext-diff", "--no-color", baseCommit, candidate)), gaps, complete: false },
    uncertainties: ["unknown_impact", "missing_service", "incomplete_retrieval", "policy_change"],
    evidence: [{ id: "historical-candidate-subject", summary: subject }, ...patches.map((p, i) => ({ id: `historical-diff-${i}`, summary: `${p.path}\n${p.patch}` }))],
  }),
  policy,
  inventory: { ...inventory, ...binding, id: inventoryId, manifest } satisfies SuiteInventory,
};
await writeFile(output, JSON.stringify({ prepared, provenance: {
  kind: "retrospective_reconstruction_not_current_prepare_or_saved_plan", candidate, baseCommit, anchor,
  baseStrategy: ancestor === candidate ? "single_historical_commit_parent_in_real_pr_not_whole_pr_diff" : "merge_base_with_frozen_main_anchor",
  registry: registrySource, catalog: "retrospective_exact_definitions_from_template",
  policy: "retrospective_trusted_policy_from_template", asOfPrMetadata: "unavailable_candidate_subject_only",
  templateDigest: hash(await readFile(templateFile, "utf8")), frozenCasesDigest: await import("../apps/server/src/suite-ci.js").then(m => m.suiteCiValueDigest(frozen)),
  outcomesOrBugLabelsSentToModel: false, gaps,
} }, null, 2) + "\n");
console.log(`Wrote retrospective candidate ${candidate}; ${changes.length} paths; ${patches.length} bounded patches; source gaps retained`);
