import { strict as assert } from "node:assert";
import { parsePreviewOriginPattern, parsePreviewOriginPatterns, previewOriginAllowed } from "./worker-app.js";

const WILDCARD = "https://*.next.syncly-dev.net";

for (const accepted of [
  WILDCARD,
  "https://preview.next.syncly-dev.net",
  "https://syncly.us",
  "  HTTPS://*.NEXT.SYNCLY-DEV.NET  "
]) assert.equal(parsePreviewOriginPattern(accepted), accepted.trim().toLowerCase(), accepted);

// A pattern must never be expressible loosely enough to reach an arbitrary origin.
for (const rejected of [
  // A wildcard may not span a public suffix or a registrable domain. The second case matters
  // most: *.syncly-dev.net would cover auth.syncly-dev.net, the identity provider host that
  // holds the durable session cookie.
  "https://*.com",
  "https://*.co.uk",
  "https://*.syncly-dev.net",
  "https://*",
  "https://*.",
  // One wildcard, standing for exactly one whole leading label.
  "https://*.*.next.syncly-dev.net",
  "https://pr-*.next.syncly-dev.net",
  "https://a.*.next.syncly-dev.net",
  "https://*next.syncly-dev.net",
  // No other scheme, no port, path, query, fragment, or credentials.
  "http://*.next.syncly-dev.net",
  "https://*.next.syncly-dev.net:8443",
  "https://*.next.syncly-dev.net/app",
  "https://*.next.syncly-dev.net?x=1",
  "https://*.next.syncly-dev.net#x",
  "https://user:pass@pr-1.next.syncly-dev.net",
  "//*.next.syncly-dev.net",
  "*.next.syncly-dev.net",
  // Hosts that are not resolvable public names.
  "https://localhost",
  "https://127.0.0.1",
  "https://*.2.3.4",
  "https://next.syncly-dev.net.",
  "https://-bad.next.syncly-dev.net",
  "https://",
  "",
  "   ",
  null,
  42,
  ["https://*.next.syncly-dev.net"]
]) assert.throws(() => parsePreviewOriginPattern(rejected), /previewOriginPatterns must contain/, String(rejected));

assert.deepEqual(parsePreviewOriginPatterns([]), []);
assert.deepEqual(parsePreviewOriginPatterns([WILDCARD, WILDCARD]), [WILDCARD]);
assert.throws(() => parsePreviewOriginPatterns("https://*.next.syncly-dev.net"), /at most 5/);
assert.throws(() => parsePreviewOriginPatterns(new Array(6).fill(WILDCARD)), /at most 5/);
assert.throws(() => parsePreviewOriginPatterns([WILDCARD, "https://*.com"]), /previewOriginPatterns must contain/);

// An empty pattern list permits nothing at all.
for (const origin of ["https://pr-1234.next.syncly-dev.net", "https://syncly.next.syncly-dev.net"]) {
  assert.equal(previewOriginAllowed(origin, []), false, origin);
}

for (const origin of [
  "https://pr-1234.next.syncly-dev.net",
  "https://syncly.next.syncly-dev.net",
  "https://a.next.syncly-dev.net"
]) assert.equal(previewOriginAllowed(origin, [WILDCARD]), true, origin);

for (const origin of [
  // The wildcard label never matches a dot, so no deeper or shallower host slips through.
  "https://evil.pr-1234.next.syncly-dev.net",
  "https://next.syncly-dev.net",
  "https://auth.syncly-dev.net",
  "https://syncly-dev.net",
  // Neighbouring registrable domains that merely end in a similar string.
  "https://pr-1234.next.syncly-dev.net.attacker.example",
  "https://attackernext.syncly-dev.net",
  // Scheme, port, and shape restrictions carry over to the candidate origin.
  "http://pr-1234.next.syncly-dev.net",
  "https://pr-1234.next.syncly-dev.net:8443",
  "https://pr-1234.next.syncly-dev.net/app",
  "https://user:pass@pr-1234.next.syncly-dev.net",
  "pr-1234.next.syncly-dev.net",
  "not a url",
  ""
]) assert.equal(previewOriginAllowed(origin, [WILDCARD]), false, origin);

// An exact pattern permits exactly one origin.
const exact = ["https://preview.next.syncly-dev.net"];
assert.equal(previewOriginAllowed("https://preview.next.syncly-dev.net", exact), true);
assert.equal(previewOriginAllowed("https://pr-1234.next.syncly-dev.net", exact), false);
assert.equal(previewOriginAllowed("https://other.preview.next.syncly-dev.net", exact), false);

console.log("Preview origin self-check passed");
