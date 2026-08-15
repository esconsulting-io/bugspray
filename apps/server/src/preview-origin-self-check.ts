import { strict as assert } from "node:assert";
import {
  parsePreviewOriginPattern,
  parsePreviewOriginPatterns,
  previewOriginAllowed,
  previewVerifyUrl,
  reproPreviewOrigin,
  reproVerifyUrl,
  withoutPreviewState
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

// State written back from an overridden session is filtered before it reaches the shared auth
// profile, on both axes the preview host can write to.
//
// syncly-dev.net is not a public suffix, so unreviewed pull-request code running on the preview
// host can set `document.cookie = "x=y; Domain=.syncly-dev.net"`. Left in place that cookie is
// captured into the discovery session's storage state, written back to the shared profile, and
// replayed by every later session for that profile against every *.syncly-dev.net host -- the
// identity provider included. So every cookie the preview host's own browser would receive is
// dropped, which is exactly the set the preview host was in a position to write.
const VERIFY = "https://syncly.next.syncly-dev.net";
const PREVIEW_ORIGIN = "https://pr-1234.next.syncly-dev.net";
const idpCookie = { name: "auth0", value: "session", domain: "auth.syncly-dev.net", path: "/" };
const verifyCookie = { name: "app", value: "tenant", domain: "syncly.next.syncly-dev.net", path: "/" };
assert.deepEqual(
  withoutPreviewState({
    cookies: [
      // The tossing vector: a parent-domain cookie the preview host can set and the identity
      // provider would then receive.
      { name: "tossed", value: "evil", domain: ".syncly-dev.net", path: "/" },
      { name: "tossed-no-dot", value: "evil", domain: "syncly-dev.net", path: "/" },
      { name: "tossed-next", value: "evil", domain: ".next.syncly-dev.net", path: "/" },
      { name: "tossed-tld", value: "evil", domain: ".net", path: "/" },
      // The preview host's own cookies, which must not accumulate on the shared profile.
      { name: "preview", value: "draft", domain: "pr-1234.next.syncly-dev.net", path: "/" },
      { name: "preview-dot", value: "draft", domain: ".pr-1234.next.syncly-dev.net", path: "/" },
      // Cookies whose scope cannot be established are dropped rather than trusted.
      null,
      "cookie",
      { name: "no-domain", value: "x", path: "/" },
      { name: "bad-domain", value: "x", domain: 42, path: "/" },
      // The identity provider session survives, so the profile keeps working and a cookie
      // refreshed by automatic reauthentication during the session is still written back. The
      // preview host cannot set this one: it is a sibling host, not a parent domain.
      idpCookie,
      verifyCookie
    ],
    origins: [
      { origin: VERIFY, localStorage: [{ name: "seen", value: "1" }] },
      { origin: PREVIEW_ORIGIN, localStorage: [{ name: "draft", value: "2" }] },
      null,
      { localStorage: [] }
    ]
  }, VERIFY, PREVIEW_ORIGIN),
  {
    cookies: [idpCookie, verifyCookie],
    origins: [{ origin: VERIFY, localStorage: [{ name: "seen", value: "1" }] }]
  }
);
assert.deepEqual(withoutPreviewState({ cookies: [], origins: [] }, VERIFY, PREVIEW_ORIGIN), {
  cookies: [],
  origins: []
});

// Malformed shapes fail closed. Returning them unfiltered would hand the caller state that looks
// filtered but never was, so nothing unfiltered can reach persistWorkerAuthState by that route.
for (const malformed of [
  undefined,
  null,
  "state",
  42,
  [],
  [{ cookies: [], origins: [] }],
  { cookies: [{ domain: ".syncly-dev.net" }] },
  { origins: [] },
  { cookies: "all", origins: [] },
  { cookies: [], origins: "not-an-array" }
]) {
  assert.throws(
    () => withoutPreviewState(malformed, VERIFY, PREVIEW_ORIGIN),
    /must be a storage state object with cookies and origins arrays/,
    JSON.stringify(malformed) ?? String(malformed)
  );
}
// An unusable session origin also fails closed rather than filtering against nothing.
for (const origin of ["", "not a url", "https://"]) {
  assert.throws(() => withoutPreviewState({ cookies: [], origins: [] }, VERIFY, origin), /preview origin/, origin);
}

// The verify path is rebased onto the session origin, and cannot carry the session off it. A
// profile verify URL whose path begins with "//" is a protocol-relative URL when it is pasted into
// a string, so resolving it against the session origin would silently yield an entirely different
// host -- defeating the allowlist this whole feature exists to build, at the one point downstream
// of every check.
assert.equal(
  previewVerifyUrl("https://app.example.com/home?tab=all", PREVIEW_ORIGIN),
  `${PREVIEW_ORIGIN}/home?tab=all`
);
assert.equal(previewVerifyUrl("https://app.example.com", PREVIEW_ORIGIN), `${PREVIEW_ORIGIN}/`);
for (const verifyUrl of [
  "https://acme.next.syncly-dev.net//evil.com/pwn",
  "https://acme.next.syncly-dev.net//evil.com/pwn?next=1",
  "https://acme.next.syncly-dev.net///evil.com",
  "https://acme.next.syncly-dev.net/\\evil.com/pwn",
  "https://acme.next.syncly-dev.net//user:pass@evil.com/",
  "https://acme.next.syncly-dev.net/..//evil.com"
]) {
  assert.equal(new URL(previewVerifyUrl(verifyUrl, PREVIEW_ORIGIN)).origin, PREVIEW_ORIGIN, verifyUrl);
}

// ---------------------------------------------------------------------------
// A repro run's verification follows the build it is about to drive.
//
// A replay loads the profile's saved session, verifies it, and then runs the script against the
// run's `verification_target_url`. When those are different hosts and only the last one moves, the
// browser arrives at the preview with nothing that host recognises: the script never reaches its
// assertion and the run records `inconclusive`. That is what fourteen replays reported on
// SynclyUS/snc-spa#3137, and it is why the verification is rebased rather than left behind.
// ---------------------------------------------------------------------------

const replayProfile = { verifyUrl: `${VERIFY}/home?tab=all`, previewOriginPatterns: [PREVIEW] };
const findingUrl = `${VERIFY}/workflows/8f2c`;

// No target: exactly what the profile and finding said before, on the profile's own origin.
assert.equal(reproPreviewOrigin(replayProfile, null), null);
assert.equal(reproVerifyUrl(replayProfile, findingUrl, null), findingUrl);
assert.equal(reproVerifyUrl(replayProfile, null, null), `${VERIFY}/home?tab=all`);
assert.equal(
  reproVerifyUrl(replayProfile, "https://elsewhere.example.com/workflows/8f2c", null),
  `${VERIFY}/home?tab=all`,
  "a finding on another host never displaces the profile's verify URL"
);

// A target on the profile's own origin is not an override, so nothing about the run changes.
assert.equal(reproPreviewOrigin(replayProfile, `${VERIFY}/app`), null);
assert.equal(reproVerifyUrl(replayProfile, findingUrl, `${VERIFY}/app`), findingUrl);

// A permitted preview: the verification lands on the preview host the script will run against.
assert.equal(reproPreviewOrigin(replayProfile, `${PREVIEW_ORIGIN}/app`), PREVIEW_ORIGIN);
assert.equal(reproVerifyUrl(replayProfile, findingUrl, PREVIEW_ORIGIN), `${PREVIEW_ORIGIN}/workflows/8f2c`);
assert.equal(reproVerifyUrl(replayProfile, null, PREVIEW_ORIGIN), `${PREVIEW_ORIGIN}/home?tab=all`);

// Fails closed. A profile that permits no preview origin permits none for replays either, so no
// profile gains reach by being replayed rather than explored.
assert.throws(
  () => reproVerifyUrl({ verifyUrl: `${VERIFY}/home`, previewOriginPatterns: [] }, findingUrl, PREVIEW_ORIGIN),
  /does not permit a preview origin override/
);

// Every host the discovery override cannot reach, a replay cannot reach either -- including the
// identity provider holding the durable cookie and every real tenant application.
for (const target of [
  // Every forbidden host except this profile's own, which is not an override at all.
  ...FORBIDDEN_HOSTS.filter((host) => host !== VERIFY),
  "https://pr-abc.next.syncly-dev.net",
  "https://pr-1234x.next.syncly-dev.net",
  "https://evil.pr-1234.next.syncly-dev.net",
  "http://pr-1234.next.syncly-dev.net",
  "https://pr-1234.next.syncly-dev.net:8443",
  "not a url"
]) {
  assert.throws(() => reproVerifyUrl(replayProfile, findingUrl, target), /cannot be checked against|cannot be used against/, target);
}

// A target carrying credentials is reduced to its origin before it is matched, so the credentials
// are gone from the verify URL rather than replayed at the preview host.
assert.equal(
  reproVerifyUrl(replayProfile, findingUrl, "https://user:pass@pr-1234.next.syncly-dev.net/app"),
  `${PREVIEW_ORIGIN}/workflows/8f2c`
);

// The rebase runs through the hardened setter, so neither a protocol-relative profile path nor a
// finding URL shaped like one can carry the session off the origin that was just allowed.
for (const source of [
  { verify: `${VERIFY}//evil.com/pwn`, finding: null },
  { verify: `${VERIFY}/home`, finding: `${VERIFY}//evil.com/pwn` },
  { verify: `${VERIFY}/home`, finding: `${VERIFY}/..//evil.com` }
]) {
  assert.equal(
    new URL(reproVerifyUrl(
      { verifyUrl: source.verify, previewOriginPatterns: [PREVIEW] },
      source.finding,
      PREVIEW_ORIGIN
    )).origin,
    PREVIEW_ORIGIN,
    JSON.stringify(source)
  );
}

console.log("Preview origin self-check passed");
