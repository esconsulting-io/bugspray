// The preview URL template the pull request quality gate derives a preview deployment from.
//
// Two properties are load bearing, and both are ways a gate can look green while verifying
// nothing:
//
//   1. A template may never produce a URL the concrete preview-URL validator would reject. The
//      gate hands that URL to a browser carrying the deployment's authenticated session, so a
//      template is only as safe as the worst URL it can render -- including at a pull request
//      number nobody tried when they typed it in.
//   2. A deployment with no template configured must conclude neutral. There is no preview to
//      replay against, so there is no evidence, and a pass drawn from no evidence is worse than
//      no gate at all.

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { FindingStatus, PrRun, PrRunImpact, PrRunReplay, PrRunReplayOutcome } from "../../shared/types.js";
import type { BugsprayBindings, SqlValue } from "./cloudflare-storage.js";
import {
  decidePrGateConclusion,
  evaluatePrGateRun,
  parsePrGatePreviewUrl,
  parsePrGatePreviewUrlTemplate,
  prGatePreviewUrlTemplate,
  renderPrGatePreviewUrl
} from "./pr-gate-replay.js";

// ---------------------------------------------------------------------------
// Templates the gate accepts, and what they render
// ---------------------------------------------------------------------------

assert.equal(
  parsePrGatePreviewUrlTemplate("https://pr-{number}.next.syncly-dev.net"),
  "https://pr-{number}.next.syncly-dev.net"
);
assert.equal(
  parsePrGatePreviewUrlTemplate("  https://pr-{number}.next.syncly-dev.net  "),
  "https://pr-{number}.next.syncly-dev.net",
  "a pasted template is trimmed the way every other URL setting is"
);
assert.equal(parsePrGatePreviewUrlTemplate("https://pr-{number}.example.com/app"), "https://pr-{number}.example.com/app");
assert.equal(
  renderPrGatePreviewUrl("https://preview.example.com/pull/{number}", 88),
  "https://preview.example.com/pull/88",
  "a deployment that distinguishes pull requests by path is served by the same template"
);

for (const [pullRequestNumber, expected] of [
  [1, "https://pr-1.next.syncly-dev.net"],
  [7, "https://pr-7.next.syncly-dev.net"],
  [42, "https://pr-42.next.syncly-dev.net"],
  [1234, "https://pr-1234.next.syncly-dev.net"],
  [987654, "https://pr-987654.next.syncly-dev.net"]
] as const) {
  assert.equal(renderPrGatePreviewUrl("https://pr-{number}.next.syncly-dev.net", pullRequestNumber), expected);
}

// Every occurrence, not just the first: a template that names the number twice and renders one of
// them would send the gate to a URL that looks right and is not.
assert.equal(
  renderPrGatePreviewUrl("https://pr-{number}.example.com/pull/{number}/app", 4321),
  "https://pr-4321.example.com/pull/4321/app"
);

// A rendered URL is one the concrete validator accepts, by construction. This is the property the
// whole template exists to preserve, so it is asserted against the real validator rather than a
// restatement of the template rules.
for (const pullRequestNumber of [1, 9, 88, 7654]) {
  const rendered = renderPrGatePreviewUrl("https://pr-{number}.next.syncly-dev.net/app", pullRequestNumber);
  assert.equal(parsePrGatePreviewUrl(rendered), rendered);
}

// ---------------------------------------------------------------------------
// Templates the gate rejects
// ---------------------------------------------------------------------------

function assertRejectedTemplate(value: unknown, because: string) {
  assert.throws(
    () => parsePrGatePreviewUrlTemplate(value),
    /prPreviewUrlTemplate must contain/,
    `${JSON.stringify(value)} must be rejected: ${because}`
  );
}

assertRejectedTemplate("https://preview.example.com", "no {number}, so every pull request would share one preview");
assertRejectedTemplate("https://pr-{NUMBER}.example.com", "{number} is the placeholder, and case is not a detail here");
assertRejectedTemplate("https://pr-{ number }.example.com", "a spaced placeholder is not the placeholder");
assertRejectedTemplate("https://pr-{pr}.example.com", "a typo must be a loud error, not a literal {pr} in the hostname");
assertRejectedTemplate("https://pr-{number}.{env}.example.com", "an unknown placeholder is never silently kept");
assertRejectedTemplate("https://pr-{number}-{sha}.example.com", "an unknown placeholder is never silently kept");
// A URL parser percent-encodes braces in a path instead of refusing them, so only an explicit
// check keeps this from being stored as a template that renders `/%7Benv%7D/app` on every run.
assertRejectedTemplate("https://pr-{number}.example.com/{env}/app", "an unknown placeholder in a path is still a typo");
assertRejectedTemplate("https://pr-{number.example.com", "an unclosed brace would be left in the hostname");
assertRejectedTemplate("https://pr-{number}}.example.com", "a stray brace would be left in the hostname");
assertRejectedTemplate("", "an empty setting is not a template");
assertRejectedTemplate("   ", "whitespace is not a template");
assertRejectedTemplate(null, "the column can be null, but null is not a template");
assertRejectedTemplate(undefined, "an absent value is not a template");
assertRejectedTemplate(42, "a non-string is not a template");
assertRejectedTemplate(["https://pr-{number}.example.com"], "a non-string is not a template");

// The concrete preview-URL rules, applied to what the template renders rather than to its text.
assertRejectedTemplate("http://pr-{number}.example.com", "plaintext http would carry the session in the clear");
assertRejectedTemplate("//pr-{number}.example.com", "a scheme-relative URL is not absolute");
assertRejectedTemplate("pr-{number}.example.com", "a bare host is not an absolute URL");
assertRejectedTemplate("https://pr-{number}.example.com:8443", "a port is not part of a preview deployment's name");
assertRejectedTemplate("https://user:secret@pr-{number}.example.com", "credentials in a URL are a credential leak");
assertRejectedTemplate("https://pr-{number}.example.com?token=abc", "a query could carry a token to the preview");
assertRejectedTemplate("https://pr-{number}.example.com#section", "a fragment is not part of a deployment address");
assertRejectedTemplate("https://pr-{number}", "a single label is not a public host");
assertRejectedTemplate("https://preview{number}", "a single label is not a public host");
assertRejectedTemplate("https://10.0.0.{number}", "an IP literal is how a metadata address would be reached");
assertRejectedTemplate("https://192.168.1.{number}", "an IP literal is how a private host would be reached");
assertRejectedTemplate("https://pr-{number}.example.c0m", "a numeric character in the top level label is not a public suffix");
assertRejectedTemplate("https://pr_{number}.example.com", "an underscore is not valid in a DNS label");

// ---------------------------------------------------------------------------
// Rendering re-validates, because a template is accepted for one number at a time
// ---------------------------------------------------------------------------

// Valid at a one-digit number and over the 63-character DNS label limit at a five-digit one. The
// template is accepted -- it is a working template for the pull requests this deployment has --
// and the pull request it cannot serve is refused at render time instead of yielding a URL the
// concrete validator would have rejected.
const overlongAtLongNumbers = `https://${"a".repeat(62)}{number}.example.com`;
assert.equal(parsePrGatePreviewUrlTemplate(overlongAtLongNumbers), overlongAtLongNumbers);
assert.equal(renderPrGatePreviewUrl(overlongAtLongNumbers, 1), `https://${"a".repeat(62)}1.example.com`);
assert.throws(
  () => renderPrGatePreviewUrl(overlongAtLongNumbers, 12345),
  /not a URL the gate may visit/,
  "a template that renders an invalid URL for this pull request must fail, not return it"
);

// A template that was stored by something other than the settings endpoint, or corrupted after it
// was, is re-validated on the way out rather than trusted because it is already in the database.
for (const corrupted of [
  "https://pr-{pr}.example.com",
  "http://pr-{number}.example.com",
  "https://pr-{number}.example.com:8443",
  "javascript:alert({number})",
  "https://attacker.example.com/{number}?next=https://pr.example.com"
]) {
  assert.throws(
    () => renderPrGatePreviewUrl(corrupted, 12),
    /prPreviewUrlTemplate must contain/,
    `a stored ${corrupted} must not render a URL the gate would visit`
  );
}

// The pull request number is external input too: it arrives on a webhook payload, and a value that
// is not a real number renders a host that is not a real preview.
for (const pullRequestNumber of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
  assert.throws(
    () => renderPrGatePreviewUrl("https://pr-{number}.example.com", pullRequestNumber),
    /pullRequestNumber must be a positive integer/,
    `${pullRequestNumber} is not a pull request number`
  );
}

// ---------------------------------------------------------------------------
// No template configured: neutral, terminal, and never a pass
// ---------------------------------------------------------------------------

function replay(outcome: PrRunReplayOutcome, selectedStatus: FindingStatus = "fixed"): PrRunReplay {
  return {
    findingId: `f_${outcome}`,
    findingNumber: 1,
    findingTitle: `Finding ${outcome}`,
    findingUrl: "https://app.example.com/accounts/1",
    routePath: "/accounts/:uuid",
    selectedStatus,
    selection: "replayed",
    reproRunId: "rr_1",
    reason: null,
    outcome,
    createdAt: new Date().toISOString()
  };
}

// Everything else about these runs is a pass: full coverage, no warnings, nothing unexercisable,
// and every replay clean. Only the preview is missing, so a `success` here would be the exact
// false pass this gate exists to avoid.
for (const replays of [[], [replay("not_reproduced")], [replay("not_reproduced"), replay("reproduced", "open")]]) {
  for (const coverage of ["covered", "partial"] as const) {
    const decision = decidePrGateConclusion({
      coverage,
      previewUrl: null,
      previewUrlTemplate: null,
      impactedRouteCount: 1,
      unexercisableChanges: [],
      warnings: [],
      replays
    });
    assert.notEqual(decision.conclusion, "success", "an unconfigured preview URL template can never pass");
    assert.equal(decision.conclusion, "neutral");
    assert.equal(decision.settled, true, "the check must reach a terminal conclusion, not block the merge in progress");
    assert.match(decision.output.summary, /No preview URL template is configured/);
    assert.match(decision.output.summary, /Settings/, "the summary must tell the operator what to do about it");
  }
}

// The same run with a preview passes. Without this the assertions above would hold even if the
// gate had stopped concluding success altogether.
const withPreview = decidePrGateConclusion({
  coverage: "covered",
  previewUrl: "https://pr-1.next.syncly-dev.net",
  previewUrlTemplate: "https://pr-{number}.next.syncly-dev.net",
  impactedRouteCount: 1,
  unexercisableChanges: [],
  warnings: [],
  replays: [replay("not_reproduced")]
});
assert.equal(withPreview.conclusion, "success");

// A configured template that produced no preview is a different failure with a different fix, and
// must not send an operator to a setting that is already correct.
const configuredButMissing = decidePrGateConclusion({
  coverage: "covered",
  previewUrl: null,
  previewUrlTemplate: "https://pr-{number}.next.syncly-dev.net",
  impactedRouteCount: 1,
  unexercisableChanges: [],
  warnings: [],
  replays: []
});
assert.equal(configuredButMissing.conclusion, "neutral");
assert.doesNotMatch(configuredButMissing.output.summary, /Settings/);

// A regression the gate did observe still fails. The unconfigured-template branch reports an
// absence of evidence; it never withdraws evidence the gate already has.
const regressedWithoutTemplate = decidePrGateConclusion({
  coverage: "covered",
  previewUrl: null,
  previewUrlTemplate: null,
  impactedRouteCount: 1,
  unexercisableChanges: [],
  warnings: [],
  replays: [replay("regressed")]
});
assert.equal(regressedWithoutTemplate.conclusion, "failure");

// ---------------------------------------------------------------------------
// End to end against the migrated schema
// ---------------------------------------------------------------------------

const rootDir = path.resolve(import.meta.dirname, "../../..");
const migrationsDir = path.join(rootDir, "migrations");
const database = new DatabaseSync(":memory:");
database.exec("PRAGMA foreign_keys = ON");
for (const file of (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort()) {
  database.exec(await readFile(path.join(migrationsDir, file), "utf8"));
}

function boundStatement(sql: string, values: SqlValue[]) {
  const prepared = database.prepare(sql);
  return {
    first: async () => (prepared.get(...values) as Record<string, unknown> | undefined) || null,
    all: async () => ({ results: prepared.all(...values) as Record<string, unknown>[], success: true }),
    run: async () => ({ success: true, meta: { changes: Number(prepared.run(...values).changes) }, results: [] })
  };
}

const env = {
  DB: {
    prepare(sql: string) {
      return { bind: (...values: SqlValue[]) => boundStatement(sql, values) };
    }
  }
} as unknown as BugsprayBindings;

// An application URL keeps the run's only other warning out of the way, so the conclusion below is
// about the preview and nothing else.
database.prepare("UPDATE settings SET app_base_url = 'https://app.example.com' WHERE id = 1").run();

assert.equal(
  await prGatePreviewUrlTemplate(env),
  null,
  "a freshly migrated deployment has no template, and must not be read as having a blank one"
);

const impact: PrRunImpact = {
  coverage: "covered",
  routePaths: ["/accounts/:uuid"],
  impactedRoutes: [{
    path: "/accounts/:uuid",
    name: "account",
    changedFiles: ["src/views/Account.vue"],
    reasons: [{ changedFile: "src/views/Account.vue", componentFile: "src/views/Account.vue", via: "component", distance: 0, chain: [] }],
    weight: 1,
    budgetShare: 1
  }],
  uncoveredChanges: [],
  changedFiles: ["src/views/Account.vue"],
  warnings: []
};

const prRun = {
  id: "pr_run_preview_template",
  repositoryId: 456,
  repository: "acme/widgets",
  pullRequestNumber: 1234,
  pullRequestUrl: "https://github.com/acme/widgets/pull/1234",
  headSha: "a".repeat(40),
  triggerSource: "label",
  triggeredBy: "octocat",
  status: "running",
  conclusion: null,
  previewUrl: null,
  checkRunId: 900,
  checkRunUrl: null,
  impact,
  summary: null,
  error: null,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  completedAt: null,
  reproRunIds: [],
  findings: []
} satisfies PrRun;

const unconfigured = await evaluatePrGateRun(env, prRun);
assert.equal(unconfigured.conclusion, "neutral", "an unconfigured template concludes neutral through the real settings read");
assert.equal(unconfigured.settled, true);
assert.match(unconfigured.output.summary, /No preview URL template is configured/);
assert.match(unconfigured.output.summary, /Settings/);

// Configuring the template changes what the gate says about the same run, which is what proves the
// conclusion is drawn from the setting rather than from the run's null preview URL alone.
database.prepare("UPDATE settings SET pr_preview_url_template = ? WHERE id = 1")
  .run("https://pr-{number}.next.syncly-dev.net");
assert.equal(await prGatePreviewUrlTemplate(env), "https://pr-{number}.next.syncly-dev.net");
const configured = await evaluatePrGateRun(env, prRun);
assert.equal(configured.conclusion, "neutral", "a configured template still cannot pass a run that replayed nothing");
assert.doesNotMatch(configured.output.summary, /Settings/);

// The template the deployment stored is the one the gate would replay against.
assert.equal(
  renderPrGatePreviewUrl((await prGatePreviewUrlTemplate(env))!, prRun.pullRequestNumber),
  "https://pr-1234.next.syncly-dev.net"
);

// A blank column reads as unconfigured, so a template cleared to whitespace cannot leave the gate
// believing it has a preview.
database.prepare("UPDATE settings SET pr_preview_url_template = '   ' WHERE id = 1").run();
assert.equal(await prGatePreviewUrlTemplate(env), null);
assert.match((await evaluatePrGateRun(env, prRun)).output.summary, /No preview URL template is configured/);

console.log("pr gate preview template self-check passed");
