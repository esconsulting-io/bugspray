import assert from "node:assert/strict";
import {
  LinearIssueReadError,
  LinearNotConnectedError,
  createLinearIssueReader,
  parseTicketKey,
  plannedTicketMessage,
  verifyPlannedTicket,
  type LinearIssueReader,
  type LinearPlannedIssue,
  type PlannedTicketStatus
} from "./merge-risk-ticket.js";

// Parsing: accepted branch and title shapes, normalised to upper-case team keys.
const branchPositives: Array<[string, string]> = [
  ["ES-123/add-budget-export", "ES-123"],
  ["es-123-add-export", "ES-123"],
  ["feat/ES-123-x", "ES-123"],
  ["tobi/es-45-fix-login", "ES-45"],
  ["ENG-7", "ENG-7"],
  ["fix/eng-7_underscore", "ENG-7"],
  ["release/v1-2/eng-9", "ENG-9"]
];
for (const [branch, key] of branchPositives) {
  assert.deepEqual(parseTicketKey({ title: "Untracked title", branch }), {
    key, teamKey: key.split("-")[0], number: Number(key.split("-")[1]), source: "branch"
  }, branch);
}
const titlePositives: Array<[string, string]> = [
  ["[ES-123] Add budget export", "ES-123"],
  ["ES-123: Add budget export", "ES-123"],
  ["es-123 Add budget export", "ES-123"],
  ["Add budget export [es-77]", "ES-77"],
  ["Add budget export (ENG-5)", "ENG-5"],
  ["feat(ES-9): add export", "ES-9"],
  ["fix: ES-10 handle empty export", "ES-10"],
  ["feat(api)!: ES-11 drop v1", "ES-11"]
];
for (const [title, key] of titlePositives) {
  assert.equal(parseTicketKey({ title, branch: "main" })?.key, key, title);
  assert.equal(parseTicketKey({ title, branch: "main" })?.source, "title", title);
}

const negatives: Array<{ title?: string; branch?: string }> = [
  { title: "Bump to v1-2", branch: "release/v1-2" },
  { title: "Support UTF-8 payloads", branch: "fix/utf-8-payloads" },
  { title: "Revert abc1234-def", branch: "revert-abc1234" },
  { title: "Rebuild from 9f8e7d6c-1", branch: "deadbeefcafe-12" },
  { title: "Fix ISO-8601 parsing in ES-123 module", branch: "fix/iso-8601" },
  { title: "Upgrade [node-22] runtime", branch: "chore/node-22" },
  { title: "Patch CVE-2024-1234", branch: "security/cve-2024-1234" },
  { title: "Mention ES-123 mid-sentence", branch: "feature/add-es-123" },
  { title: "Zero padded [ES-0]", branch: "es-0123" },
  { title: "", branch: "" },
  {}
];
for (const input of negatives) assert.equal(parseTicketKey(input), null, JSON.stringify(input));

// Title wins over the branch when both carry different keys; the branch key is reported.
assert.deepEqual(parseTicketKey({ title: "[ES-1] Export", branch: "ENG-2/export" }), {
  key: "ES-1", teamKey: "ES", number: 1, source: "title", ignoredBranchKey: "ENG-2"
});
assert.equal(parseTicketKey({ title: "[ES-1] Export", branch: "es-1-export" })?.ignoredBranchKey, undefined);
assert.equal(parseTicketKey({ title: "ES-3: first [ES-4]", branch: "" })?.key, "ES-3");

// Gate status paths with a fake reader.
const prCreatedAt = "2026-11-10T12:00:00.000Z";
function issue(overrides: Partial<LinearPlannedIssue> = {}): LinearPlannedIssue {
  return {
    identifier: "ES-123",
    url: "https://linear.app/acme/issue/ES-123/add-budget-export",
    title: "Add budget export",
    createdAt: "2026-11-09T12:00:00.000Z",
    team: { key: "ES" },
    state: { type: "started", name: "In Progress" },
    ...overrides
  };
}
function reader(result: LinearPlannedIssue | null | Error, seen: string[] = []): LinearIssueReader {
  return {
    async issueByKey(key) {
      seen.push(key);
      if (result instanceof Error) throw result;
      return result;
    }
  };
}
async function status(
  issueResult: LinearPlannedIssue | null | Error,
  input: { title?: string; branch?: string; prCreatedAt?: string | Date } = {},
  allowedTeamKeys: string[] = []
) {
  return verifyPlannedTicket(
    { title: input.title ?? "Add budget export", branch: input.branch ?? "es-123-add-export", prCreatedAt: input.prCreatedAt ?? prCreatedAt },
    reader(issueResult),
    { allowedTeamKeys }
  );
}

const seen: string[] = [];
const valid = await verifyPlannedTicket(
  { title: "Add budget export", branch: "ES-123/add-budget-export", prCreatedAt },
  reader(issue(), seen),
  { allowedTeamKeys: [] }
);
assert.deepEqual(seen, ["ES-123"]);
assert.deepEqual(valid, {
  status: "valid",
  key: "ES-123",
  source: "branch",
  url: "https://linear.app/acme/issue/ES-123/add-budget-export",
  issueTitle: "Add budget export",
  stateName: "In Progress"
});
assert.equal((await status(issue({ state: { type: "unstarted", name: "Todo" } }))).status, "valid");

const missingSeen: string[] = [];
assert.deepEqual(
  await verifyPlannedTicket({ title: "Add export", branch: "add-export", prCreatedAt }, reader(issue(), missingSeen), { allowedTeamKeys: [] }),
  { status: "missing_key" }
);
assert.deepEqual(missingSeen, [], "missing keys never call Linear");

assert.equal((await status(null)).status, "not_found");
assert.equal((await status(null)).key, "ES-123");

for (const [type, name] of [["backlog", "Backlog"], ["triage", "Triage"], ["completed", "Done"], ["canceled", "Canceled"], ["duplicate", "Duplicate"]]) {
  const result = await status(issue({ state: { type, name } }));
  assert.equal(result.status, "inactive_state", type);
  assert.equal(result.stateName, name);
}

// created_at boundary: strictly before the PR is required.
assert.equal((await status(issue({ createdAt: "2026-11-10T11:59:59.999Z" }))).status, "valid");
assert.equal((await status(issue({ createdAt: prCreatedAt }))).status, "created_after_pr");
assert.equal((await status(issue({ createdAt: "2026-11-10T12:00:00.001Z" }))).status, "created_after_pr");
assert.equal((await status(issue(), { prCreatedAt: new Date(prCreatedAt) })).status, "valid");
assert.equal((await status(issue({ createdAt: "2026-11-10T13:00:00+02:00" }))).status, "valid", "offsets compare as instants");

// Allowed-team list: empty allows any team; otherwise case-insensitive membership on both claim and issue.
assert.equal((await status(issue({ identifier: "OPS-4", team: { key: "OPS" } }), { branch: "ops-4-x" })).status, "valid");
assert.equal((await status(issue(), {}, ["es", " eng "])).status, "valid");
const blockedSeen: string[] = [];
assert.equal((await verifyPlannedTicket(
  { title: "x", branch: "ops-4-x", prCreatedAt }, reader(issue(), blockedSeen), { allowedTeamKeys: ["ES"] }
)).status, "team_not_allowed");
assert.deepEqual(blockedSeen, [], "a disallowed claimed team never calls Linear");
const moved = await status(issue({ identifier: "OPS-9", team: { key: "OPS" } }), {}, ["ES"]);
assert.equal(moved.status, "team_not_allowed", "an issue moved to another team is judged by its current team");
assert.equal(moved.key, "OPS-9");

// Fail closed, distinguishing disconnected workspace settings from transient/API failures, and logging redacted causes.
const warnings: Array<[string, Record<string, unknown>]> = [];
const originalWarn = console.warn;
console.warn = (...args: unknown[]) => {
  warnings.push([String(args[0]), (args[1] ?? {}) as Record<string, unknown>]);
};
try {
  const notConnected = await status(new Error("Connect Linear before selecting a team or creating an issue."));
  assert.deepEqual(notConnected, { status: "linear_not_connected", key: "ES-123", source: "branch" });
  assert.equal((await status(new LinearNotConnectedError("Linear disconnected."))).status, "linear_not_connected");
  assert.equal((await status(Object.assign(new Error("disconnected"), { code: "linear_not_connected" }))).status, "linear_not_connected");

  const unavailable = await status(new LinearIssueReadError("Linear API failed with Bearer lin_oauth_secret_token and lin_api_topsecret123 at https://internal.example.internal/graphql"));
  assert.deepEqual(unavailable, { status: "linear_unavailable", key: "ES-123", source: "branch" });
  assert.equal((await status(issue({ createdAt: "not a date" }))).status, "linear_unavailable");

  const notConnectedLog = warnings.find(([, details]) => details.kind === "merge_risk_linear_not_connected");
  assert.ok(notConnectedLog, "disconnected Linear lookup is logged");
  assert.equal(notConnectedLog[1].key, "ES-123");
  assert.match(String(notConnectedLog[1].cause), /Connect Linear before/);

  const unavailableLog = warnings.find(([, details]) => details.kind === "merge_risk_linear_unavailable");
  assert.ok(unavailableLog, "transient Linear lookup failure is logged");
  assert.equal(unavailableLog[1].key, "ES-123");
  assert.doesNotMatch(String(unavailableLog[1].cause), /lin_oauth_secret_token|lin_api_topsecret123|internal\.example\.internal/);
  assert.match(String(unavailableLog[1].cause), /\[redacted-secret\]/);
  assert.match(String(unavailableLog[1].cause), /\[redacted-url\]/);
} finally {
  console.warn = originalWarn;
}
await assert.rejects(status(issue(), { prCreatedAt: "garbage" }), /valid prCreatedAt/);

// Title wins and is reported alongside the ignored branch key.
const conflict = await status(issue(), { title: "[ES-123] Add budget export", branch: "ENG-2/other" });
assert.equal(conflict.status, "valid");
assert.equal(conflict.source, "title");
assert.equal(conflict.ignoredBranchKey, "ENG-2");
assert.match(plannedTicketMessage(conflict), /branch names ENG-2/);

// Every status has a short human message.
const messages: Record<PlannedTicketStatus, RegExp> = {
  valid: /^Planned in ES-123 \(In Progress\)$/,
  missing_key: /^No Linear issue key in the branch or title$/,
  not_found: /^Linear issue ES-123 was not found$/,
  team_not_allowed: /^Linear issue ES-123 is not in a team allowed/,
  created_after_pr: /^Linear issue ES-123 was created after this pull request was opened$/,
  inactive_state: /^Linear issue ES-123 is Backlog; it must be Todo or In Progress$/,
  linear_not_connected: /^Could not verify ES-123 with Linear because Linear is not connected in workspace settings/,
  linear_unavailable: /^Could not verify ES-123 with Linear \(Linear unavailable\)/
};
for (const [state, pattern] of Object.entries(messages) as Array<[PlannedTicketStatus, RegExp]>) {
  assert.match(plannedTicketMessage({ status: state, key: "ES-123", stateName: state === "valid" ? "In Progress" : "Backlog" }), pattern);
}

// Real reader: GraphQL request shape, strict parsing, not-found mapping, and token-free failures.
const token = "Bearer lin_oauth_secret_token";
const calls: Array<{ url: string; authorization: string | null; body: { query: string; variables: { id: string } } }> = [];
function linearReader(respond: () => Response | Promise<Response>, timeoutMs?: number) {
  return createLinearIssueReader({
    apiUrl: "https://linear.test/graphql",
    authorization: async () => token,
    timeoutMs,
    fetch: async (input, init) => {
      calls.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
        body: JSON.parse(String(init?.body))
      });
      if (init?.signal?.aborted) throw init.signal.reason;
      return respond();
    }
  });
}
const linearIssue = {
  identifier: "ES-123",
  url: "https://linear.app/acme/issue/ES-123/add-budget-export",
  title: "Add budget export",
  createdAt: "2026-11-09T12:00:00.000Z",
  team: { key: "ES" },
  state: { type: "unstarted", name: "Todo" }
};
assert.deepEqual(await linearReader(() => Response.json({ data: { issue: linearIssue } })).issueByKey("ES-123"), linearIssue);
assert.equal(calls[0].url, "https://linear.test/graphql");
assert.equal(calls[0].authorization, token);
assert.deepEqual(calls[0].body.variables, { id: "ES-123" });
assert.match(calls[0].body.query, /issue\(id: \$id\) \{ identifier url title createdAt team \{ key \} state \{ type name \} \}/);

assert.equal(await linearReader(() => Response.json({
  data: null,
  errors: [{ message: "Entity not found: Issue", extensions: { code: "INVALID_INPUT", userPresentableMessage: "Could not find referenced Issue." } }]
}, { status: 400 })).issueByKey("ES-999"), null);
assert.equal(await linearReader(() => Response.json({ data: { issue: null } })).issueByKey("ES-999"), null);

async function rejectsWithoutToken(respond: () => Response | Promise<Response>, pattern: RegExp) {
  const error = await linearReader(respond).issueByKey("ES-123").then(
    () => assert.fail("expected the Linear reader to throw"),
    (caught: unknown) => caught as Error
  );
  assert.match(String(error?.message ?? error), pattern);
  assert.doesNotMatch(String(error?.message ?? error), /lin_oauth_secret_token/);
}
await rejectsWithoutToken(() => Response.json({ errors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED" } }] }, { status: 400 }), /rate limited/);
await rejectsWithoutToken(() => new Response("slow down", { status: 429 }), /rate limited/);
await rejectsWithoutToken(() => Response.json({ errors: [{ message: "Authentication required" }] }, { status: 401 }), /HTTP 401/);
await rejectsWithoutToken(() => Response.json({ data: null, errors: [{ message: "Internal error" }] }), /rejected the issue lookup: Internal error/);
await rejectsWithoutToken(() => Response.json({ data: { issue: { ...linearIssue, state: { type: "started" } } } }), /invalid response/);
await rejectsWithoutToken(() => Response.json({ data: { issue: { ...linearIssue, createdAt: "yesterday" } } }), /invalid response/);
await rejectsWithoutToken(() => Response.json({ data: { issue: { ...linearIssue, extra: true } } }), /invalid response/);
await rejectsWithoutToken(() => Response.json({}), /no data/);

let observedSignal: AbortSignal | undefined;
await createLinearIssueReader({
  apiUrl: "https://linear.test/graphql",
  authorization: () => token,
  timeoutMs: 5,
  fetch: async (_input, init) => {
    observedSignal = init?.signal ?? undefined;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return Response.json({ data: { issue: linearIssue } });
  }
}).issueByKey("ES-123");
assert.equal(observedSignal?.aborted, true, "the reader bounds every lookup with a timeout signal");

const external = new AbortController();
external.abort(new Error("caller cancelled"));
await assert.rejects(linearReader(() => Response.json({ data: { issue: linearIssue } })).issueByKey("ES-123", external.signal), /caller cancelled/);

// End to end: a disconnected tenant fails closed as linear_not_connected through the real reader.
const disconnected = createLinearIssueReader({
  apiUrl: "https://linear.test/graphql",
  authorization: () => { throw new Error("Connect Linear before selecting a team or creating an issue."); },
  fetch: async () => assert.fail("no request without a Linear token")
});
const prevWarn = console.warn;
console.warn = () => {};
try {
  assert.equal((await verifyPlannedTicket({ title: "[ES-123] x", branch: "", prCreatedAt }, disconnected, { allowedTeamKeys: [] })).status, "linear_not_connected");
} finally {
  console.warn = prevWarn;
}

console.log("merge-risk ticket self-check passed");
