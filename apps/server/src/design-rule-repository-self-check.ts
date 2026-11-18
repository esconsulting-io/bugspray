import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { CatalogError } from "./catalog-common.js";
import { createSqliteCatalogStore, initializeCatalog } from "./catalog-sqlite.js";
import { createDesignRuleRepository } from "./design-rule-repository.js";
import type { DesignRuleContext, RuleRepositoryAccess } from "./design-rule-types.js";
import { createDesignRules } from "./design-rules.js";
import { initializeDesignRules } from "./design-rules-sqlite.js";

/** A synthetic acme/design repository: branches point at commits, each commit is a path-to-file snapshot. */
export function fakeRuleRepositoryAccess(repository = { id: 456, fullName: "acme/design" }) {
  const sha = (seed: string) => createHash("sha1").update(seed).digest("hex");
  const commits = new Map<string, Map<string, { text: string; blobSha: string }>>();
  const branches = new Map<string, string>();
  const state = { calls: 0, writes: [] as { branch: string; path: string; message: string; expectedBlobSha: string | null }[], reject: null as null | { status: number; message: string }, unreachable: false };
  const commit = (branch: string, change: (files: Map<string, { text: string; blobSha: string }>) => void) => {
    const files = new Map(commits.get(branches.get(branch) ?? "") ?? []);
    change(files);
    const id = sha(`${branch}:${commits.size}:${[...files].map(([path, file]) => path + file.blobSha).join()}`);
    commits.set(id, files); branches.set(branch, id);
    return id;
  };
  const put = (branch: string, path: string, text: string) => commit(branch, files => files.set(path, { text, blobSha: sha(`blob ${text}`) }));
  const remove = (branch: string, path: string) => commit(branch, files => files.delete(path));
  const guard = (repo: { id: number; fullName: string }) => {
    state.calls++;
    if (state.unreachable) throw Object.assign(new Error("GitHub rejected the request with HTTP 503."), { status: 502 });
    if (repo.id !== repository.id || repo.fullName.toLowerCase() !== repository.fullName) throw Object.assign(new Error(`${repo.fullName} is not available.`), { status: 404 });
  };
  const access: RuleRepositoryAccess = {
    async lookupRepository(fullName) { guard({ ...repository, fullName }); return { ...repository, defaultBranch: "main" }; },
    async resolveHead(repo, branch = "main") {
      guard(repo);
      const head = branches.get(branch);
      if (!head) throw Object.assign(new Error(`Branch ${branch} does not exist in ${repo.fullName}.`), { status: 404 });
      return { commit: head, branch };
    },
    async read(repo, at, path) {
      guard(repo);
      const file = commits.get(at)?.get(path);
      return file ? { status: "found", ...file } : { status: "missing", reason: "Configured manifest path is absent at this candidate." };
    },
    async write(repo, file) {
      guard(repo);
      state.writes.push({ branch: file.branch, path: file.path, message: file.message, expectedBlobSha: file.expectedBlobSha });
      if (state.reject) throw Object.assign(new Error(state.reject.message), { status: state.reject.status });
      const current = commits.get(branches.get(file.branch) ?? "")?.get(file.path)?.blobSha ?? null;
      if (current !== file.expectedBlobSha) throw Object.assign(new Error(`GitHub rejected the write to branch ${file.branch}: sha mismatch.`), { status: 409 });
      const id = put(file.branch, file.path, file.content);
      return { commit: id, blobSha: commits.get(id)!.get(file.path)!.blobSha };
    }
  };
  return { access, state, put, remove, head: (branch = "main") => branches.get(branch)!, repository };
}

export function designRuleDatabase() {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON; CREATE TABLE artifacts(id TEXT PRIMARY KEY,finding_id TEXT,repro_run_id TEXT,kind TEXT,filename TEXT,mime_type TEXT,size_bytes INTEGER,storage_path TEXT,created_at TEXT)");
  initializeCatalog(database);
  initializeDesignRules(database);
  return database;
}

export const agentRule = (id: string, check = "Inspect the screen yourself.") =>
  ({ id, summary: `Rule ${id}.`, source: "rules.md#overview", priority: "P2", enforcement: "agent", agent: { check } });
export const ruleManifest = (owner: string, rules: unknown[]) => JSON.stringify({ version: 1, owner, rules }, null, 2);

async function rejects(promise: Promise<unknown>, status: number, code: string, message?: RegExp) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof CatalogError, String(error));
    assert.equal(error.status, status, error.message); assert.equal(error.code, code, error.message);
    if (message) assert.match(error.message, message);
    return true;
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const store = createSqliteCatalogStore(designRuleDatabase());
  const github = fakeRuleRepositoryAccess();
  github.put("main", "design/rules.json", ruleManifest("acorn-ui", [agentRule("forms/label"), agentRule("css/units")]));
  const admin: DesignRuleContext = { principal: "user:admin", canWrite: true, administer: true, baseUrl: "https://bugspray.example" };
  const reviewer: DesignRuleContext = { ...admin, principal: "user:reviewer", administer: false };
  const rules = createDesignRules(store, admin);
  const repository = createDesignRuleRepository(rules, admin, github.access);

  // Import: a name resolves to the installation's repository, a branch to its head, and the set is bound to the file.
  const imported = await repository.importRuleSet({ requestId: "import-1", repository: "ACME/design", path: "design/rules.json" });
  assert.equal(imported.created, true);
  assert.equal(imported.body.ruleSet.name, "acorn-ui");
  assert.equal(imported.body.ruleSet.ruleCount, 2);
  assert.deepEqual(imported.body.ruleSet.repository, { repository: "acme/design", repositoryId: 456, path: "design/rules.json" });
  assert.deepEqual(imported.body.source, { repository: "acme/design", path: "design/rules.json", commit: github.head() });
  const replay = await repository.importRuleSet({ requestId: "import-1", repository: "ACME/design", path: "design/rules.json" });
  assert.equal(replay.created, false); assert.equal(replay.body.replayed, true, "the same requestId replays both steps");
  assert.equal((await rules.listRevisions("acorn-ui")).items.length, 1);

  // Refusals: admins only (before GitHub is read), descriptive manifest errors, missing files, unknown repositories.
  const callsBefore = github.state.calls;
  await rejects(createDesignRuleRepository(createDesignRules(store, reviewer), reviewer, github.access).importRuleSet({ requestId: "nope", repository: "acme/design", path: "design/rules.json" }), 403, "forbidden");
  assert.equal(github.state.calls, callsBefore, "a refused import never reaches GitHub");
  github.put("broken", "design/rules.json", "{ not json");
  await rejects(repository.importRuleSet({ requestId: "broken-json", repository: "acme/design", path: "design/rules.json", ref: "broken", name: "broken" }), 400, "manifest_invalid", /not valid JSON/);
  github.put("broken", "design/rules.json", ruleManifest("acorn-ui", [{ id: "Bad Id", summary: "x" }]));
  await rejects(repository.importRuleSet({ requestId: "broken-schema", repository: "acme/design", path: "design/rules.json", ref: "broken", name: "broken" }), 400, "manifest_invalid", /does not match design rule manifest version 1\. rules\.0/);
  await rejects(repository.importRuleSet({ requestId: "missing", repository: "acme/design", path: "design/other.json" }), 404, "manifest_missing");
  await rejects(repository.importRuleSet({ requestId: "unknown", repository: "acme/other", path: "design/rules.json" }), 404, "github_not_found");
  await rejects(repository.importRuleSet({ requestId: "no-branch", repository: "acme/design", path: "design/rules.json", ref: "gone" }), 404, "github_not_found", /Branch gone/);
  await rejects(repository.importRuleSet({ requestId: "bad-path", repository: "acme/design", path: "../rules.json" }), 400, "validation");

  // A branch ref binds the set to that branch; a full SHA is read as-is and leaves the binding on the default branch.
  github.put("feature/new", "design/rules.json", ruleManifest("feature-ui", [agentRule("forms/label")]));
  const onBranch = await repository.importRuleSet({ requestId: "branch", repository: "acme/design", repositoryId: 456, path: "design/rules.json", ref: "feature/new" });
  assert.equal(onBranch.body.ruleSet.repository?.branch, "feature/new");
  const pinned = await repository.importRuleSet({ requestId: "pinned", repository: "acme/design", repositoryId: 456, path: "design/rules.json", ref: github.head(), name: "pinned-ui" });
  assert.equal(pinned.body.ruleSet.repository?.branch, undefined);
  assert.equal(pinned.body.source.commit, github.head());

  // Drift: never exported, then in sync, behind, changed in the repository, missing.
  assert.equal((await repository.exportStatus("acorn-ui")).status, "never_exported");
  assert.equal((await repository.exportStatus("acorn-ui")).repository?.commit, github.head());
  const original = await github.access.read(github.repository, github.head(), "design/rules.json");
  assert.ok(original.status === "found" && original.blobSha);
  const firstExport = await repository.exportRuleSet("acorn-ui", { requestId: "export-1" });
  assert.equal(firstExport.export.written, true);
  const head = (await rules.getRuleSet("acorn-ui")).headRevisionId;
  assert.deepEqual(github.state.writes.at(-1), { branch: "main", path: "design/rules.json", message: `Update rules.json from Bugspray (acorn-ui @ ${head})`, expectedBlobSha: original.blobSha });
  assert.equal(firstExport.ruleSet.export.lastExport?.commit, github.head());
  const status = await repository.exportStatus("acorn-ui");
  assert.equal(status.status, "in_sync"); assert.equal(status.repository?.blobSha, firstExport.export.blobSha);
  const unchanged = await repository.exportRuleSet("acorn-ui", { requestId: "export-again" });
  assert.equal(unchanged.export.written, false, "an export the file already matches commits nothing");
  assert.equal(github.state.writes.length, 1);

  await rules.createRule("acorn-ui", { requestId: "new-rule", rule: agentRule("forms/errors") });
  assert.equal((await repository.exportStatus("acorn-ui")).status, "behind");
  const second = await repository.exportRuleSet("acorn-ui", { requestId: "export-2", message: "Sync design rules" });
  assert.equal(github.state.writes.at(-1)?.message, "Sync design rules");
  assert.equal(github.state.writes.at(-1)?.expectedBlobSha, firstExport.export.blobSha, "replacing the file names the blob it replaces");
  assert.deepEqual(second.notices, []);
  assert.equal((await repository.exportStatus("acorn-ui")).status, "in_sync");

  github.put("main", "design/rules.json", ruleManifest("acorn-ui", [agentRule("forms/label", "Edited on GitHub.")]));
  assert.equal((await repository.exportStatus("acorn-ui")).status, "repository_changed");
  const overwrite = await repository.exportRuleSet("acorn-ui", { requestId: "export-3" });
  assert.match(overwrite.notices.join(" "), /changed in the repository since the last export/);
  github.remove("main", "design/rules.json");
  const missing = await repository.exportStatus("acorn-ui");
  assert.equal(missing.status, "missing"); assert.equal(missing.repository?.blobSha, null);

  // Branch protection and permission refusals come back as 409/403 naming the branch; nothing is recorded.
  await rules.createRule("acorn-ui", { requestId: "another", rule: agentRule("forms/help") });
  const exportedBefore = (await rules.getRuleSet("acorn-ui")).export.lastExport;
  github.state.reject = { status: 409, message: "GitHub rejected the write to branch main of acme/design (Changes must be made through a pull request)." };
  await rejects(repository.exportRuleSet("acorn-ui", { requestId: "protected" }), 409, "github_conflict", /branch main/);
  github.state.reject = { status: 403, message: "GitHub refused the write to branch main of acme/design (Resource not accessible by integration)." };
  await rejects(repository.exportRuleSet("acorn-ui", { requestId: "forbidden" }), 403, "github_forbidden", /branch main/);
  github.state.reject = null;
  assert.deepEqual((await rules.getRuleSet("acorn-ui")).export.lastExport, exportedBefore);
  const writes = github.state.writes.length;
  await rejects(createDesignRuleRepository(createDesignRules(store, reviewer), reviewer, github.access).exportRuleSet("acorn-ui", { requestId: "reviewer" }), 403, "forbidden");
  assert.equal(github.state.writes.length, writes, "a reviewer never causes a commit");

  // Unknown when GitHub cannot be read or no access exists; unbound sets report not_bound without GitHub.
  github.state.unreachable = true;
  const unreachable = await repository.exportStatus("acorn-ui");
  assert.equal(unreachable.status, "unknown"); assert.match(unreachable.repository?.message ?? "", /HTTP 503/);
  github.state.unreachable = false;
  const offline = createDesignRuleRepository(rules, admin, null);
  const noAccess = await offline.exportStatus("acorn-ui");
  assert.equal(noAccess.status, "unknown"); assert.match(noAccess.repository?.message ?? "", /not configured/);
  await rejects(offline.exportRuleSet("acorn-ui", { requestId: "offline" }), 409, "github_unavailable");
  await rules.createRuleSet({ requestId: "unbound", name: "unbound" });
  assert.equal((await repository.exportStatus("unbound")).status, "not_bound");
  await rules.createRule("unbound", { requestId: "unbound-rule", rule: agentRule("forms/label") });
  await rejects(repository.exportRuleSet("unbound", { requestId: "unbound-export" }), 409, "not_bound");

  // Re-importing into an existing set replaces its rules in one import revision.
  github.put("main", "design/rules.json", ruleManifest("acorn-ui", [agentRule("forms/label")]));
  const reimport = await repository.importRuleSet({ requestId: "reimport", repository: "acme/design", repositoryId: 456, path: "design/rules.json", ruleSet: "acorn-ui" });
  assert.equal(reimport.created, false);
  assert.equal(reimport.body.ruleSet.ruleCount, 1);
  assert.equal((await rules.listRevisions("acorn-ui", { limit: 1 })).items[0].operation, "import");
  console.log("design rule repository import, export and drift self-check passed");
}
