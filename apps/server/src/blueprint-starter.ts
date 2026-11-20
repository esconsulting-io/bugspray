// STUB: replaced by the engine branch
import type { BlueprintContent, BlueprintKind } from "../../shared/blueprints.js";
import { blueprintKindLabels } from "../../shared/blueprints.js";

/** Stub scratch template: one required screenshot point and one sketch example for the kind. */
export function starterContentFor(kind: BlueprintKind): BlueprintContent {
  const template = { list: "list-side-panel", page: "settings", workspace: "workspace-split", step: "steps" } as const;
  return {
    name: `New ${blueprintKindLabels[kind].toLowerCase()} blueprint`, kind,
    useWhen: "Describe the screens this shape fits.",
    examples: [{ id: "sketch", verdict: "do", caption: "The basic shape of this blueprint.", image: { type: "sketch", template: template[kind] } }],
    checklist: [{ id: "main-shape", text: "The screen follows the basic shape shown in the sketch.", method: "screenshot", required: true, exampleId: "sketch" }],
    alternatives: []
  };
}

/** Stub library: one blueprint per kind. */
export function starterLibrary(): BlueprintContent[] {
  return [
    { ...starterContentFor("list"), name: "List with side panel", useWhen: "People work through a list and open one item at a time beside it." },
    { ...starterContentFor("page"), name: "Settings page", useWhen: "People change a group of settings and save them together." }
  ];
}
