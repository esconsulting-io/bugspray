// Checks the draft rule explanations in docs/design/design-rule-explanations.json, which the rule owner reviews
// before they are applied to a workspace. Each draft must be a valid rule explanation in the agreed shape: two to
// four short sentences, one "For example", no enforcement-tier jargon.
//
// With the consumer checkouts present it also checks that every manifest rule has exactly one draft and that each
// rule still parses with its draft added:
//
//   ACORN_CHECKOUT=../agentflow-ui-neutral APP_CHECKOUT=../agentflow-standalone-app tsx scripts/design-rule-explanations-self-check.ts
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { designRuleManifestSchema, designRuleSchema } from "../apps/shared/design-rules.js";

type Drafts = { manifests: { repository: string; path: string; commit: string; explanations: Record<string, { source: string; explanation: string }> }[] };

const root = path.resolve(import.meta.dirname, "..");
const drafts = JSON.parse(readFileSync(path.join(root, "docs/design/design-rule-explanations.json"), "utf8")) as Drafts;
const checkouts: Record<string, string | undefined> = {
  "esconsulting-io/agentflow-ui-neutral": process.env.ACORN_CHECKOUT,
  "esconsulting-io/agentflow-standalone-app": process.env.APP_CHECKOUT
};
const explanationSchema = designRuleSchema.options[0].shape.explanation;
// Quoted UI copy can hold its own full stops; count the sentences around it.
const sentences = (text: string) => text.replace(/“[^”]*”/g, "“…”").split(/(?<=[.!?])\s+(?=[A-Z“])/).length;
const jargon = /\b(?:lint|eslint|stylelint|probe|judge|Clef|appliesTo|enforcement|review_ui|select_ui_rules)\b/i;

let total = 0;
for (const manifest of drafts.manifests) {
  assert.match(manifest.commit, /^[a-f0-9]{40}$/, `${manifest.repository} records the commit its drafts were written from`);
  for (const [id, { explanation }] of Object.entries(manifest.explanations)) {
    total++;
    assert.ok(explanationSchema.safeParse(explanation).success, `${id}: a valid rule explanation`);
    const count = sentences(explanation);
    assert.ok(count >= 2 && count <= 4, `${id}: ${count} sentences; use two to four`);
    assert.equal(explanation.match(/\bFor example\b/g)?.length, 1, `${id}: exactly one "For example"`);
    assert.doesNotMatch(explanation, jargon, `${id}: plain words, no enforcement-tier jargon`);
  }
  const checkout = checkouts[manifest.repository];
  if (!checkout || !existsSync(path.join(checkout, manifest.path))) continue;
  const { rules } = designRuleManifestSchema.parse(JSON.parse(readFileSync(path.join(checkout, manifest.path), "utf8")));
  assert.deepEqual(Object.keys(manifest.explanations).sort(), rules.map(rule => rule.id).sort(), `${manifest.repository}: one draft per rule`);
  for (const rule of rules) {
    const drafted = manifest.explanations[rule.id];
    assert.equal(drafted.source, rule.source, `${rule.id}: drafted from its linked source`);
    const { explanation, ...rest } = designRuleSchema.parse({ ...rule, explanation: drafted.explanation });
    assert.equal(explanation, drafted.explanation);
    assert.deepEqual(rest, designRuleSchema.parse(rule), `${rule.id}: adding the explanation changes nothing else`);
  }
  console.log(`${manifest.repository}: ${rules.length} rules match their drafts.`);
}
console.log(`Design rule explanation drafts passed (${total} drafts).`);
