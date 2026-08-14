import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readGitHubAppConfig, readGitHubWebhookSecret } from "./github-app.js";
import {
  classifyGitHubWebhookEvent,
  githubWebhookSignature,
  parseGitHubWebhookPayload,
  readGitHubWebhookHeaders,
  verifyGitHubWebhookSignature,
  GITHUB_WEBHOOK_HEADER_MAX_LENGTH
} from "./github-webhook.js";
import { HttpError } from "./validation.js";

const secret = "self-check-webhook-secret";
const encoder = new TextEncoder();
const body = encoder.encode(JSON.stringify({ action: "labeled", zen: "Design for failure." }));

// The digest must match GitHub's documented HMAC SHA-256 hex signature exactly.
const expected = `sha256=${createHmac("sha256", secret).update(Buffer.from(body)).digest("hex")}`;
assert.equal(await githubWebhookSignature(secret, body), expected);
assert.equal(await verifyGitHubWebhookSignature(secret, expected, body), true);
assert.equal(await verifyGitHubWebhookSignature(secret, expected.toUpperCase(), body), false);
assert.equal(await verifyGitHubWebhookSignature(secret, expected.slice(0, -1) + "0", body), false);
assert.equal(await verifyGitHubWebhookSignature(secret, expected.slice(0, -1), body), false);
assert.equal(await verifyGitHubWebhookSignature(secret, `${expected}0`, body), false);
assert.equal(await verifyGitHubWebhookSignature(secret, "", body), false);
assert.equal(await verifyGitHubWebhookSignature(secret, "sha1=deadbeef", body), false);
assert.equal(await verifyGitHubWebhookSignature("", expected, body), false);
assert.equal(await verifyGitHubWebhookSignature("other-secret-value", expected, body), false);
assert.equal(
  await verifyGitHubWebhookSignature(secret, expected, encoder.encode(JSON.stringify({ action: "closed" }))),
  false
);
// Whitespace-only differences in the body change the signature, so the raw bytes must be verified.
const reserialized = encoder.encode(JSON.stringify(JSON.parse(new TextDecoder().decode(body)), null, 2));
assert.equal(await verifyGitHubWebhookSignature(secret, expected, reserialized), false);

const headers = readGitHubWebhookHeaders((name) => ({
  "x-github-event": " pull_request ",
  "x-github-delivery": "d1e7f6a0-0000-4000-8000-000000000000",
  "x-hub-signature-256": expected
} as Record<string, string>)[name]);
assert.deepEqual(headers, {
  event: "pull_request",
  deliveryId: "d1e7f6a0-0000-4000-8000-000000000000",
  signature: expected
});
const oversized = readGitHubWebhookHeaders(() => "x".repeat(500));
assert.equal(oversized.event.length, GITHUB_WEBHOOK_HEADER_MAX_LENGTH);
assert.deepEqual(readGitHubWebhookHeaders(() => undefined), { event: "", deliveryId: "", signature: "" });

assert.throws(() => parseGitHubWebhookPayload(encoder.encode("{")), (error: unknown) => {
  assert.ok(error instanceof HttpError);
  assert.equal(error.status, 400);
  return /must be valid JSON/.test(error.message);
});
assert.throws(
  () => parseGitHubWebhookPayload(Uint8Array.from([0x7b, 0xff, 0x7d])),
  /must be UTF-8 encoded/
);

const repository = { id: 456, full_name: "acme/widgets" };
const installation = { id: 123 };
const sender = { login: "octocat" };
const pullRequest = {
  number: 1234,
  html_url: "https://github.com/acme/widgets/pull/1234",
  head: { sha: "0123456789abcdef0123456789abcdef01234567" }
};

const labeled = classifyGitHubWebhookEvent("pull_request", {
  action: "labeled",
  repository,
  installation,
  sender,
  label: { name: "Bugspray" },
  pull_request: pullRequest
});
assert.deepEqual(labeled, {
  trigger: "gate_requested",
  reason: null,
  action: "labeled",
  installationId: 123,
  repositoryId: 456,
  repository: "acme/widgets",
  pullRequestNumber: 1234,
  pullRequestUrl: "https://github.com/acme/widgets/pull/1234",
  headSha: "0123456789abcdef0123456789abcdef01234567",
  triggerSource: "label",
  triggeredBy: "octocat"
});

const otherLabel = classifyGitHubWebhookEvent("pull_request", {
  action: "labeled",
  repository,
  installation,
  label: { name: "needs-review" },
  pull_request: pullRequest
});
assert.equal(otherLabel?.trigger, "ignored");
assert.match(String(otherLabel?.reason), /needs-review/);

assert.equal(classifyGitHubWebhookEvent("pull_request", {
  action: "synchronize",
  repository,
  installation,
  pull_request: pullRequest
})?.trigger, "ignored");

const closed = classifyGitHubWebhookEvent("pull_request", {
  action: "closed",
  repository,
  installation,
  pull_request: pullRequest
});
assert.equal(closed?.trigger, "pull_request_closed");
assert.equal(closed?.triggerSource, null);

const comment = (
  bodyText: string,
  overrides: Record<string, unknown> = {},
  authorAssociation: string | null = "COLLABORATOR"
) => classifyGitHubWebhookEvent(
  "issue_comment",
  {
    action: "created",
    repository,
    installation,
    sender,
    comment: {
      body: bodyText,
      ...(authorAssociation === null ? {} : { author_association: authorAssociation })
    },
    issue: {
      number: 1234,
      html_url: "https://github.com/acme/widgets/issues/1234",
      pull_request: { html_url: "https://github.com/acme/widgets/pull/1234" }
    },
    ...overrides
  }
);
const mentioned = comment("Please take a look @bugspray");
assert.equal(mentioned?.trigger, "gate_requested");
assert.equal(mentioned?.triggerSource, "comment");
assert.equal(mentioned?.headSha, null, "comment payloads carry no head commit");
assert.equal(mentioned?.pullRequestUrl, "https://github.com/acme/widgets/pull/1234");
assert.equal(comment("@bugspray run the gate")?.trigger, "gate_requested");
assert.equal(comment("cc @BugSpray")?.trigger, "gate_requested");
assert.equal(comment("@bugspray-staging please run")?.trigger, "ignored");
assert.equal(comment("mail bugspray@example.com")?.trigger, "ignored");
assert.equal(comment("no mention here")?.trigger, "ignored");
assert.equal(comment("x@bugspray")?.trigger, "ignored");
assert.equal(comment("@@bugspray")?.trigger, "ignored");
assert.equal(comment("@bugsprayer")?.trigger, "ignored");
assert.equal(comment("@bugspray-2")?.trigger, "ignored");
assert.equal(comment("https://example.com/@bugspray")?.trigger, "ignored");

// A mention only counts where GitHub renders it as a mention. Quoting a request, showing it in
// code, or hiding it in an HTML comment must not start a run for the reader of that comment.
const notInvocations = [
  "> @bugspray please run",
  ">> @bugspray please run",
  "   > @bugspray please run",
  "Reply below:\n\n> @bugspray run the gate\n\nI disagree.",
  "```\n@bugspray\n```",
  "~~~\n@bugspray\n~~~",
  "```sh\n@bugspray run\n```",
  "Run it with `@bugspray`",
  "Run it with ``@bugspray``",
  "```@bugspray```",
  "<!-- @bugspray -->",
  "<!--\n@bugspray\n-->",
  "before <!-- @bugspray --> after",
  // A zero-width space is not a delimiter: it renders as nothing, so this is not a visible mention.
  "​@bugspray",
  "x​@bugspray",
  "@bugspray​x",
  "﻿@bugspray",
  "a⁠@bugspray"
];
for (const body of notInvocations) {
  assert.equal(comment(body)?.trigger, "ignored", `${JSON.stringify(body)} must not start a run`);
}

// Stripping those constructs must not swallow a real request that sits beside one.
const invocations = [
  "> Someone asked for this\n\n@bugspray please run",
  "```\nsome code\n```\n@bugspray run the gate",
  "The `foo` helper regressed, @bugspray please run",
  "<!-- internal note -->\n@bugspray run",
  "@bugspray\n\n```\n@bugspray\n```",
  // An unterminated backtick is not a code span, so the mention after it still counts.
  "look at this ` @bugspray"
];
for (const body of invocations) {
  assert.equal(comment(body)?.trigger, "gate_requested", `${JSON.stringify(body)} must start a run`);
}
// An unclosed fence runs to the end of the comment, exactly as GitHub renders it.
assert.equal(comment("```\n@bugspray")?.trigger, "ignored");
// A fence is only closed by a bare fence line, so an info string does not expose what follows.
assert.equal(comment("```\ncode\n```js\n@bugspray\n```")?.trigger, "ignored");
assert.equal(comment("@bugspray", { action: "edited" })?.trigger, "ignored");
assert.equal(comment("@bugspray", { issue: { number: 7, html_url: "https://github.com/acme/widgets/issues/7" } })?.trigger, "ignored");

// Only a commenter with write access may start a run. Anyone at all can comment on a public
// pull request, and a run mints a token, opens a merge-gating check, and replays a browser
// session, so the association GitHub reports is checked before the mention is honoured.
for (const association of ["OWNER", "MEMBER", "COLLABORATOR", "collaborator", " Member "]) {
  assert.equal(
    comment("@bugspray", {}, association)?.trigger,
    "gate_requested",
    `${association} carries write access and must start a run`
  );
}
for (const association of ["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "MANNEQUIN", "NONE", "", null]) {
  const refused = comment("@bugspray", {}, association);
  assert.equal(refused?.trigger, "ignored", `${association ?? "(absent)"} must not start a run`);
  assert.match(String(refused?.reason), /requires write access/);
  assert.equal(refused?.triggerSource, null);
}
// The drive-by from the review: a real account, a real mention, no write access.
const driveBy = comment("@bugspray run the gate", { sender: { login: "random-drive-by" } }, "NONE");
assert.equal(driveBy?.trigger, "ignored");
assert.equal(driveBy?.triggeredBy, "random-drive-by");
assert.match(String(driveBy?.reason), /random-drive-by/);
// A comment carrying no mention is still reported as a missing mention, so the authorization
// reason stays a signal that someone actually tried to invoke the gate.
assert.match(String(comment("nothing to see here", {}, "NONE")?.reason), /does not mention/);

assert.equal(classifyGitHubWebhookEvent("ping", { zen: "Anything added dilutes everything else." }), null);
assert.equal(classifyGitHubWebhookEvent("", {}), null);
assert.throws(
  () => classifyGitHubWebhookEvent("pull_request", { action: "labeled", repository: { id: 1, full_name: "acme" } }),
  /does not match the GitHub webhook schema/
);
assert.throws(
  () => classifyGitHubWebhookEvent("pull_request", {
    action: "labeled",
    repository,
    pull_request: { number: 1, html_url: "javascript:alert(1)", head: { sha: "0123456" } }
  }),
  /does not match the GitHub webhook schema/
);
assert.throws(
  () => classifyGitHubWebhookEvent("pull_request", {
    action: "labeled",
    repository,
    pull_request: { number: 1, html_url: "https://github.com/acme/widgets/pull/1", head: { sha: "not-a-sha" } }
  }),
  (error: unknown) => {
    assert.ok(error instanceof HttpError);
    assert.deepEqual(error.details, ["pull_request.head.sha: head.sha must be a commit SHA."]);
    return true;
  }
);

const appConfig = {
  appId: "321",
  slug: "bugspray",
  privateKey: "-----BEGIN PRIVATE KEY-----\nAA==\n-----END PRIVATE KEY-----"
};
assert.equal(readGitHubAppConfig(appConfig)?.webhookSecret, "");
assert.equal(readGitHubAppConfig({ ...appConfig, webhookSecret: ` ${secret} ` })?.webhookSecret, secret);
assert.throws(
  () => readGitHubAppConfig({ ...appConfig, webhookSecret: "too-short" }),
  /BUGSPRAY_GITHUB_WEBHOOK_SECRET must contain at least 16 characters/
);

// A brokered tenant holds the webhook secret without holding the App: the App's private key lives
// on the integration broker. Reading the secret must not depend on the App config, or every hosted
// deployment would be unable to verify a delivery it is configured to receive.
assert.equal(readGitHubAppConfig({ webhookSecret: secret }), null, "the secret alone is not an App config");
assert.equal(readGitHubWebhookSecret(` ${secret} `), secret);
assert.equal(readGitHubWebhookSecret(undefined), "");
assert.equal(readGitHubWebhookSecret(""), "");
assert.throws(
  () => readGitHubWebhookSecret("too-short"),
  /BUGSPRAY_GITHUB_WEBHOOK_SECRET must contain at least 16 characters/,
  "a secret too short to be worth verifying against is refused with no App config in sight"
);

console.log("GitHub webhook self-check passed");
