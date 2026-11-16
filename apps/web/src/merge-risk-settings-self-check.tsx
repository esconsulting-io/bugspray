import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULT_MERGE_RISK_SETTINGS, type MergeRiskRepositorySettings } from "../../shared/merge-risk-settings.js";
import { MergeRiskRepositoryForm, mergeRiskDraft, mergeRiskUpdate } from "./merge-risk-settings.js";

const defaults = mergeRiskDraft({ ...DEFAULT_MERGE_RISK_SETTINGS, allowedLinearTeamKeys: [] });
assert.deepEqual(defaults, { mode: "shadow", threshold: "30", teamKeys: "", useDefaultAreaRules: true, areaRulesJson: "[]" });
assert.deepEqual(mergeRiskUpdate(defaults, 0), { body: { mode: "shadow", threshold: 30, allowedLinearTeamKeys: [], areaRules: null, expectedVersion: 0 } });

const custom = mergeRiskUpdate({
  mode: "enforce", threshold: "55", teamKeys: " es,ops  QA ", useDefaultAreaRules: false,
  areaRulesJson: JSON.stringify([{ id: "auth", pattern: "^apps/server/src/access", impact: 50, reason: "Access control" }])
}, 4);
assert.ok("body" in custom);
assert.deepEqual(custom.body.allowedLinearTeamKeys, ["ES", "OPS", "QA"], "team keys split on commas or spaces and normalize");
assert.equal(custom.body.expectedVersion, 4);
assert.equal(custom.body.areaRules?.[0].id, "auth");

for (const [label, patch, message] of [
  ["empty threshold", { threshold: "" }, /threshold/],
  ["threshold over 100", { threshold: "120" }, /threshold/],
  ["invalid JSON", { useDefaultAreaRules: false, areaRulesJson: "[{" }, /valid JSON/],
  ["invalid pattern", { useDefaultAreaRules: false, areaRulesJson: JSON.stringify([{ id: "x", pattern: "(", impact: 1, reason: "r" }]) }, /areaRules\.0\.pattern/],
  ["bad team key", { teamKeys: "e-s" }, /allowedLinearTeamKeys/]
] as const) {
  const result = mergeRiskUpdate({ ...defaults, ...patch }, 0);
  assert.ok("error" in result, `${label} is rejected before saving`);
  assert.match(result.error, message, label);
}

const repository: MergeRiskRepositorySettings = {
  repository: "acme/app", settings: { mode: "enforce", threshold: 40, allowedLinearTeamKeys: ["ES"], areaRules: [{ id: "a", pattern: "^a/", impact: 10, reason: "A" }] },
  source: "saved", version: 2, updatedAt: "2026-11-16T00:00:00.000Z", updatedBy: "admin@example.com", gated: true
};
const admin = renderToStaticMarkup(<MergeRiskRepositoryForm initial={repository} canManage />);
assert.match(admin, /data-testid="merge-risk-repository-acme-app"/);
assert.match(admin, /aria-label="Merge risk mode for acme\/app"/);
assert.match(admin, /data-testid="merge-risk-threshold"/);
assert.match(admin, /provisional until the backtest tunes it/);
assert.match(admin, /data-testid="merge-risk-area-rules"/, "custom area rules show the JSON editor");
assert.match(admin, /Saved · v2/);
assert.match(admin, /data-testid="merge-risk-save"/);
const viewer = renderToStaticMarkup(<MergeRiskRepositoryForm initial={{ ...repository, settings: DEFAULT_MERGE_RISK_SETTINGS, source: "default", version: 0, gated: false }} canManage={false} />);
assert.doesNotMatch(viewer, /merge-risk-save/, "viewers cannot save");
assert.doesNotMatch(viewer, /merge-risk-area-rules/, "default area rules hide the editor");
assert.match(viewer, /Not gated/);
assert.match(viewer, /Defaults/);

console.log("merge risk settings UI self-check passed");
