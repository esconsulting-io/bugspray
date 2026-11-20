// STUB: replaced by the engine branch
import type { BlueprintJudge, EvaluateBlueprintCheck } from "../../shared/blueprints.js";
import type { ClefInvoker } from "./ui-review.js";

/** Stub evaluator: every point is unverified until the engine branch lands the real one. */
export const evaluateBlueprintCheck: EvaluateBlueprintCheck = async ({ content }) => content.checklist.map(point => ({
  pointId: point.id, pointText: point.text, method: point.method, required: point.required, outcome: "unverified",
  now: null, shouldBe: null, reason: "Bugspray cannot check this point yet.", imageId: null, region: null
}));

/** Stub judge: never decides. */
export function createClefBlueprintJudge(_invoke: ClefInvoker | undefined): BlueprintJudge {
  return async () => ({ decision: "unclear", confidence: 0 });
}
