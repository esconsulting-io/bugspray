import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { registeredSuitesPolicySchema, registeredSuiteRunTitle, registeredSuiteArtifact } from "../../shared/registered-suites.js";
import type { SuiteInventory } from "../../shared/suite-registry.js";
import { registryDigest } from "./suite-registry.js";
import { planSuites } from "./suite-planning.js";
import type { GitHubAppConfig } from "./github-app.js";

// Synthetic offline fixture for a non-Syncly tenant and repository; no real GitHub or workflow is reached.
export const FIXTURE_API = "https://github.registered-suites.self-check";
export const FIXTURE_REPOSITORY = { id: 1236490570, fullName: "esconsulting-io/agentflow" };
export const FIXTURE_INSTALLATION = 180478993;
export const FIXTURE_BOT = { id: 4242, login: "bugspray[bot]", type: "Bot" };

export async function registeredSuitesFixture(time = Date.now()) {
  const candidate = "a".repeat(40), baseCommit = "b".repeat(40), runnerCommit = "d".repeat(40);
  const policy = registeredSuitesPolicySchema.parse({ ...JSON.parse(readFileSync(new URL("../../../docs/examples/automatic-execution-policy.registered-suites.v3.json", import.meta.url), "utf8")),
    enabled: true, repositoryId: FIXTURE_REPOSITORY.id, dispatcher: FIXTURE_BOT });
  const scope = policy.scope;
  const manifest = { schemaVersion: 1 as const, repository: scope.repository, productId: scope.productId,
    suites: [...policy.observationSuiteIds, "unlisted-slow"].map(id => ({ id, name: id, description: "Synthetic registered suite", workflowIds: [],
      runner: { provider: "github-actions" as const, workflow: policy.runner.workflow, job: policy.runner.job, suite: id }, fixtures: [],
      environment: [{ service: policy.serviceId, revision: "candidate" as const, description: "Candidate checkout" }] })) };
  const binding = { candidateCommit: candidate, manifestPath: ".bugspray/suites.json", manifestDigest: await registryDigest(JSON.stringify(manifest)) };
  const full: SuiteInventory = { ...scope, ...binding, id: await registryDigest(JSON.stringify([scope.workspaceId, scope.repository, scope.productId, binding.candidateCommit, binding.manifestPath, binding.manifestDigest])), importedAt: new Date(time).toISOString(), manifest, catalogResolution: "not_requested" };
  const inventory: SuiteInventory = { ...full, manifest: { ...manifest, suites: manifest.suites.filter(s => policy.observationSuiteIds.includes(s.id)) } };
  const catalog = { scope, status: "available" as const, omittedWorkflowCount: 0, items: [] };
  const input = { schemaVersion: 1 as const, version: "synthetic-registered-suites", scope, candidate: { headCommit: candidate, baseCommit }, inventory: binding, inventoryId: inventory.id,
    changes: [], acceptanceCriteria: ["Synthetic fixture only"], catalog, uncertainties: [], evidence: [], exactDefinitions: [], budgets: { planningTokens: 1000, explorationSeconds: 0 } };
  const planningPolicy = { schemaVersion: 1 as const, version: "synthetic-only", revision: runnerCommit, scope, smokeSuiteIds: policy.mandatorySuiteIds, dependencySuiteIds: [], fallbackSuiteIds: policy.observationSuiteIds };
  const plan = await planSuites({ input, policy: planningPolicy, readInventory: async () => inventory, readCatalog: async () => catalog, planner: { status: "unavailable", reason: "sampling_host_unavailable" } });
  const config: GitHubAppConfig = { appId: "77", slug: "bugspray", apiUrl: FIXTURE_API, webhookSecret: "",
    privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
  return { time, candidate, runnerCommit, policy, scope, full, inventory, plan, config };
}

/** A stored (uncompressed) single-file ZIP, the shape GitHub serves for a one-file artifact. */
export function storedZip(name: string, text: string) {
  const data = Buffer.from(text), file = Buffer.from(name);
  let crc = 0xffffffff;
  for (const byte of data) { crc ^= byte; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0); }
  crc = (crc ^ 0xffffffff) >>> 0;
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(file.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(file.length, 28);
  const offset = local.length + file.length + data.length;
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(central.length + file.length, 12); end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([local, file, data, central, file, end]));
}

export type FakeCheckRun = { id: number; name: string; external_id: string; status: string; conclusion: string | null; head_sha: string;
  output?: { title: string; summary: string; text?: string } };

/** Answers POST /check-runs or PATCH /check-runs/{id} against an in-memory list; undefined for any other request. */
export function fakeCheckRunWrite<C extends FakeCheckRun>(checks: C[], path: string, method: string, body: Record<string, unknown> | null): Response | undefined {
  const written = applyFakeCheckRun(checks, path, method, body);
  return written && Response.json(written, { status: method === "POST" ? 201 : 200 });
}
function applyFakeCheckRun<C extends FakeCheckRun>(checks: C[], path: string, method: string, body: Record<string, unknown> | null): C | undefined {
  const fields = { status: String(body?.status), conclusion: (body?.conclusion as string) ?? null, external_id: String(body?.external_id),
    ...(body?.output ? { output: body.output as FakeCheckRun["output"] } : {}) };
  if (path === "/check-runs" && method === "POST") {
    const check = { id: 900 + checks.length, name: String(body?.name), head_sha: String(body?.head_sha), ...fields } as C;
    checks.push(check); return check;
  }
  const patch = /^\/check-runs\/([0-9]+)$/.exec(path);
  const check = patch && method === "PATCH" ? checks.find(c => c.id === Number(patch[1])) : undefined;
  // Like GitHub, a PATCH changes only the fields it sends.
  return check ? Object.assign(check, Object.fromEntries(Object.entries(fields).filter(([key]) => body && key in body))) : undefined;
}

/** Routes every fetch to `origin` through `handler` (JSON bodies parsed); returns the restore function. */
export function installFakeFetch(origin: string, handler: (url: URL, method: string, body: Record<string, unknown> | null) => Promise<Response>) {
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== origin) return original(input, init);
    return handler(url, (init?.method || "GET").toUpperCase(), init?.body ? JSON.parse(String(init.body)) : null);
  };
  return () => { globalThis.fetch = original; };
}

export type FakeRun = { id: number; path: string; event: string; created_at: string; head_sha: string; head_branch: string; display_title: string; status: string; conclusion: string | null;
  run_attempt: number; repository: { id: number; full_name: string }; actor: typeof FIXTURE_BOT; triggering_actor: typeof FIXTURE_BOT };

/** In-memory GitHub for one repository: PRs, main, workflow dispatch and runs, artifacts and check runs. */
export function fakeGitHub(f: Awaited<ReturnType<typeof registeredSuitesFixture>>) {
  const state = {
    preflight: { enabled: true, manifestPath: "ci/checks.toml", command: "make preflight", eligibleChecks: [...f.policy.observationSuiteIds] },
    manifest: "synthetic checks manifest\n", tree: "e".repeat(40), merge: "c".repeat(40), parent: f.plan.identity.candidate.baseCommit,
    main: f.runnerCommit,
    pr: { number: 42, state: "open", draft: false, base: { ref: "main", repo: { id: FIXTURE_REPOSITORY.id } }, head: { sha: f.candidate, repo: { id: FIXTURE_REPOSITORY.id } }, labels: [] as { name: string }[] },
    runs: [] as FakeRun[], dispatches: [] as Record<string, string>[], reports: new Map<number, string>(),
    checks: [] as FakeCheckRun[],
    tokens: [] as Record<string, unknown>[], calls: [] as string[],
    // Files a later main changed since the earlier one (the compare API). Default: the runner workflow, so a move is a runner change.
    mainChanges: [f.policy.runner.workflow] as string[]
  };
  const repo = `/repos/${FIXTURE_REPOSITORY.fullName}`;
  const handler = async (url: URL, method: string, body: Record<string, unknown> | null): Promise<Response> => {
    state.calls.push(`${method} ${url.pathname}`);
    if (url.pathname === `/app/installations/${FIXTURE_INSTALLATION}/access_tokens`) { state.tokens.push(body ?? {}); return Response.json({ token: "installation-token" }, { status: 201 }); }
    const path = url.pathname.startsWith(repo) ? url.pathname.slice(repo.length) : null;
    if (path === null) return Response.json({ message: "Not Found" }, { status: 404 });
    if (path === "") return Response.json({ id: FIXTURE_REPOSITORY.id, default_branch: "main" });
    if (path === "/git/ref/heads/main") return Response.json({ object: { sha: state.main, type: "commit" } });
    if (path === `/pulls/${state.pr.number}`) return Response.json({ ...state.pr, merge_commit_sha: state.merge,
      base: { ...state.pr.base, sha: f.plan.identity.candidate.baseCommit } });
    if (path === `/git/commits/${state.merge}`) return Response.json({ sha: state.merge, tree: { sha: state.tree },
      parents: [{ sha: state.parent }, { sha: state.pr.head.sha }] });
    for (const [commit, dir, name, text, digit] of [
      [state.main, ".bugspray", "preflight.json", JSON.stringify(state.preflight), "1"],
      [state.merge, "ci", "checks.toml", state.manifest, "2"]
    ]) {
      const folder = digit.repeat(40), blob = digit.repeat(39) + "f";
      if (path === `/git/trees/${commit}`) return Response.json({ tree: [{ path: dir, type: "tree", mode: "040000", sha: folder }] });
      if (path === `/git/trees/${folder}`) return Response.json({ tree: [{ path: name, type: "blob", mode: "100644", sha: blob, size: text.length }] });
      if (path === `/git/blobs/${blob}`) return new Response(text);
    }
    if (path === "/pulls") return Response.json(Number(url.searchParams.get("page")) === 1 ? [state.pr] : []);
    if (path === `/actions/workflows/${f.policy.runner.workflow.split("/").at(-1)}/dispatches` && method === "POST") {
      const inputs = (body?.inputs ?? {}) as Record<string, string>;
      state.dispatches.push(inputs);
      state.runs.unshift({ id: 7000 + state.runs.length, path: f.policy.runner.workflow, event: "workflow_dispatch", created_at: new Date(f.time).toISOString(), head_sha: state.main, head_branch: String(body?.ref),
        display_title: registeredSuiteRunTitle(JSON.parse(inputs.request_json).requestId), status: "queued", conclusion: null, run_attempt: 1, repository: { id: FIXTURE_REPOSITORY.id, full_name: FIXTURE_REPOSITORY.fullName }, actor: FIXTURE_BOT, triggering_actor: FIXTURE_BOT });
      return new Response(null, { status: 204 });
    }
    if (path === `/actions/workflows/${f.policy.runner.workflow.split("/").at(-1)}/runs`) return Response.json({ workflow_runs: state.runs });
    const compare = /^\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(path);
    if (compare) return Response.json(compare[1] === compare[2] ? { status: "identical", behind_by: 0, files: [] } : { status: "ahead", behind_by: 0, files: state.mainChanges.map(filename => ({ filename })) });
    const cancel = /^\/actions\/runs\/([0-9]+)\/cancel$/.exec(path);
    if (cancel && method === "POST") {
      const found = state.runs.find(r => r.id === Number(cancel[1])); if (!found) return Response.json({ message: "Not Found" }, { status: 404 });
      if (found.status === "completed") return Response.json({ message: "Cannot cancel a completed run" }, { status: 409 });
      found.status = "completed"; found.conclusion = "cancelled"; return new Response(null, { status: 202 });
    }
    const run = /^\/actions\/runs\/([0-9]+)(\/artifacts)?$/.exec(path);
    if (run) {
      const found = state.runs.find(r => r.id === Number(run[1])); if (!found) return Response.json({ message: "Not Found" }, { status: 404 });
      if (!run[2]) return Response.json(found);
      const report = state.reports.get(found.id), requestId = found.display_title.split(" ").at(-1)!;
      return Response.json({ artifacts: report ? [{ id: found.id + 1, name: registeredSuiteArtifact(requestId), expired: false, size_in_bytes: report.length }] : [] });
    }
    const artifact = /^\/actions\/artifacts\/([0-9]+)(\/zip)?$/.exec(path);
    if (artifact) {
      const runId = Number(artifact[1]) - 1, report = state.reports.get(runId) ?? "";
      return artifact[2] ? new Response(storedZip("result.json", report)) : Response.json({ id: Number(artifact[1]), expired: false, size_in_bytes: report.length, workflow_run: { id: runId } });
    }
    if (/^\/commits\/[0-9a-f]{40}\/check-runs$/.test(path)) return Response.json({ check_runs: state.checks.filter(c => path.includes(c.head_sha)).map(c => ({ ...c, app: { id: 77 } })) });
    return fakeCheckRunWrite(state.checks, path, method, body) ?? Response.json({ message: `Unexpected ${method} ${url.pathname}` }, { status: 418 });
  };
  /** Installs the fake for GitHub's origin and returns the restore function. */
  const install = () => installFakeFetch(FIXTURE_API, handler);
  /** Completes the newest run, optionally uploading the runner's result with the environment it observed. */
  function complete(conclusion: string, outcomes?: { suiteId: string; status: string; tests: number; skipped?: number }[], observed?: (environment: Record<string, unknown>) => Record<string, unknown>) {
    const run = state.runs[0]; run.status = "completed"; run.conclusion = conclusion;
    const request = JSON.parse(state.dispatches[state.runs.length - 1 - state.runs.indexOf(run)].request_json), environment = observed ? observed(request.environment) : request.environment;
    if (outcomes) state.reports.set(run.id, JSON.stringify({ schemaVersion: 1, requestId: request.requestId, attempt: request.attempt, runId: String(run.id), runAttempt: run.run_attempt,
      artifactUrl: `https://github.com/${FIXTURE_REPOSITORY.fullName}/actions/runs/${run.id}/attempts/${run.run_attempt}`, before: request.environment, after: environment,
      outcomes: outcomes.map(o => ({ skipped: 0, durationMs: 5, detail: "Synthetic offline result", ...o })) }));
    return run;
  }
  return { state, install, complete };
}
