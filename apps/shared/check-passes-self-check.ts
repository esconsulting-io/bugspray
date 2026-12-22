import assert from "node:assert/strict";
import { canonicalProbes, type CanonicalProbeId } from "./canonical-probes.js";
import {
  checkPassOf, checkPasses, checkPassSchema, NARROW_WIDTH_DEFAULT, PHONE_MAX_WIDTH, passesRequestSchema, pageSettingsRequestSchema,
  resolvePasses, resolveSettings, rulePassOf, samePasses
} from "./check-passes.js";
import { designRuleSchema } from "./design-rules.js";
import { checklistPointSchema } from "./blueprints.js";

/** Check passes: the pass every canonical probe and check method derives, request shorthands and validation. */

// Every canonical probe has a pass, and the ones that are not shape are exactly these.
const expected: Partial<Record<CanonicalProbeId, string>> = {
  "dismiss-returns-focus": "keyboard", "dialog-restores-focus": "keyboard", "keyboard-opens-record": "keyboard",
  "focus-indicator-visible": "keyboard",
  "row-opens-record": "micro", "disabled-when-unavailable": "micro", "return-preserves-context": "micro",
  "pending-action-blocks-repeat": "micro", "drawer-header-scroll-fade": "micro",
  "no-horizontal-overflow": "phone"
};
for (const probe of Object.keys(canonicalProbes) as CanonicalProbeId[]) {
  const pass = expected[probe] ?? "shape";
  assert.equal(checkPassOf({ method: "interaction", probe }), pass, `${probe} is ${pass}`);
  assert.equal(rulePassOf({ enforcement: "probe", probe: { id: probe } }), pass, `a ${probe} rule is ${pass}`);
}
assert.equal(checkPassOf({ probe: "destructive-opens-confirmation" }), "shape");
assert.equal(checkPassOf({ probe: "failed-load-shows-error" }), "shape");
assert.equal(checkPassOf({ probe: "invalid-field-revealed" }), "shape");
assert.equal(checkPassOf({ probe: "not-a-canonical-probe" }), "shape", "an unknown probe is shape");

// no-horizontal-overflow follows its width target: the helper's 360 default and anything up to 480 is phone.
assert.equal(NARROW_WIDTH_DEFAULT, 360);
assert.equal(checkPassOf({ probe: "no-horizontal-overflow", width: PHONE_MAX_WIDTH }), "phone");
assert.equal(checkPassOf({ probe: "no-horizontal-overflow", width: PHONE_MAX_WIDTH + 1 }), "shape");
assert.equal(checkPassOf({ probe: "no-horizontal-overflow", width: 1024 }), "shape");

// Check methods: phone is phone; screenshot, wording and an interaction without a probe are shape.
assert.equal(checkPassOf({ method: "phone" }), "phone");
for (const method of ["screenshot", "wording", "interaction"]) assert.equal(checkPassOf({ method }), "shape", method);
// Lint, judge and agent rules are shape; a declared pass always wins.
for (const enforcement of ["lint", "judge", "agent"]) assert.equal(rulePassOf({ enforcement }), "shape", enforcement);
assert.equal(checkPassOf({ method: "phone", pass: "shape" }), "shape");
assert.equal(checkPassOf({ method: "interaction", probe: "row-opens-record", pass: "keyboard" }), "keyboard");
assert.equal(rulePassOf({ enforcement: "judge", pass: "micro" }), "micro");

// Request shorthands: refine is keyboard and micro (not phone); all and omitted are every pass; order is canonical.
assert.deepEqual(resolvePasses(undefined), [...checkPasses]);
assert.deepEqual(resolvePasses([]), [...checkPasses]);
assert.deepEqual(resolvePasses(["all"]), ["shape", "phone", "keyboard", "micro"]);
assert.deepEqual(resolvePasses(["refine"]), ["keyboard", "micro"]);
assert.deepEqual(resolvePasses(["micro", "shape", "refine"]), ["shape", "keyboard", "micro"]);
assert.deepEqual(resolvePasses(["phone"]), ["phone"]);
assert.ok(samePasses(resolvePasses(["refine", "shape"]), ["shape", "keyboard", "micro"]));
assert.ok(!samePasses(resolvePasses(["shape"]), resolvePasses(undefined)));
assert.deepEqual(resolveSettings(undefined), ["desk", "phone"]);
assert.deepEqual(resolveSettings(["wall", "desk", "wall"]), ["desk", "wall"]);

// Validation names what was wrong and what to use instead.
const message = (result: { success: boolean; error?: { issues: { message: string }[] } }) => result.error?.issues.map(issue => issue.message).join(" ") ?? "";
assert.match(message(passesRequestSchema.safeParse(["shape", "tablet"])), /"tablet" is not a check pass\. Use shape, phone, keyboard, micro, refine \(keyboard and micro\) or all\./);
assert.equal(passesRequestSchema.safeParse([]).success, false, "an empty passes list is refused; omit it to run every pass");
assert.match(message(pageSettingsRequestSchema.safeParse(["kiosk"])), /"kiosk" is not a page setting\. Use desk, phone or wall\./);
assert.match(message(checkPassSchema.safeParse("refine")), /"refine" is not a check pass\. Use shape, phone, keyboard or micro\./, "a declared pass names one pass, not a shorthand");

// A declared pass on a blueprint point or a design rule is validated against the four passes.
const point = { id: "open-item", text: "The open item is highlighted.", method: "screenshot", required: true };
assert.equal(checklistPointSchema.parse({ ...point, pass: "micro" }).pass, "micro");
assert.match(message(checklistPointSchema.safeParse({ ...point, pass: "tablet" })), /"tablet" is not a check pass/);
const rule = { id: "layout/one-primary-action", summary: "One primary action.", source: "rules.md#one", priority: "P2", enforcement: "agent", agent: { check: "Look." } };
assert.equal(designRuleSchema.parse({ ...rule, pass: "keyboard" }).pass, "keyboard");
assert.equal(designRuleSchema.parse(rule).pass, undefined);
assert.match(message(designRuleSchema.safeParse({ ...rule, pass: "all" })), /"all" is not a check pass/);

console.log(`check-passes self-check passed (${Object.keys(canonicalProbes).length} canonical probes)`);
