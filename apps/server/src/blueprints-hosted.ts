import { createClefBlueprintJudge, evaluateBlueprintCheck } from "./blueprint-check.js";
import { starterContentFor, starterLibrary } from "./blueprint-starter.js";
import { r2BlueprintAssetStorage } from "./blueprints-assets.js";
import type { BlueprintDependencies } from "./blueprints.js";
import type { BugsprayBindings } from "./cloudflare-storage.js";
import type { ClefInvoker } from "./ui-review.js";

/** Hosted blueprints: images in R2 and Clef through the Workers AI binding (absent bindings leave Clef points unverified). */
export function hostedBlueprintDependencies(env: Pick<BugsprayBindings, "ARTIFACTS" | "AI">): BlueprintDependencies {
  const ai = env.AI;
  const invoke = ai && ((model, body, signal) => ai.run(model, body as never, { signal } as never)) as ClefInvoker;
  return { assets: r2BlueprintAssetStorage(env), evaluate: evaluateBlueprintCheck, judge: createClefBlueprintJudge(invoke),
    starter: { contentFor: starterContentFor, library: starterLibrary } };
}
