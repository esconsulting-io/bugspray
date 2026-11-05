import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { suitePlanSchema, suiteProposalSchema } from "../apps/shared/suite-planning.js";
import { suiteCiRequestSchema, suiteCiResultSchema } from "../apps/shared/suite-ci.js";
import { RECORDS_SUITES } from "../apps/shared/records-pilot.js";
import { suiteCiRequestId, suiteCiValueDigest } from "../apps/server/src/suite-ci.js";
import { planningDigest, suitePlanningIdentity } from "../apps/server/src/suite-planning.js";

// Evaluation-only input. Never supplied to planning, persistence or execution APIs.
const adjudicationSchema = z.object({
  caseId: z.string().min(1),
  kind: z.enum(["natural_pr", "historical_revision", "controlled_mutation"]),
  candidate: z.string().regex(/^[a-f0-9]{40}$/),
  frozenCasesDigest: z.string().regex(/^[a-f0-9]{64}$/),
  coverageGaps: z.array(z.string()),
  failures: z.array(z.object({
    suiteId: z.enum(["syncly-smoke", "records-filter", "records-private-view"]),
    cause: z.enum(["verified_bug", "environment", "flaky", "unclassified"]),
    evidence: z.string().min(1), severity: z.enum(["critical", "high", "medium", "low", "unknown"]),
  }).strict()).refine(v => new Set(v.map(f => f.suiteId)).size === v.length),
}).strict();
const measurementSchema = z.object({
  planningLatencyMs: z.number().nonnegative().nullable(),
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(),
}).strict();

const equal = async (a: unknown, b: unknown, message: string) => assert.equal(await suiteCiValueDigest(a), await suiteCiValueDigest(b), message);
const sameIds = (a: string[], b: string[], message: string) => assert.deepEqual([...a].sort(), [...b].sort(), message);
async function receiptObservation(raw: unknown, plan: z.infer<typeof suitePlanSchema>, candidate: string) {
  const receipt = z.object({ request: suiteCiRequestSchema, result: suiteCiResultSchema }).parse(raw);
  const { request, result } = receipt;
  const { requestId, ...requestBody } = request;
  assert.equal(requestId, await suiteCiRequestId(requestBody), "CI request body digest mismatch");
  assert.equal(request.planId, plan.id, "Receipt must belong to this immutable plan");
  await equal(request.identity, plan.identity, "Candidate/base/inventory/input/policy mismatch");
  assert.equal(result.requestId, request.requestId, "Result request mismatch");
  assert.equal(result.attempt, request.attempt, "Result attempt mismatch");
  const artifact = new URL(result.artifactUrl);
  assert.equal(artifact.origin, "https://github.com");
  assert.equal(artifact.username + artifact.password + artifact.search + artifact.hash, "");
  assert.ok([`/${request.identity.scope.repository}/actions/runs/${result.runId}`, `/${request.identity.scope.repository}/actions/runs/${result.runId}/attempts/${result.runAttempt}`].includes(artifact.pathname.toLowerCase()), "Result link must identify the same repository/run/attempt");
  await equal(request.environment, result.before, "Full suite used another environment");
  await equal(result.before, result.after, "Environment changed during full suite");
  assert.ok(request.environment.services.some(s => s.service === "web" && s.source === "candidate" && s.servedCommit === candidate), "Environment must serve the exact candidate");
  sameIds(request.suiteIds, plan.observationSuiteIds, "Cannot evaluate a subset run");
  sameIds(request.selectedSuiteIds, plan.selectedSuites.map(s => s.suiteId), "Receipt selection differs from plan");
  sameIds(result.outcomes.map(o => o.suiteId), plan.observationSuiteIds, "Missing full-suite outcome");
  assert.ok(result.outcomes.every(o => o.tests === 1 && o.skipped === 0), "Each established scenario must execute once with zero skips");
  return { ...result, environmentDigest: await suiteCiValueDigest(result.before), trustedAdapterRevision: request.trustedAdapterRevision, evidenceScope: "historical_bound_receipt_not_current_authorization" };
}

// Historical local observations predate the CI bridge. They are never turned into receipts.
async function historicalObservation(raw: unknown, plan: z.infer<typeof suitePlanSchema>) {
  const sha = z.string().regex(/^[a-f0-9]{40}$/);
  const publication = z.object({ candidate: sha, runId: z.number().int().positive(), attempt: z.number().int().positive(), url: z.string().url(), artifactId: z.number().int().positive(), htmlDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
  const environment = z.object({ sessionId: z.string().min(1), deployed: z.object({ sha }).passthrough() }).passthrough();
  const report = z.object({
    evidenceKind: z.literal("controlled_browser_rehearsal_not_bugspray_receipt"),
    candidate: sha, manifestDigest: z.string(), apiCandidate: sha,
    mode: z.literal("observation"), canSkip: z.literal(false), canAutoMerge: z.literal(false),
    fullObservationSuiteIds: z.array(z.string()), blockers: z.array(z.string()).length(0),
    publicationBefore: publication, publicationAfter: publication,
    baseline: z.object({ candidate: sha, status: z.literal("verified") }).passthrough(),
    environmentBefore: environment, environmentAfter: environment,
    suites: z.array(z.object({ id: z.string(), status: z.enum(["passed", "failed"]), testsExecuted: z.literal(1), testsSkipped: z.literal(0) }).strict()),
  }).parse(raw);
  assert.equal(report.candidate, plan.identity.candidate.headCommit, "Historical source differs from planned source");
  assert.equal(report.manifestDigest, plan.identity.inventory.manifestDigest, "Historical inventory mismatch");
  assert.equal(report.baseline.candidate, report.candidate, "Historical baseline source mismatch");
  assert.equal(report.publicationBefore.candidate, report.candidate, "Historical publication source mismatch");
  assert.equal(report.environmentBefore.deployed.sha, report.apiCandidate, "Historical API source mismatch");
  await equal(report.publicationBefore, report.publicationAfter, "Historical publication changed");
  await equal(report.environmentBefore, report.environmentAfter, "Historical environment changed");
  sameIds(report.fullObservationSuiteIds, plan.observationSuiteIds, "Historical subset execution");
  sameIds(report.suites.map(s => s.id), plan.observationSuiteIds, "Historical outcomes incomplete");
  return {
    evidenceScope: "reconstructed_historical_model_vs_local_browser_observation_not_ci_receipt",
    runId: null, runAttempt: null, artifactUrl: null, trustedAdapterRevision: null,
    environmentDigest: await suiteCiValueDigest(report.environmentBefore),
    outcomes: report.suites.map(s => ({ suiteId: s.id, status: s.status, tests: s.testsExecuted, skipped: s.testsSkipped, durationMs: null, detail: "Historical local observation" })),
  };
}

export async function evaluateRecordsSelection(args: {
  planning: unknown; receipt?: unknown; historicalObservation?: unknown; adjudication: unknown; measurements?: unknown; cases?: unknown;
}) {
  const planning = z.object({ plan: suitePlanSchema, proposal: suiteProposalSchema.nullable(), diagnostics: z.array(z.string()) }).parse(args.planning);
  const { plan, proposal } = planning;
  const { id, ...body } = plan;
  assert.equal(id, await planningDigest(body), "Plan body digest mismatch");
  await equal(plan.identity, await suitePlanningIdentity(plan.input, plan.policy), "Derived planning identity mismatch");
  const truth = adjudicationSchema.parse(args.adjudication);
  const frozen = args.cases ?? JSON.parse(await readFile(new URL("./fixtures/records-selection-cases.json", import.meta.url), "utf8"));
  const cases = z.object({ frozenBeforeModelEvaluation: z.literal(true), cases: z.array(z.object({
    id: z.string(), candidate: z.string(), kind: adjudicationSchema.shape.kind,
    classification: z.enum(["verified_bug", "all_green", "unclassified", "coverage_gap"]), detectingSuiteIds: z.array(z.string()),
    severity: z.enum(["critical", "high", "medium", "low", "unknown"]).optional(),
  }).passthrough()) }).parse(frozen);
  assert.equal(truth.frozenCasesDigest, await suiteCiValueDigest(frozen), "Frozen case definitions changed");
  const definition = cases.cases.find(c => c.id === truth.caseId);
  assert.ok(definition, "Case was not frozen before model evaluation");
  assert.equal(definition.candidate, truth.candidate, "Frozen candidate differs");
  assert.equal(definition.kind, truth.kind, "Case kind differs");
  sameIds(truth.failures.filter(f => f.cause === "verified_bug").map(f => f.suiteId), definition.detectingSuiteIds, "Verified bug labels differ from frozen ground truth");
  for (const failure of truth.failures.filter(f => f.cause === "verified_bug")) assert.equal(failure.severity, definition.severity ?? "unknown", "Severity differs from frozen ground truth");
  assert.ok(definition.classification !== "coverage_gap", "A case without full-suite execution is a coverage gap, not a recall sample");
  const measurements = measurementSchema.parse(args.measurements ?? { planningLatencyMs: null, inputTokens: null, outputTokens: null, costUsd: null });
  assert.equal(truth.candidate, plan.identity.candidate.headCommit, "Ground truth candidate mismatch");
  sameIds(plan.observationSuiteIds, RECORDS_SUITES, "Require the complete established Records inventory");
  assert.ok((args.receipt !== undefined) !== (args.historicalObservation !== undefined), "Supply exactly one receipt or historical observation");
  const result = args.receipt !== undefined ? await receiptObservation(args.receipt, plan, truth.candidate) : await historicalObservation(args.historicalObservation, plan);
  const plannerIds = plan.selectedSuites.filter(s => s.reasons.some(r => r.source === "planner")).map(s => s.suiteId);
  const proposalAccepted = !!proposal && plan.plannerIssues.length === 0
    && await suiteCiValueDigest(proposal.identity) === await suiteCiValueDigest(plan.identity)
    && proposal.modelVersion === plan.modelVersion && proposal.promptVersion === plan.promptVersion
    && proposal.selections.every(s => RECORDS_SUITES.includes(s.suiteId));
  if (proposalAccepted) sameIds(proposal!.selections.map(s => s.suiteId), plannerIds, "Raw proposal differs from accepted planner reasons");
  else assert.equal(plannerIds.length, 0, "Missing or rejected raw proposal cannot have accepted planner reasons");
  for (const f of truth.failures) assert.equal(result.outcomes.find(o => o.suiteId === f.suiteId)?.status, "failed", "Adjudicated failure must actually fail");
  const failed = result.outcomes.filter(o => o.status === "failed");
  const unclassified = failed.filter(o => !truth.failures.some(f => f.suiteId === o.suiteId));
  const comparable = !result.outcomes.some(o => o.status === "blocked") && !unclassified.length && truth.failures.every(f => f.cause === "verified_bug");
  const detecting = truth.failures.filter(f => f.cause === "verified_bug").map(f => f.suiteId);
  const raw = proposal?.selections.map(s => s.suiteId) ?? null;
  const effective = plan.selectedSuites.map(s => s.suiteId);
  const mandatory = [...new Set([...plan.policy.smokeSuiteIds, ...plan.policy.dependencySuiteIds])];
  const usableRaw = proposalAccepted ? raw : null;
  const modelWithMandatory = usableRaw && [...new Set([...usableRaw, ...mandatory])];
  const missed = (ids: string[] | null) => ids && detecting.filter(id => !ids.includes(id));
  const recall = (ids: string[] | null) => comparable && detecting.length && ids ? (detecting.length - missed(ids)!.length) / detecting.length : null;
  return {
    schemaVersion: 1, caseId: truth.caseId, kind: truth.kind, frozenCasesDigest: truth.frozenCasesDigest,
    evidenceScope: result.evidenceScope, planId: plan.id, identity: plan.identity,
    runId: result.runId, runAttempt: result.runAttempt, artifactUrl: result.artifactUrl,
    environmentDigest: result.environmentDigest, trustedAdapterRevision: result.trustedAdapterRevision,
    modelVersion: plan.modelVersion, promptVersion: plan.promptVersion, exactDefinitions: plan.exactDefinitions,
    rawModelSuiteIds: raw, proposalAccepted, modelWithMandatorySuiteIds: modelWithMandatory, effectiveSuiteIds: effective,
    fullSuiteIds: plan.observationSuiteIds, fallback: plan.fallback, diagnostics: planning.diagnostics,
    policyBroadening: plan.decisions, plannerBlockers: plan.blockers,
    fullSuiteOutcomes: result.outcomes.map(({ detail: _detail, ...outcome }) => outcome),
    observationDigest: await suiteCiValueDigest(args.receipt ?? args.historicalObservation),
    comparable, verifiedBugDetectingSuiteIds: detecting,
    rawModelMisses: comparable ? missed(usableRaw) : null, rawModelRecall: recall(usableRaw),
    modelWithMandatoryMisses: comparable ? missed(modelWithMandatory) : null, modelWithMandatoryRecall: recall(modelWithMandatory),
    effectiveMisses: comparable ? missed(effective) : null, effectiveRecall: recall(effective),
    failures: truth.failures, unclassifiedFailureSuiteIds: unclassified.map(o => o.suiteId), coverageGaps: truth.coverageGaps,
    // Durations overlap fixture work and are not observed time/cost savings.
    fullSuiteSummedDurationMs: result.outcomes.every(o => o.durationMs !== null) ? result.outcomes.reduce((n, o) => n + (o.durationMs ?? 0), 0) : null,
    measuredSavingsMs: null, measurements, canSkip: false, canAutoMerge: false,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [planning, receipt, adjudication, output, measurements, historicalFlag] = process.argv.slice(2);
  assert.ok(planning && receipt && adjudication && output, "Usage: tsx scripts/evaluate-records-selection.ts planning.json receipt.json adjudication.json output.json [measurements.json] [--historical]");
  const read = async (path: string) => JSON.parse(await readFile(path, "utf8"));
  const result = await evaluateRecordsSelection({ planning: await read(planning), ...(historicalFlag === "--historical" ? { historicalObservation: await read(receipt) } : { receipt: await read(receipt) }), adjudication: await read(adjudication), ...(measurements ? { measurements: await read(measurements) } : {}) });
  await writeFile(output, JSON.stringify(result, null, 2) + "\n");
  console.log(`Wrote ${result.caseId}: comparable=${result.comparable}, modelRecall=${result.modelWithMandatoryRecall ?? "unknown"}, fallback=${result.fallback}`);
}
