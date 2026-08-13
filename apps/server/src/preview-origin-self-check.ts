import { strict as assert } from "node:assert";
import {
  parsePreviewOriginPattern,
  parsePreviewOriginPatterns,
  previewOriginAllowed,
  withoutPreviewOrigins
} from "./worker-app.js";

const PREVIEW = "https://pr-*.next.syncly-dev.net";

// Hosts a preview pattern must never be able to name, whatever the operator types. The tenant
// hosts are real customer applications; auth.syncly-dev.net is the identity provider that holds
// the durable session cookie.
const FORBIDDEN_HOSTS = [
  "https://acme.next.syncly-dev.net",
  "https://lumon.next.syncly-dev.net",
  "https://syncly.next.syncly-dev.net",
  "https://devcorpx10.next.syncly-dev.net",
  "https://auth.syncly-dev.net",
  "https://next.syncly-dev.net",
  "https://syncly-dev.net"
];

for (const accepted of [
  PREVIEW,
  "https://pr-*.syncly-dev.net",
  "https://pr-1234.next.syncly-dev.net",
  "https://pr-1.next.syncly-dev.net",
  "  HTTPS://PR-*.NEXT.SYNCLY-DEV.NET  "
]) assert.equal(parsePreviewOriginPattern(accepted), accepted.trim().toLowerCase(), accepted);

// A pattern names preview hosts or it names nothing. The leading label must be `pr-` followed by
// digits, either literally or as the `pr-*` wildcard, so there is no way to spell a host that is
// not a per-pull-request preview build.
for (const rejected of [
  // The identity provider and every real tenant application are inexpressible. Each of these was
  // accepted by the previous grammar, exactly or through the `*.` wildcard label.
  ...FORBIDDEN_HOSTS,
  "https://preview.next.syncly-dev.net",
  "https://syncly.us",
  // A bare wildcard label is gone entirely, so no pattern can span a registrable domain or a
  // public suffix, single- or multi-part.
  "https://*.next.syncly-dev.net",
  "https://*.syncly-dev.net",
  "https://*.example.co.uk",
  "https://*.co.uk",
  "https://*.com",
  "https://*",
  "https://*.",
  "https://*.*.next.syncly-dev.net",
  "https://a.*.next.syncly-dev.net",
  "https://*next.syncly-dev.net",
  // The wildcard stands for digits inside the `pr-` label, and for nothing else.
  "https://pr-*.*.next.syncly-dev.net",
  "https://pr-**.next.syncly-dev.net",
  "https://pr-*x.next.syncly-dev.net",
  "https://*pr-1.next.syncly-dev.net",
  "https://pr*.next.syncly-dev.net",
  // The same non-preview labels api PR #5268 keeps vetoing as tenant slugs. A real tenant could
  // plausibly be slugged `pr-something`, so `pr-` must be followed by digits and nothing else.
  "https://pr-abc.next.syncly-dev.net",
  "https://pr-.next.syncly-dev.net",
  "https://pr-12a.next.syncly-dev.net",
  "https://pr-12-34.next.syncly-dev.net",
  "https://pr1234.next.syncly-dev.net",
  "https://xpr-1234.next.syncly-dev.net",
  "https://pr-1234x.next.syncly-dev.net",
  "https://pr-12345678901.next.syncly-dev.net",
  // A preview label still needs a named suffix of its own behind it, so no pattern reaches a bare
  // registrable domain an attacker could simply buy.
  "https://pr-*.com",
  "https://pr-1234.com",
  "https://pr-*",
  // No other scheme, no port, path, query, fragment, or credentials.
  "http://pr-*.next.syncly-dev.net",
  "https://pr-*.next.syncly-dev.net:8443",
  "https://pr-*.next.syncly-dev.net/app",
  "https://pr-*.next.syncly-dev.net?x=1",
  "https://pr-*.next.syncly-dev.net#x",
  "https://user:pass@pr-1.next.syncly-dev.net",
  "//pr-*.next.syncly-dev.net",
  "pr-*.next.syncly-dev.net",
  // Hosts that are not resolvable public names.
  "https://localhost",
  "https://127.0.0.1",
  "https://pr-1.2.3.4",
  "https://pr-1234.next.syncly-dev.net.",
  "https://pr-1234.next.-bad.net",
  "https://",
  "",
  "   ",
  null,
  42,
  [PREVIEW]
]) assert.throws(() => parsePreviewOriginPattern(rejected), /previewOriginPatterns must contain/, String(rejected));

assert.deepEqual(parsePreviewOriginPatterns([]), []);
assert.deepEqual(parsePreviewOriginPatterns([PREVIEW, PREVIEW]), [PREVIEW]);
assert.throws(() => parsePreviewOriginPatterns(PREVIEW), /at most 5/);
assert.throws(() => parsePreviewOriginPatterns(new Array(6).fill(PREVIEW)), /at most 5/);
assert.throws(() => parsePreviewOriginPatterns([PREVIEW, "https://*.com"]), /previewOriginPatterns must contain/);

// An empty pattern list permits nothing at all.
for (const origin of ["https://pr-1234.next.syncly-dev.net", "https://syncly.next.syncly-dev.net"]) {
  assert.equal(previewOriginAllowed(origin, []), false, origin);
}

for (const origin of [
  "https://pr-1234.next.syncly-dev.net",
  "https://pr-1.next.syncly-dev.net",
  "https://pr-999999.next.syncly-dev.net"
]) assert.equal(previewOriginAllowed(origin, [PREVIEW]), true, origin);

for (const origin of [
  // Enabling preview sweeps must not authorise pointing the session at a customer application or
  // at the identity provider. Under the previous grammar every one of these was allowed.
  ...FORBIDDEN_HOSTS,
  // The preview label matches digits only, so a neighbouring label shape never slips through.
  "https://pr-abc.next.syncly-dev.net",
  "https://pr-1234x.next.syncly-dev.net",
  "https://xpr-1234.next.syncly-dev.net",
  "https://pr1234.next.syncly-dev.net",
  "https://evil.pr-1234.next.syncly-dev.net",
  // Neighbouring registrable domains that merely end in a similar string.
  "https://pr-1234.next.syncly-dev.net.attacker.example",
  "https://pr-1234.attackernext.syncly-dev.net",
  "https://pr-1234.nextsyncly-dev.net",
  // Scheme, port, and shape restrictions carry over to the candidate origin.
  "http://pr-1234.next.syncly-dev.net",
  "https://pr-1234.next.syncly-dev.net:8443",
  "https://pr-1234.next.syncly-dev.net/app",
  "https://user:pass@pr-1234.next.syncly-dev.net",
  "pr-1234.next.syncly-dev.net",
  "not a url",
  ""
]) assert.equal(previewOriginAllowed(origin, [PREVIEW]), false, origin);

// An exact pattern permits exactly one preview build.
const exact = ["https://pr-1234.next.syncly-dev.net"];
assert.equal(previewOriginAllowed("https://pr-1234.next.syncly-dev.net", exact), true);
assert.equal(previewOriginAllowed("https://pr-1235.next.syncly-dev.net", exact), false);
assert.equal(previewOriginAllowed("https://other.pr-1234.next.syncly-dev.net", exact), false);

// Whatever an operator manages to configure, no forbidden host is ever reachable through it.
for (const pattern of [PREVIEW, "https://pr-*.syncly-dev.net", ...exact]) {
  for (const origin of FORBIDDEN_HOSTS) {
    assert.equal(previewOriginAllowed(origin, [pattern]), false, `${pattern} -> ${origin}`);
  }
}

// State written back from an overridden session keeps only the profile's own origin entries, so
// preview-host localStorage never accumulates on the shared profile. Cookies stay untouched: the
// durable credential is the identity provider's cookie, which is not on the application origin.
const sessionCookies = [
  { name: "auth0", value: "session", domain: "auth.syncly-dev.net", path: "/" },
  { name: "app", value: "preview", domain: "pr-1234.next.syncly-dev.net", path: "/" }
];
assert.deepEqual(
  withoutPreviewOrigins({
    cookies: sessionCookies,
    origins: [
      { origin: "https://syncly.next.syncly-dev.net", localStorage: [{ name: "seen", value: "1" }] },
      { origin: "https://pr-1234.next.syncly-dev.net", localStorage: [{ name: "draft", value: "2" }] },
      null,
      { localStorage: [] }
    ]
  }, "https://syncly.next.syncly-dev.net"),
  {
    cookies: sessionCookies,
    origins: [{ origin: "https://syncly.next.syncly-dev.net", localStorage: [{ name: "seen", value: "1" }] }]
  }
);
assert.deepEqual(withoutPreviewOrigins({ cookies: [], origins: [] }, "https://syncly.next.syncly-dev.net"), {
  cookies: [],
  origins: []
});
// Shapes validateStorageState will reject later are passed through untouched rather than reshaped.
for (const malformed of [undefined, null, "state", []]) {
  assert.deepEqual(withoutPreviewOrigins(malformed, "https://syncly.next.syncly-dev.net"), malformed);
}
assert.deepEqual(withoutPreviewOrigins({ cookies: [] }, "https://syncly.next.syncly-dev.net"), { cookies: [] });

console.log("Preview origin self-check passed");
