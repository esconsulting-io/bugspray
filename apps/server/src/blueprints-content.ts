import {
  blueprintContentSchema, blueprintKindLabels, checkMethodLabels,
  type BlueprintChange, type BlueprintContent, type BlueprintRef, type ResolvedBlueprintContent
} from "../../shared/blueprints.js";
import { canonicalJson } from "./design-rules-content.js";

/** Stored content was validated on write; parse restores schema key order. */
export const storedContent = (json: unknown): BlueprintContent => blueprintContentSchema.parse(JSON.parse(String(json)));

/** Seeded starters keep these IDs so they can name each other; the starter library owns the scheme. */
export { starterBlueprintId } from "./blueprint-starter.js";
export const randomId = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;

const pointLabel = (index: number) => `point ${String(index + 1).padStart(2, "0")}`;
const quote = (text: string) => `“${text.length > 80 ? `${text.slice(0, 77)}…` : text}”`;
const verdictWords = { do: "an example to follow", avoid: "an example to avoid" } as const;
const same = (a: unknown, b: unknown) => canonicalJson(a ?? null) === canonicalJson(b ?? null);

/** What `after` changes against `before` (a blueprint's own content), in plain words. A first publish has no `before`. */
export function blueprintChanges(before: BlueprintContent | null, after: BlueprintContent): BlueprintChange[] {
  if (!before) return [{ kind: "details", summary: "First published version." }];
  const changes: BlueprintChange[] = [];
  const add = (kind: BlueprintChange["kind"], summary: string) => changes.push({ kind, summary });
  if (before.name !== after.name) add("details", `Renamed to ${quote(after.name)}.`);
  if (before.kind !== after.kind) add("details", `Moved to ${blueprintKindLabels[after.kind]}.`);
  if (before.useWhen !== after.useWhen) add("details", "Reworded when to use it.");

  const oldPoints = new Map(before.checklist.map((point, index) => [point.id, { point, index }]));
  after.checklist.forEach((point, index) => {
    const old = oldPoints.get(point.id)?.point, label = pointLabel(index);
    if (!old) return add("checklist", `Added ${label}: ${quote(point.text)}.`);
    if (old.text !== point.text) add("checklist", `Reworded ${label}.`);
    if (old.method !== point.method) add("checklist", `${label[0].toUpperCase()}${label.slice(1)} is now checked this way: ${checkMethodLabels[point.method]}.`);
    if (old.required !== point.required) add("checklist", `Made ${label} ${point.required ? "required" : "optional"}.`);
    if (old.pass !== point.pass) add("checklist", point.pass ? `Moved ${label} to the ${point.pass} pass.` : `${label[0].toUpperCase()}${label.slice(1)} now follows its check method's pass.`);
    if (old.exampleId !== point.exampleId) add("checklist", `Changed the example for ${label}.`);
  });
  const kept = new Set(after.checklist.map(point => point.id));
  for (const { point, index } of oldPoints.values()) if (!kept.has(point.id)) add("checklist", `Removed ${pointLabel(index)}: ${quote(point.text)}.`);
  const order = (items: { id: string }[]) => items.map(item => item.id).filter(id => oldPoints.has(id) && kept.has(id));
  if (!same(order(before.checklist), order(after.checklist))) add("checklist", "Reordered the checklist.");

  const oldExamples = new Map(before.examples.map(example => [example.id, example]));
  for (const example of after.examples) {
    const old = oldExamples.get(example.id);
    if (!old) { add("example", `Added ${verdictWords[example.verdict]}: ${quote(example.caption)}.`); continue; }
    if (old.verdict !== example.verdict) add("example", `Turned ${quote(example.caption)} into ${verdictWords[example.verdict]}.`);
    if (old.caption !== example.caption) add("example", `Rewrote the caption ${quote(example.caption)}.`);
    if (!same(old.image, example.image)) add("example", `Replaced the picture for ${quote(example.caption)}.`);
    if (old.pointId !== example.pointId) add("example", `Changed which point ${quote(example.caption)} illustrates.`);
  }
  for (const old of before.examples) if (!after.examples.some(example => example.id === old.id)) add("example", `Removed ${verdictWords[old.verdict]}: ${quote(old.caption)}.`);

  const oldAlternatives = new Map(before.alternatives.map(alternative => [alternative.blueprintId, alternative]));
  for (const alternative of after.alternatives) {
    const old = oldAlternatives.get(alternative.blueprintId);
    if (!old) add("alternative", `Added an alternative for when ${quote(alternative.when)}.`);
    else if (old.when !== alternative.when) add("alternative", `Reworded when to use an alternative: ${quote(alternative.when)}.`);
  }
  for (const old of before.alternatives) if (!after.alternatives.some(alternative => alternative.blueprintId === old.blueprintId)) add("alternative", `Removed the alternative for when ${quote(old.when)}.`);
  return changes;
}

/** True when `after` adds a checklist point or changes one, so screens checked before it need a fresh check. */
export function checklistNeedsRecheck(before: BlueprintContent | null, after: BlueprintContent) {
  const old = new Map((before?.checklist ?? []).map(point => [point.id, point]));
  return after.checklist.some(point => !same(old.get(point.id), point));
}

/**
 * Own content plus the parent's published content for a specific version: parent items come first and carry
 * inheritedFrom. Example images become URLs; alternatives carry a ref (null when the blueprint no longer exists).
 */
export function resolveContent(own: BlueprintContent, parent: { ref: BlueprintRef; content: BlueprintContent } | null,
  refOf: (id: string) => BlueprintRef | null, assetUrl: (assetId: string) => string): ResolvedBlueprintContent {
  const inherited = parent ? { inheritedFrom: parent.ref } : {};
  const example = (item: BlueprintContent["examples"][number]) => ({ ...item, imageUrl: item.image.type === "asset" ? assetUrl(item.image.assetId) : null });
  const alternative = (item: BlueprintContent["alternatives"][number]) => ({ ...item, blueprint: refOf(item.blueprintId) });
  return {
    name: own.name, kind: own.kind, useWhen: own.useWhen,
    checklist: [...(parent?.content.checklist ?? []).map(point => ({ ...point, ...inherited })), ...own.checklist],
    examples: [...(parent?.content.examples ?? []).map(item => ({ ...example(item), ...inherited })), ...own.examples.map(example)],
    alternatives: [...(parent?.content.alternatives ?? []).map(item => ({ ...alternative(item), ...inherited })), ...own.alternatives.map(alternative)]
  };
}
