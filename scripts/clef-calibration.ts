// Grade labelled copy examples with the live Clef and show how each candidate confidence threshold would decide
// them. Use it before changing a project's clefMinConfidence: only designer-reviewed examples justify a change.
//
//   BUGSPRAY_UI_REVIEW_LIVE_ACCOUNT=<account id> pnpm clef:calibrate [--examples reviewed.json]
//
// --examples takes a JSON array shaped like copyExamples in apps/server/src/ui-review-copy-examples.ts, with
// reviewedBy "designer" on each example designers agreed on. Without it the built-in synthetic examples run.
import { readFile } from "node:fs/promises";
import { copyExamples, copyRuleManifest, summarizeCalibration, type CalibrationDecision, type CopyExample } from "../apps/server/src/ui-review-copy-examples.js";
import { connectLiveAi } from "../apps/server/src/ui-review-self-check-helpers.js";
import { evaluateWithClef, type ClefInvoker } from "../apps/server/src/ui-review.js";

const accountId = process.env.BUGSPRAY_UI_REVIEW_LIVE_ACCOUNT;
if (!accountId) {
  console.error("Set BUGSPRAY_UI_REVIEW_LIVE_ACCOUNT to the Cloudflare account whose Workers AI runs Clef.");
  process.exit(1);
}
const file = process.argv[process.argv.indexOf("--examples") + 1];
const examples: CopyExample[] = process.argv.includes("--examples") ? JSON.parse(await readFile(file, "utf8")) : copyExamples;
const live = await connectLiveAi(accountId);
try {
  const invoke: ClefInvoker = (model, input) => live.ai.run(model, input);
  const decisions: (CalibrationDecision & { pass?: number })[] = [];
  for (const example of examples) {
    const rule = copyRuleManifest.rules.find(item => item.id === example.ruleId);
    if (rule?.enforcement !== "judge") throw new Error(`Example ${example.id} names ${example.ruleId}, which is not a judge rule here.`);
    const text = Object.entries(example.text).map(([id, value]) => ({ id, text: value }));
    const states = Object.entries(example.states ?? {}).map(([id, { state, value }]) => ({ id, state, value }));
    // Threshold 0 returns Clef's own decision; summarizeCalibration applies each candidate threshold afterwards.
    const outcome = await evaluateWithClef(rule.judge, text, [], 0, invoke, states);
    const judge = outcome.judge as { choice: CalibrationDecision["choice"]; confidence: number; probabilities?: Record<string, number> } | undefined;
    if (!judge) { console.error(`${example.id}: ${String(outcome.reason)}`); continue; }
    decisions.push({ exampleId: example.id, choice: judge.choice, confidence: judge.confidence, pass: judge.probabilities?.pass });
  }
  console.table(decisions.map(decision => ({ ...decision, expected: examples.find(example => example.id === decision.exampleId)?.expected })));
  const summary = summarizeCalibration(examples, decisions);
  console.table(summary.rows);
  console.log(summary.note);
} finally {
  await live.close();
}
