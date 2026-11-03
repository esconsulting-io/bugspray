# bugspray

QA inbox for agents to submit bug findings with browser videos, reproduction steps, logs, traces, and Playwright repro scripts.

bugspray provides both the self-describing MCP server and HTTP API documented below. Agents can connect through MCP without a separate bugspray skill file.

## Deploy

Hosted bugspray uses one isolated Cloudflare data plane per tenant: a dedicated Worker hostname, D1 database, private R2 bucket, Queue, Container namespace, encryption key, and path-scoped Cloudflare Access configuration. `bugspray.io` is the shared workspace entry point: it validates workspace names against the broker registry and remembers only the last workspace used by that browser. The hint never grants access; the selected tenant's Cloudflare Access policy still authenticates and authorizes every user. A shared integration broker enables this routing plus customer self-service Linear, Slack, and GitHub connection without distributing global provider secrets. See [the deployment guide](docs/deployment.md), [production observability runbook](docs/observability.md), and [tenant-isolation architecture](docs/tenant-isolation-plan.md).

Tenant operators use `pnpm tenant:onboard` after the [one-time operator setup](docs/deployment.md#operator-configuration). The command provisions resources, opens the manifest PR, waits for the operator to merge it, and continues through the existing canary approval and deployment. It manages its own checkouts and loads only the credentials needed by each stage.

## Run Locally

Requires Node.js 22.12+ and pnpm.

```bash
pnpm install
pnpm dev
```

Open:

```txt
http://localhost:3737
```

API:

```txt
http://localhost:3737/api
```

### Existing shared components only

This branch uses the unmodified AgentFlow UI 1.4.10 release. Missing shared components and capabilities are deferred for human review; do not add replacements here or changes to the shared library. The findings list uses the existing dropdown for URL-backed sorting, title links for navigation, and table checkboxes for selection. It does not depend on the proposed shared table/control extensions.

### Populated UI preview

In an isolated local checkout, start `pnpm dev` once to initialize its own database, then run `pnpm preview:seed` (requires `ffmpeg` and Playwright Chromium; install it with `pnpm exec playwright install chromium` if needed). The additive seed preserves existing findings and comments and creates 52 synthetic findings, two recorded sample videos, screenshots, timestamped and plain reproduction steps, multiple reproduction outcomes, comments/activity, and five authentication profiles. Rerunning it does not duplicate rows. Generated media and SQLite records stay untracked under `data/`. The command prints the two finding numbers with video evidence.

Restart the same preview server with:

```bash
BUGSPRAY_UI_PREVIEW=1 BUGSPRAY_ENABLE_REPRO_EXECUTION=0 PORT=3737 pnpm dev
```

Use a free port for this checkout. Findings and comments remain editable in local SQLite. Settings, connected GitHub/Linear/Slack examples, and admin metrics use read-only display fixtures; provider actions and reproduction execution are blocked. No credentials are included. Demo authentication profiles illustrate states and do not contain login sessions. The preview fixture switch is rejected in production.

## Product catalog

Products provides a shared application catalog through the UI, HTTP API and MCP. Create a product, organize it into areas, and save workflows describing behavior and its expected result. Workflows require only a name, behavior and expected result; prerequisites and ordered steps are optional. Read-only members can browse; reviewer-or-higher members and authorized MCP automation can author records. Active names are unique within their parent after Unicode and whitespace normalization. Workflow editing/history, moves, archival and reference videos are later increments. Catalog authoring does not record QA results, change findings or surface coverage, or execute tests.

The product endpoints are `GET/POST /api/products` and `GET/PATCH /api/products/:productId`. MCP exposes `list_products`, `get_product`, `create_product` and `update_product` in both local and hosted modes. Mutations require a client-generated `requestId`; edits also require the last-read `expectedVersion`. Reuse the same request ID and content after an ambiguous failure. Conflicts preserve UI drafts and let the author review the current saved version before saving again. Lists default to 20 records, support up to 100, and return an opaque continuation cursor.

Workflow endpoints are `POST /api/product-areas/:areaId/workflows`, `GET /api/product-workflows?productId=...&areaId=...&limit=...&cursor=...`, and `GET /api/product-workflows/:workflowId` (optional `productId` checks its parent). MCP exposes `create_product_workflow`, `list_product_workflows` and `get_product_workflow` even without browser discovery. Creation saves the identity and first immutable definition atomically; a failed create saves neither. Detail returns the current definition and both stable IDs, with UI copy actions. Historical/revision-specific links and batch retrieval belong to SYN-1324/SYN-1427; no definition-specific URL is exposed here. Repository manifests retain ownership of test commands and suite declarations. Share `/products/:productId/workflows/:workflowId`; it contains no area ID. Behavior, prerequisites and steps preserve literal input text. Individual text/count bounds and the 256 KiB serialized content limit apply equally across adapters.

`pnpm test:catalog` checks the catalog service, HTTP/MCP parity, SQLite and actual local D1 transactions, and UI contracts; it also runs within `pnpm test`. Install Chromium with `pnpm exec playwright install chromium`, then run `pnpm test:catalog:browser` for the isolated browser regression suite. The browser suite writes screenshots to a temporary directory (override with `CATALOG_QA_OUTPUT`); its read-only fixture checks presentation, while server tests check authorization.

Apply migration `0043_product_workflow_catalog.sql` before deploying hosted catalog consumers. The existing migration already includes workflow identities and definitions; no additional migration is needed for workflow create/read. Local startup initializes that same additive DDL without replaying unrelated hosted migrations. Rollback retains the catalog tables and data. Migration and deployment remain separate operator actions.

## MCP Server

bugspray exposes a self-describing Streamable HTTP MCP server at `/mcp`. It contains the current typed tools, reporting resources, submission schema, and deterministic Playwright guidance, so clients do not need a separate bugspray skill file. The Settings page generates OAuth-first install commands and configuration for Codex, Claude Code, Cursor, Gemini CLI, and OpenCode.

Connect Codex to Bugspray's universal MCP endpoint, then choose and authorize a workspace in the browser:

```bash
codex mcp add bugspray \
  --url https://mcp.bugspray.io/mcp
codex mcp login bugspray
```

The OAuth flow lets the user choose a registered workspace, signs them into that workspace, shows the requesting client and permissions, and issues short-lived tokens bound to that one tenant. The universal endpoint ignores caller-supplied tenant headers and resolves the destination only from the hashed grant. The tenant re-checks membership and role on every MCP request, so another tenant cannot be selected with the token and removing the user immediately invalidates the connection. Tool and schema changes are served remotely; reconnect or restart the client to discover them.

Unattended sweeps cannot complete an interactive login. Create a dedicated service token with only the `mcp` scope, expose it to that one agent as `BUGSPRAY_MCP_TOKEN`, and configure the explicit automation fallback:

```bash
codex mcp add bugspray \
  --url https://TENANT.bugspray.io/mcp \
  --bearer-token-env-var BUGSPRAY_MCP_TOKEN
```

Service tokens are tenant-bound, expiring, revocable, and stored only as hashes. Do not reuse one token across scheduled sweeps or interactive users.

### Codex plugin pilot

The repo-local Bugspray plugin packages the universal MCP server for installation through Codex's plugin browser. The same plugin supports Syncly and every other registered tenant; the workspace is chosen during OAuth instead of being embedded in the plugin.

```bash
codex plugin marketplace add .
```

Open `/plugins`, install **Bugspray** from the **Personal** marketplace, and start a new session. Connect Bugspray when prompted; no service-token environment variable is required for interactive use.

The repository also retains a local stdio MCP for development and visible-browser authentication. When it points at a hosted bugspray origin, it stages artifacts directly into R2 with multipart uploads instead of putting the files inside one MCP request. Start bugspray with `pnpm dev`, then configure a client to spawn:

```json
{
  "mcpServers": {
    "bugspray": {
      "command": "pnpm",
      "args": ["--dir", "/absolute/path/to/qa-suite", "run", "mcp"],
      "env": {
        "BUGSPRAY_URL": "http://127.0.0.1:3737",
        "QA_SUITE_TOKEN": "${QA_SUITE_TOKEN}"
      }
    }
  }
}
```

Point `BUGSPRAY_URL` at a deployed HTTPS origin when the local bridge should work with hosted findings. This trusted development bridge still uses that deployment's bootstrap `QA_SUITE_TOKEN` because it calls the REST and artifact APIs directly; interactive remote clients should use OAuth and unattended remote clients should use a dedicated `mcp`-scoped service token instead. Administrator mutations still require a signed-in UI session. For a skill-free evaluation, disable the `agent-qa-suite` skill in the test client and connect only this MCP server.

Available tools:

- `get_reporting_guide`
- `search_findings`
- `get_finding`
- `wait_for_findings`
- `assign_finding`
- `get_ingestion_stats`
- `list_auth_profiles`
- `submit_feedback`
- `submit_finding`

The hosted Cloudflare MCP additionally exposes authenticated discovery session, `browser_*`, and scoped workflow coverage tools (`get_surface_coverage`, `record_surface_coverage`, `forget_surface_coverage`). Coverage keeps one current record per stable workflow, preserves verification time, and rotates incomplete work with older verified checks. Agents checkpoint completed workflows within the selected profile/application origin; explicit forgetting changes only obsolete QA metadata. An agent selects a ready profile or one with automatic reauthentication configured, starts and polls an isolated session, explores only within that profile's application origin, and captures staged screenshots or a clean WebM for `submit_finding`. Sessions expire after 15 idle minutes or two hours total and never return credentials or cookies. Bugspray saves the latest validated browser state when a session starts or stops; if it has expired, hosted deployments can automatically sign in with encrypted dedicated test-account credentials configured in Settings. The local stdio MCP additionally exposes `authenticate_profile` for visible sign-in. Agents can use `submit_feedback` when bugspray's tools, guidance, authentication, errors, or submission experience are confusing or block reporting. The finding submit tool requires final-state verification; a duplicate-check attestation containing `confirmed: true`, the `search_findings` queries used, and a brief review result; inspected visual evidence classified as static (screenshots required) or temporal (reviewed video and an observed-sequence summary required), with both allowed; a deterministic Playwright repro or a concrete reason it cannot be provided; explicit authentication intent; a best-effort internal analysis; and low, medium, or high confidence in that analysis. Protected findings must select a ready server-managed profile returned by `list_auth_profiles`; findings without one are outside the current supported scope. The server also exposes `bugspray://reporting-guide`, `bugspray://ingestion-schema`, and the `report_verified_bug` prompt.

The paste-ready Cursor cloud automation prompt for scheduled Syncly Next QA lives in [docs/cloud-agent-instructions.md](docs/cloud-agent-instructions.md). Treat that file as the canonical prompt when creating or updating the automation.

The pull request quality gate runs a separate, PR-scoped advisory sweep whose canonical prompt is [docs/pr-sweep-agent-instructions.md](docs/pr-sweep-agent-instructions.md). It shares the evidence, verification, and state-restoration discipline of the scheduled prompt, but coverage is directed by the impacted routes of one diff, the time box is harder, and it can never block a merge. Pointing such a sweep at a per-PR host rather than the shared tenant build needed a change to authentication profiles; [docs/pr-gate-auth-profile-origin.md](docs/pr-gate-auth-profile-origin.md) records why that constraint existed, which options were rejected, and what was built instead.

For browser-based repro scripts on a machine without Chrome/Chromium, run once:

```bash
pnpm exec playwright install chromium
```

## Review Findings

The findings inbox supports search, sorting, status filtering, and include/exclude tag filters. Findings can be triaged through their status, marked as false positives with optional feedback, reproduced from an attached Playwright script, or opened as Linear and GitHub issues after those integrations are configured.

## Authenticated Repros

Create authentication profiles in **Settings** with a login URL and a protected verification URL. During local development, **Authenticate** opens a visible Chrome window through Playwright. For a hosted deployment, run the local stdio MCP bridge against that deployment and call `authenticate_profile` so visible Chrome opens on the trusted workstation instead. Complete the login, including Google OAuth if needed, then close the window. bugspray validates the session in a fresh context and loads it before running findings assigned to that profile.

Authentication state is sensitive and is never returned by the API, exposed through MCP, or stored as a finding artifact. Use dedicated low-privilege test accounts. Login-page findings should remain explicitly logged out.

### Repository suite inventory

The [suite registry foundation](docs/suite-registry.md) provides strict versioned repository manifests and candidate-commit/digest-bound import/read snapshots through `pnpm registry`. It includes SQLite and D1 storage adapters. Catalog resolution, suite presentation and derived reverse links remain pending SYN-1427; registration declares intended coverage and never implies a test ran or passed.

### Preview Origins

A discovery session normally explores only the origin of its profile's verification URL. To let one explore a per-pull-request preview host instead, set **Preview origins** on the profile in Settings, then pass `applicationUrl` to `start_authenticated_discovery`. The session opens on that origin, and it replaces the profile's origin for the whole session rather than adding to it.

Patterns are HTTPS origins with no port, path, or credentials, and they name per-pull-request preview builds only. The leading label must be `pr-` followed by digits, either literally (`https://pr-1234.next.syncly-dev.net`) or as the `pr-*` wildcard standing for those digits (`https://pr-*.next.syncly-dev.net`), over at least two further labels. This is the same host shape the API exempts from its tenant/origin veto, so the two repositories agree on blast radius.

That shape is what makes the dangerous hosts inexpressible rather than merely unmatched. `https://auth.syncly-dev.net` cannot be written as a pattern at all, so the identity provider that holds the durable session cookie can never be allowlisted. Neither can any tenant application — `acme`, `lumon`, `syncly` and `devcorpx10` are tenant slugs, not `pr-<digits>` — so turning preview sweeps on never authorises pointing an authenticated session at a customer's app. There is no bare `*.` label form, so no pattern spans a registrable domain or a public suffix, including multi-part ones such as `co.uk` that a label count cannot see. A wildcard widens a pattern across pull-request numbers on one suffix the operator wrote out in full, and nothing else.

A profile with no patterns rejects every override, which is the default and leaves existing profiles and the scheduled sweep unchanged. Setting patterns is an administrator action; a service token cannot do it.

A profile still allows only one discovery session at a time, so concurrent pull-request sweeps need one preview-enabled profile each. `list_auth_profiles` reports `previewOriginPatterns` so a caller can find the profiles that cover a given preview host and take a free one.

## Submit a Finding

```bash
curl -X POST http://localhost:3737/api/findings \
  -F 'metadata={
    "title":"[Settings] Save button opens blank modal",
    "description":"What happened:\nClicking Save opens a blank confirmation modal.\n\nExpected behavior:\nThe modal explains the save result and offers actions.\n\nActual behavior:\nThe modal body is empty.\n\nUser impact:\nUsers cannot tell whether their profile was saved.\n\nEvidence:\nSee the attached video and console log.",
    "analysis":"The settled modal contradicts the documented save result. The request and implementation path were not inspected, so the root cause remains unknown.",
    "analysisConfidence":"medium",
    "url":"http://localhost:3000/settings/profile",
    "severity":7.5,
    "reproSteps":["Open /settings/profile","Change Display Name","Click Save","Observe blank modal"],
    "tags":["settings","modal","save"],
    "agentName":"codex-cli",
    "appBaseUrl":"http://localhost:3000"
  }' \
  -F video=@./artifacts/bug-video.webm \
  -F trace=@./artifacts/trace.zip \
  -F consoleLog=@./artifacts/console.json \
  -F networkLog=@./artifacts/network.json \
  -F reproScript=@./repros/save-button-blank-modal.spec.ts
```

If `QA_SUITE_TOKEN` is set, add:

```bash
-H "Authorization: Bearer $QA_SUITE_TOKEN"
```

## Video Review

The original uploaded video is always retained. Local development can use `ffmpeg` to create an H.264 MP4 download alongside a WebM. The hosted Worker does not transcode during ingestion; it serves and downloads the original R2 object, while repro-runner videos are kept in the format Playwright produced.

## Linear

Connect the Bugspray Linear app on the **Settings** page, then select an available team. The workspace-level OAuth installation uses `actor=app`, while each created issue records the authenticated Bugspray user who initiated it. Assigning a finding also assigns its linked Linear issue by matching the member email; assignments made before issue creation are applied when the issue is created. Bugspray stores the rotating OAuth token set encrypted in the tenant data plane; personal API keys are not supported. Existing creation-only installations must reconnect once to grant issue-write access.

Bugspray engineering registers the distributed Linear OAuth app once with callback URL `https://integrations.bugspray.io/oauth/linear/callback`. Each tenant administrator installs it into that tenant's workspace through Settings. See [the deployment guide](docs/deployment.md#one-time-integration-broker-setup).

Used for links back from Linear to bugspray, and required in production:

```bash
QA_SUITE_PUBLIC_URL=https://syncly.bugspray.io
```

## GitHub

Connect the Bugspray GitHub App on the **Settings** page, grant it access only to the intended repositories, and select the issue target. Bugspray stores the installation and repository IDs, then creates each issue with a short-lived installation token scoped to that repository. No personal access token is stored.

Bugspray engineering registers the distributed GitHub App once. Each tenant owner installs it only for that tenant's repositories through Settings. See [the deployment guide](docs/deployment.md#one-time-integration-broker-setup).

## Slack

Connect Slack on the bugspray **Settings** page, then choose one channel. Every successfully submitted finding posts its title, severity, source URL, and bugspray detail link to that channel unless its metadata sets `notifySlack` to `false`. Slack delivery failures are logged without rejecting the finding.

Bugspray engineering registers the distributed Slack app once. Each tenant owner connects that tenant's workspace and channel through Settings. See [the deployment guide](docs/deployment.md#one-time-integration-broker-setup).

## Metadata Schema

Agents can discover the live ingestion contract from the running server:

```http
GET /api/findings/schema
```

The `metadata` multipart field must be a JSON object with only these fields:

```ts
{
  title: string;           // required, non-empty
  description: string;     // required; sections: What happened, Expected behavior, Actual behavior, User impact, Evidence
  analysis: string;        // required internal best-effort explanation, checks, alternatives, intent questions, and limitations
  analysisConfidence: "low" | "medium" | "high"; // required confidence in the analysis, not the reproduction
  url: string;             // required, absolute http(s) URL where the bug occurred
  severity: number;        // required, 1.0 through 10.0
  reproSteps: string[];    // required, at least one non-empty step; mark typed values as [`text`](copy)
  tags?: string[];         // optional, up to 10 unique non-empty tags, 32 characters each
  agentName?: string | null;
  sourceRunId?: string | null;
  appBaseUrl?: string | null;
  requiresAuth?: boolean;  // true for protected findings
  authProfileId?: string | null; // ready configured profile; required when requiresAuth is true
  notifySlack?: boolean;   // override the default Slack notification behavior for this finding
}
```

Bad submissions return `400` with field-level details:

```json
{
  "error": "metadata does not match the finding schema.",
  "helpUrl": "/api/findings/schema",
  "details": [
    "metadata.description is required and must be a non-empty string.",
    "metadata.severity must be a number from 1.0 to 10.0."
  ],
  "ingestion": {
    "endpoint": "POST /api/findings",
    "contentType": "multipart/form-data"
  }
}
```

Every `POST /api/findings` attempt is logged as an ingestion event (SQLite locally and D1 when hosted). Successes, schema errors, upload errors, and server errors are included so success/error-first rates can be reviewed in Settings or through:

```http
GET /api/ingestion-stats
```

## Helper CLI

```bash
pnpm qa-submit \
  --title "[Settings] Save button opens blank modal" \
  --description ./finding.md \
  --analysis ./analysis.md \
  --analysis-confidence medium \
  --url "http://localhost:3000/settings/profile" \
  --severity 7.5 \
  --steps ./steps.json \
  --tags '["settings","modal","save"]' \
  --video ./video.webm \
  --trace ./trace.zip \
  --console ./console.json \
  --network ./network.json \
  --repro ./repro.spec.ts
```

`steps.json` and `--tags` values must be JSON string arrays. Either value can also point to a JSON file. Pass `--notifySlack true` or `--notifySlack false` to override Slack delivery for one finding.

## Repro Script Contract

Repro scripts run automatically when attached. Locally they run as child processes when `BUGSPRAY_ENABLE_REPRO_EXECUTION` is enabled; in Cloudflare they run in one disposable Container per Queue job. Uploaded scripts remain trusted team code rather than a hostile multi-tenant sandbox. Settings controls the run timeout and the default app base URL used when a finding does not provide one.

Uploaded Playwright repro scripts receive:

```txt
QA_FINDING_ID
QA_REPRO_RUN_ID
QA_REPRO_RESULT_PATH
QA_REPRO_OUTPUT_DIR
QA_REPRO_TIMEOUT_SECONDS
APP_BASE_URL
```

When a finding selects an authentication profile, bugspray loads its saved state through Playwright configuration before the script starts. Repro scripts should contain product actions only and must not perform login or include credentials.

In `reproSteps`, mark values the user must type or paste as ``[`typed text`](copy)``. Bugspray shows a copy icon on hover or keyboard focus and copies exactly that value, preserving whitespace and newlines. Use a longer backtick delimiter if the value contains backticks. Keep dropdown options, buttons, keys, navigation routes, and observed output in ordinary backticks. The marker is optional for existing findings; GitHub and Linear exports keep ordinary code formatting without the copy link. Never include secrets.

Validated agent repros map every submitted reproduction step to one literal, sequential Playwright block: `await test.step("Repro 1", async () => { ... })`, `Repro 2`, and so on. Each block may contain one action, several actions that form the documented step, or the step's observation. Bugspray rejects count/order mismatches and uses executed markers to timestamp, highlight, and seek reproduction steps in the retained video. Existing canonical scripts without markers remain runnable until replaced.

The script must write structured JSON to `QA_REPRO_RESULT_PATH`:

```json
{
  "outcome": "reproduced",
  "summary": "The blank modal still appears after clicking Save.",
  "error": null
}
```

Allowed outcomes:

```txt
reproduced
not_reproduced
inconclusive
failed_to_run
```

## Storage

Local development stores SQLite and artifacts under `QA_SUITE_DATA_DIR` (the repository `data/` directory by default). A Cloudflare deployment instead stores all application records in D1 and all finding, repro, and encrypted authentication-state objects in a private R2 bucket. Hosted repro stdout and stderr artifacts expire after 30 days; the scheduled cleanup removes both the R2 object and its D1 artifact record. Explicit Worker logs use Cloudflare's bounded retention, while invocation logs are disabled to control volume. Local beta data is not imported, modified, or deleted by deployment.
