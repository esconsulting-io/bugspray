import assert from "node:assert/strict";
import { blueprintContentSchema, blueprintIdSchema, blueprintKinds, type BlueprintContent } from "../../shared/blueprints.js";
import { canonicalProbes, isCanonicalProbe } from "../../shared/canonical-probes.js";
import { starterBlueprintId, starterBlueprints, starterContentFor, starterInteractionProbes, starterLibrary } from "./blueprint-starter.js";

const library = starterLibrary();
const seeded = starterBlueprints();
const ids = new Set(seeded.map(item => item.id));

assert.deepEqual(library.map(item => item.name), [
  "List with side panel", "List with details in the row", "List that opens a full page", "List with a popup",
  "Settings page with split sections", "Page with tabs", "Long page with a side menu",
  "Editor with preview", "Side-by-side comparison",
  "Step-by-step flow", "Step-by-step flow with branches"
]);
assert.deepEqual([...new Set(library.map(item => item.kind))], ["list", "page", "workspace", "step"], "every kind is covered, in library order");

// IDs follow the server's seeding rule and are unique.
assert.equal(starterBlueprintId("List with side panel"), "bp_starter-list-with-side-panel");
assert.equal(starterBlueprintId("  Step-by-step flow!! "), "bp_starter-step-by-step-flow");
assert.equal(starterBlueprintId("A".repeat(60)).length, "bp_starter-".length + 40);
assert.equal(starterBlueprintId(`${"a".repeat(39)} b`), `bp_starter-${"a".repeat(39)}`, "a cut never leaves a trailing dash");
assert.equal(ids.size, library.length);
assert.deepEqual(seeded.map(item => item.content), library);

const checkContent = (content: BlueprintContent, label: string, { starter }: { starter: boolean }) => {
  blueprintContentSchema.parse(content);
  for (const id of ids) blueprintIdSchema.parse(id);
  const pointIds = new Set(content.checklist.map(point => point.id));
  const exampleIds = new Set(content.examples.map(example => example.id));
  assert.match(content.useWhen, /^Use this when /, `${label}: useWhen reads "Use this when…"`);
  assert.equal(content.useWhen.split(/[.!?](\s|$)/).filter(part => part.trim()).length <= 2, true, `${label}: useWhen is one sentence`);
  if (starter) {
    assert.ok(content.examples.some(example => example.verdict === "do"), `${label}: has a do example`);
    assert.ok(content.examples.some(example => example.verdict === "avoid"), `${label}: has an avoid example`);
  } else {
    assert.deepEqual(content.examples, [], `${label}: a new blueprint starts without placeholder examples`);
  }
  for (const example of content.examples) {
    assert.equal(example.image.type, "sketch", `${label}: starters use sketches`);
    if (example.pointId) assert.ok(pointIds.has(example.pointId), `${label}: example ${example.id} points at a real checklist point`);
  }
  for (const point of content.checklist) {
    if (point.exampleId) assert.ok(exampleIds.has(point.exampleId), `${label}: point ${point.id} names a real example`);
    // Plain language for product people: no rule codes, no engineering vocabulary.
    assert.doesNotMatch(point.text, /\b[PSBF]\d{2}\b|locator|aria|DOM|viewport|px\b/i, `${label}: ${point.id} is plain language`);
    if (point.method === "interaction") {
      assert.ok(point.probe && isCanonicalProbe(point.probe), `${label}: interaction point ${point.id} names a probe that can prove it`);
    }
  }
  assert.ok(content.checklist.some(point => point.method === "phone" && point.required), `${label}: has a required phone point`);
  if (starter) {
    assert.ok(content.checklist.length >= 5 && content.checklist.length <= 8, `${label}: 5–8 checklist points (has ${content.checklist.length})`);
    assert.ok(content.alternatives.length >= 1, `${label}: has alternatives`);
    for (const alternative of content.alternatives) {
      assert.ok(ids.has(alternative.blueprintId), `${label}: alternative ${alternative.blueprintId} is a starter`);
      assert.notEqual(alternative.blueprintId, starterBlueprintId(content.name), `${label}: no alternative points at itself`);
    }
  }
};

for (const content of library) checkContent(content, content.name, { starter: true });

// Every starter is reachable as somebody's alternative, so the library has no dead ends.
const reachable = new Set(library.flatMap(content => content.alternatives.map(alternative => alternative.blueprintId)));
for (const id of ids) assert.ok(reachable.has(id), `${id} is offered as an alternative somewhere`);

// Interaction points map to canonical probes the checker uses.
for (const [pointId, probe] of Object.entries(starterInteractionProbes)) {
  assert.ok(isCanonicalProbe(probe), `${pointId}: ${probe} is a canonical probe`);
  assert.ok(canonicalProbes[probe].version >= 1);
}
// The same point ID means the same check everywhere it appears.
const methodsById = new Map<string, Set<string>>();
for (const content of [...library, ...blueprintKinds.map(starterContentFor)]) for (const point of content.checklist) {
  methodsById.set(point.id, (methodsById.get(point.id) ?? new Set()).add(point.method));
}
for (const [id, methods] of methodsById) assert.equal(methods.size, 1, `${id} keeps one check method`);

// Start from scratch: a template for every kind, matching its kind, with no alternatives to dangle.
for (const kind of blueprintKinds) {
  const content = starterContentFor(kind);
  assert.equal(content.kind, kind);
  assert.deepEqual(content.alternatives, []);
  assert.ok(content.checklist.length >= 4, `${kind}: scratch template has a starter checklist`);
  checkContent(content, `scratch ${kind}`, { starter: false });
}

// Callers get copies: editing one never changes the next.
starterLibrary()[0].checklist.length = 0;
starterContentFor("list").checklist.length = 0;
assert.ok(starterLibrary()[0].checklist.length > 0);
assert.ok(starterContentFor("list").checklist.length > 0);

console.log(`blueprint-starter self-check passed (${library.length} starters)`);
