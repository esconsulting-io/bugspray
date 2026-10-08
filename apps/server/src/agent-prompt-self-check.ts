import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const repositoryRoot = new URL("../../../", import.meta.url);
const [cloudPrompt, prSweepPrompt] = await Promise.all([
  readFile(new URL("docs/cloud-agent-instructions.md", repositoryRoot), "utf8"),
  readFile(new URL("docs/pr-sweep-agent-instructions.md", repositoryRoot), "utf8")
]);

const section = (document: string, startHeading: string, endHeading?: string) => {
  const start = document.indexOf(startHeading);
  assert.notEqual(start, -1, `missing section: ${startHeading}`);
  const end = endHeading ? document.indexOf(endHeading, start + startHeading.length) : document.length;
  assert.notEqual(end, -1, `missing section: ${endHeading}`);
  return document.slice(start, end);
};

const prAuthentication = section(prSweepPrompt, "## Authentication and the preview origin", "## Coverage");
const prSharedData = section(
  prSweepPrompt,
  "## The preview runs against the shared dev-next backend",
  "## Out of scope"
);
const prFindings = section(prSweepPrompt, "## Findings", "## Session recovery");
const prCleanup = section(prSweepPrompt, "## Cleanup and run summary");
const finalCleanupContract =
  /Always call `stop_discovery_session`[^.]*when\s+the sweep finishes or becomes blocked/i;

for (const prompt of [cloudPrompt, prSweepPrompt]) {
  assert.match(prompt, /get_reporting_guide/, "canonical prompts delegate reporting mechanics to the live guide");
  assert.match(
    prompt,
    /connectionError.{0,250}tooling blocker.{0,250}submit no\s+finding/s,
    "canonical prompts fail closed when live policy is unavailable"
  );
  assert.match(prompt, /pending draft outlives the practical preflight budget/, "draft handling stays bounded");
  assert.match(prompt, /exact `id` returned by\s+`start_authenticated_discovery`/, "prompts capture the returned ID");
  assert.match(prompt, /pass that value unchanged in\s+the `sessionId` argument/, "prompts map ID to sessionId");
  assert.match(prompt, finalCleanupContract, "canonical prompts require cleanup after success and blockers");
  assert.match(prompt, /up to 60 seconds/, "canonical prompts bound discovery recovery");
  assert.match(prompt, /browser_snapshot/, "canonical prompts inspect state after recovery");
  assert.match(prompt, /instead\s+of automatically replaying/, "canonical prompts do not replay an uncertain action");
  assert.match(prompt, /same discovery session ID in the `sessionId` argument/, "cleanup reuses the original ID");
  assert.match(prompt, /cleanup cannot be confirmed/, "canonical prompts surface uncertain cleanup");
  assert.match(prompt, /Never extract[^.]*cookies/i, "canonical prompts keep credentials out of computer use");
  assert.doesNotMatch(prompt, /bugspray\./, "plugin prompts use exposed tool names without the legacy MCP prefix");
  assert.doesNotMatch(prompt, /await test\.step\("Repro/, "live repro mechanics stay in get_reporting_guide");
  assert.doesNotMatch(prompt, /get_finding_video_download/, "live validation mechanics stay in get_reporting_guide");
  const weakenedCleanup = prompt.replace(
    /when\s+the sweep finishes or becomes blocked/i,
    "only when the sweep becomes blocked"
  );
  assert.doesNotMatch(weakenedCleanup, finalCleanupContract, "cleanup guard rejects a blocker-only obligation");
}

assert.match(cloudPrompt, /https:\/\/syncly\.next\.syncly-dev\.net\//);
assert.match(cloudPrompt, /Syncly next test user/);
assert.match(cloudPrompt, /ready or automatic reauthentication/i);
assert.match(cloudPrompt, /Review Memories/i);
assert.match(cloudPrompt, /rotate coverage/i);
assert.match(cloudPrompt, /get_surface_coverage/);
assert.ok(cloudPrompt.indexOf("Call `list_auth_profiles`") < cloudPrompt.indexOf("call `get_surface_coverage`"));
assert.match(cloudPrompt, /exact application origin/);
assert.match(cloudPrompt, /After each completed workflow, checkpoint/);
assert.match(cloudPrompt, /record_surface_coverage/);
assert.match(cloudPrompt, /workflowKey/);
assert.match(cloudPrompt, /coverage_gap.*recheck/);
assert.match(cloudPrompt, /Never forget useful coverage merely to make room/);
assert.match(cloudPrompt, /at least three non-trivial workflows/i);
assert.match(cloudPrompt, /at least 10 minutes actively testing/i);
assert.match(cloudPrompt, /browser_drag/);
assert.match(cloudPrompt, /restore the original state/i);
assert.match(cloudPrompt, /initial discovery polling to 60 seconds/i);
assert.match(
  cloudPrompt,
  /If the session finishes or remains unready,[\s\S]{0,180}stop it[\s\S]{0,180}submit no finding[\s\S]{0,180}blocker/i
);

assert.match(prSweepPrompt, /directed, advisory QA sweep/i);
for (const placeholder of [
  "<PR_NUMBER>",
  "<PREVIEW_URL>",
  "<HEAD_SHA>",
  "<AUTH_PROFILE>",
  "<BUGSPRAY_RUN_ID>",
  "<ROUTE_TABLE>"
]) {
  assert.match(prSweepPrompt, new RegExp(placeholder), `missing PR sweep input: ${placeholder}`);
}
assert.match(prSweepPrompt, /If `<ROUTE_TABLE>` is empty[\s\S]*start no discovery session[\s\S]*submit no finding/i);
assert.match(prSweepPrompt, /Do not state or imply a merge recommendation[\s\S]*risk verdict[\s\S]*readiness/i);
assert.match(
  prAuthentication,
  /start_authenticated_discovery[\s\S]*profileId[\s\S]*sourceRunId[\s\S]*applicationUrl/,
  "preview discovery supplies every required gate argument"
);
const failClosedOriginContract =
  /If the first snapshot is not on `<PREVIEW_URL>`, stop immediately:[\s\S]{0,180}`stop_discovery_session`[\s\S]{0,180}submit no finding[\s\S]{0,180}blocker/i;
assert.match(prAuthentication, failClosedOriginContract);
assert.doesNotMatch(
  prAuthentication.replace("stop immediately:", "continue testing and later:"),
  failClosedOriginContract,
  "origin guard rejects an informational mismatch"
);
assert.match(prAuthentication, /ready or\s+`automaticReauthConfigured`/i);
assert.match(prAuthentication, /for up to\s+60 seconds until ready or finished/i);
assert.match(
  prAuthentication,
  /If it finishes or remains unready,[\s\S]{0,180}`stop_discovery_session`[\s\S]{0,180}submit no finding[\s\S]{0,180}blocker/i
);
assert.match(prSweepPrompt, /<ROUTE_TABLE>/);
assert.match(prSweepPrompt, /Hard ceiling: 20 minutes/i);
assert.match(prSweepPrompt, /Explore for at most 15 minutes[\s\S]*final 5 minutes/i);
assert.match(prSharedData, /Never modify or delete a record you did not create/i);
assert.match(prSharedData, /Never trigger an action that sends outbound/i);
assert.match(prSharedData, /Restore the original state/i);
assert.match(prSharedData, /fresh reload/i);
assert.match(prFindings, /APP_BASE_URL/);
assert.match(prFindings, /pr-<PR_NUMBER>/);
assert.match(prFindings, /Set `sourceRunId` to `<BUGSPRAY_RUN_ID>`/);
assert.match(prFindings, /Set `appBaseUrl` to `<PREVIEW_URL>`/);
assert.match(prFindings, /`url` to the exact preview URL/);
assert.match(prFindings, /authentication.*mode: "profile"/s);
assert.match(prFindings, /record `<HEAD_SHA>`[\s\S]*durable tenant host/);
assert.doesNotMatch(prSweepPrompt, /\brequiresAuth\b|\bauthProfileId\b/);
assert.match(prSweepPrompt, /without claiming that the pull request caused it/i);
assert.match(prCleanup, /Any residue left behind, by exact identifier/i);
assert.match(prCleanup, /Whether discovery cleanup was confirmed/i);

console.log("agent prompt self-check passed");
