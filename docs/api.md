# API, MCP and finding reference

Use the [quickstart](../README.md#local-quickstart) first. Examples use an isolated local server with repro execution disabled and no provider credentials. Hosted deployments require their configured authentication and can expose different capabilities. The running server's schema and MCP tool discovery are authoritative.

## MCP setup

Streamable HTTP MCP is served at `/mcp` on the Bugspray origin. Settings generates client-specific configuration for remote OAuth connections. For an operator-managed broker, use that deployment's universal MCP endpoint, select a registered workspace, and approve the requested permissions. Tokens are bound to that tenant; the gateway ignores caller-supplied tenant headers, and the tenant rechecks membership/role. Reconnect or restart the client to discover tool changes.

Unattended agents cannot complete interactive sign-in. Use a dedicated expiring, revocable, tenant-bound service token with only the `mcp` scope against the selected tenant's `/mcp`. Inject it through the client's secret/environment configuration; do not share a token between agents or users. Do not confuse the MCP-scoped token with the bootstrap REST token.

The local stdio bridge supports development and visible-browser authentication. Start the local server, then configure a client that accepts this MCP configuration shape (adapt its syntax when needed):

```json
{
  "mcpServers": {
    "bugspray": {
      "command": "pnpm",
      "args": ["--dir", "/absolute/path/to/bugspray", "run", "mcp"],
      "env": { "BUGSPRAY_URL": "http://127.0.0.1:3737" }
    }
  }
}
```

No token is needed for ordinary local loopback mode. To bridge to a credential-protected origin, provide `QA_SUITE_TOKEN` securely to the spawned process. This trusted bridge calls REST/artifact APIs directly and uses the deployment's bootstrap credential; administrator mutations still require a signed-in UI session. Remote bridge uploads stage artifacts with multipart R2 uploads. Normal interactive hosted clients should use OAuth instead.

The repository-local plugin is a pilot for the existing hosted Bugspray broker, not a local deployment mechanism. Its metadata references the hosted service; installing it does not grant workspace access. Review plugin endpoint metadata before distributing a customized export.

Common tools include `get_reporting_guide`, `search_findings`, `get_finding`, `wait_for_findings`, `assign_finding`, `get_ingestion_stats`, `list_auth_profiles`, `submit_feedback` and `submit_finding`, plus catalog tools. Discover the running deployment's complete tool list rather than hardcoding it. Resources include `bugspray://reporting-guide`, `bugspray://ingestion-schema` and the `report_verified_bug` prompt.

The MCP submit tool requires final-state verification, a duplicate-check attestation (`confirmed`, search queries and review result), inspected visual evidence (screenshots for static issues; reviewed video and observed sequence for temporal issues), a deterministic repro or a concrete omission reason, explicit authentication intent, analysis and analysis confidence. Protected findings must use a ready server-managed profile returned by `list_auth_profiles`; follow the live reporting guide for supported submission scope. These MCP requirements are stricter than an ordinary REST metadata-only submission.

Hosted Cloudflare MCP additionally supports authenticated discovery, `browser_*` tools and scoped workflow coverage tools. Sessions are profile/origin scoped, expire after 15 idle minutes or two hours total and do not return credentials/cookies. Hosted automatic reauthentication can use encrypted dedicated test-account credentials configured in Settings. Coverage records QA metadata; they do not prove an automated suite ran. `submit_feedback` is for consumer feedback; repository contributors should follow [CONTRIBUTING.md](../CONTRIBUTING.md).

## Submit through HTTP

Discover the current upload contract with `GET /api/findings/schema`. Save this synthetic example as `finding.json` in a disposable directory:

```json
{
  "title": "[Synthetic example] Save opens an empty modal",
  "description": "What happened:\nSave opened an empty modal.\n\nExpected behavior:\nThe modal describes the result.\n\nActual behavior:\nThe modal is blank.\n\nUser impact:\nThe save result is unclear.\n\nEvidence:\nSynthetic documentation example; no real application was tested.",
  "analysis": "Synthetic API example. No implementation or root cause was investigated.",
  "analysisConfidence": "low",
  "url": "https://app.example.com/settings",
  "severity": 4,
  "reproSteps": ["Open Settings", "Click Save", "Observe an empty modal"],
  "tags": ["synthetic-example"],
  "requiresAuth": false,
  "notifySlack": false
}
```

```sh
curl --fail-with-body http://127.0.0.1:3737/api/findings \
  --form 'metadata=<finding.json'
```

This creates a stored finding without executing code. Against a protected REST deployment, add `--header "Authorization: Bearer $QA_SUITE_TOKEN"` using its securely supplied credential and correct HTTPS origin. A browser mutation must originate from the configured same origin; do not disable Host/origin checks to submit.

Attach actual evidence using optional multipart fields, for example `--form 'video=@./artifacts/video.webm'`, `--form 'trace=@./artifacts/trace.zip'`, repeated `--form 'screenshot=@./artifacts/screenshot.png'`, `--form 'consoleLog=@./artifacts/console.json'`, `--form 'networkLog=@./artifacts/network.json'` or `--form 'reproScript=@./repros/example.spec.ts'`. Read the live schema for MIME/size limits; local upload counts allow one of each except up to 20 screenshots. For hosted large-file uploads, prefer MCP or the helper CLI, which implements staged upload rather than one large request.

## Metadata schema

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
  reproValidationRequired?: boolean; // internal validation path; ordinary API callers should omit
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

Ingestion records successes and schema, upload and server failures in SQLite locally or D1 when hosted. Requests rejected before ingestion, including Host/origin rejection, need not produce a finding-ingestion event. Review ingestion rates in Settings or through:

```http
GET /api/ingestion-stats
```

## Helper CLI

```bash
QA_SUITE_URL=http://127.0.0.1:3737/api/findings pnpm qa-submit \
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

`QA_SUITE_URL` is the full submission endpoint (default `http://localhost:3737/api/findings`); change it for another port or hosted origin. The helper reads `QA_SUITE_TOKEN` for protected REST calls. It stages remote files, then completes submission. Its current flags do not select an authentication profile; use the API/MCP contract for protected findings.

## Repro script contract

Repro execution is disabled by default. `BUGSPRAY_ENABLE_REPRO_EXECUTION=1` explicitly opts into trusted code execution. Ordinary API attachments are stored as canonical scripts; attaching a file alone does not run it. The MCP validated-submission path requests validation and needs an execution-enabled deployment; when execution is disabled it returns a conflict instead of silently claiming validation. Local runs use child processes; Cloudflare uses a disposable Container per Queue job. Read the [trust model](trust-model.md) first. Settings controls the timeout and default app base URL.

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

## Authentication profiles and preview origins

Create a profile in Settings with a login URL and protected verification URL. Local **Authenticate** opens a visible Playwright browser; complete sign-in, then close it. For hosted visible sign-in, use the trusted local stdio bridge's `authenticate_profile` so the browser opens on the workstation. The server validates saved state in a fresh context before using it. Use dedicated low-privilege test accounts; scripts contain product actions, not login steps or credentials. Treat profile storage and captured private pages as sensitive.

A discovery session normally explores only the origin of its profile's verification URL. To let one explore a per-pull-request preview host instead, set **Preview origins** on the profile in Settings, then pass `applicationUrl` to `start_authenticated_discovery`. The session opens on that origin, and it replaces the profile's origin for the whole session rather than adding to it.

Patterns are HTTPS origins with no port, path, or credentials, and they name per-pull-request preview builds only. The leading label must be `pr-` followed by digits, either literally (`https://pr-1234.preview.example.com`) or as the `pr-*` wildcard standing for those digits (`https://pr-*.preview.example.com`), over at least two further labels. The server validates the preview-host shape as well as matching the saved allowlist.

Only trust suffixes controlled by the intended preview operator. A `pr-<digits>` hostname does not attest the deployed revision or make its content safe. A wildcard covers pull-request numbers on the exact configured suffix, not arbitrary sibling hosts. Review who can publish those previews before sending an authenticated session there; broad public-suffix or `*.` patterns are rejected.

A profile with no patterns rejects every override, which is the default and leaves existing profiles and the scheduled sweep unchanged. Setting patterns is an administrator action; a service token cannot do it.

A profile still allows only one discovery session at a time, so concurrent pull-request sweeps need one preview-enabled profile each. `list_auth_profiles` reports `previewOriginPatterns` so a caller can find the profiles that cover a given preview host and take a free one.

## Catalog and suite inventory

Products, areas and workflows are shared through UI, HTTP and MCP. Workflows contain behavior and expected result, with optional prerequisites/steps. The catalog supports edits, immutable definitions/history, moves, archive/restore, search and reference videos. Read-only members browse; reviewer-or-higher members and authorized automation author records. Active names are unique within their parent after normalization.

Product endpoints include `GET/POST /api/products` and `GET/PATCH /api/products/:productId`; MCP includes `list_products`, `get_product`, `create_product` and `update_product`. Mutations use a client-generated `requestId`; edits also use the last-read `expectedVersion`. Reuse the same request ID/content after an ambiguous failure. Conflicts preserve drafts. Lists default to 20 records, allow up to 100 and return continuation cursors.

Workflow endpoints include `POST /api/product-areas/:areaId/workflows`, `GET /api/product-workflows` (product/area/limit/cursor filters), and `GET /api/product-workflows/:workflowId`. Share `/products/:productId/workflows/:workflowId`; stable workflow identity and immutable definition identity are distinct. See [catalog search](catalog-search.openapi.json), [video history](catalog-video-history.md) and [suite links](catalog-suite-links.md) for the extended contracts. Apply the full required migration sequence for the installed commit; an old catalog migration alone is not enough for current consumers.

[Suite registry](suite-registry.md) supports versioned repository manifests and candidate/digest-bound snapshots through `pnpm registry`, with SQLite and D1 adapters. Catalog links and suite presentation do not execute tests. Planning and bounded CI receipt/reporting contracts remain experimental and blocked for actual dispatch; see [CI handoff](suite-ci-handoff.md).

## Review, integrations and storage

The inbox supports search, sorting, status and include/exclude tag filters, collaboration, false-positive feedback, explicit repro actions and optional issue creation. Connect integrations in Settings, then choose the intended team/channel/repository; see [configuration](configuration.md) for optional credentials and permissions.

Linear uses workspace OAuth (`actor=app`), not a personal API key. Issue creation attributes the initiating user; finding assignments can synchronize by member email, including assignments made before issue creation. Existing installations may need reconnection for issue-write permissions. GitHub issues use short-lived installation tokens scoped to the selected repository; no personal access token is stored. Slack sends accepted-finding notifications to the selected channel unless `notifySlack` is false; delivery failures are logged without rejecting an ordinary stored finding. Validation-gated submissions complete their own acceptance workflow first.

Original uploaded videos are retained. Local ffmpeg can produce an MP4 alongside WebM; hosted ingestion serves the original R2 object without transcoding. Runner recordings retain their produced format. Local SQLite, artifacts and profiles live under `QA_SUITE_DATA_DIR`; Cloudflare records use D1 and private R2. Retention is deployment-specific; see [observability](observability.md), [upgrading](upgrading.md) and the operator's recovery/retention policy rather than assuming uploaded media will be kept indefinitely.

## Synthetic UI preview

In a disposable checkout with no existing user data, start `pnpm dev` once, stop it, install Chromium/ffmpeg and run `pnpm preview:seed`. The additive seed uses that checkout's own `data/` directory and refuses `QA_SUITE_DATA_DIR`; it creates synthetic findings, videos, screenshots and demo profiles without real login sessions. It is not a production fixture or provider-connection test.

Restart with `BUGSPRAY_UI_PREVIEW=1 BUGSPRAY_ENABLE_REPRO_EXECUTION=0 PORT=<free-port> pnpm dev`. Findings/comments stay editable; integration/settings/admin displays use read-only fixtures and provider/repro actions are blocked. The preview switch is rejected in production. Keep generated data/media untracked.
