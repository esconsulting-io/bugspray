# bugspray

QA inbox for agents to submit bug findings with browser videos, reproduction steps, logs, traces, and Playwright repro scripts.

bugspray provides both the self-describing MCP server and HTTP API documented below. Agents can connect through MCP without a separate bugspray skill file.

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

## MCP Server

bugspray includes a self-describing local MCP server with typed tools, reporting resources, and a guided prompt. It contains the complete submission and deterministic Playwright guidance, so MCP clients do not need a separate bugspray skill file.

Start bugspray with `pnpm dev`, then configure the client to spawn:

```json
{
  "mcpServers": {
    "bugspray": {
      "command": "pnpm",
      "args": ["--dir", "/absolute/path/to/qa-suite", "run", "mcp"],
      "env": {
        "BUGSPRAY_URL": "http://127.0.0.1:3737"
      }
    }
  }
}
```

If `QA_SUITE_TOKEN` protects ingestion, pass the same variable in the MCP server environment. For a skill-free evaluation, disable the `agent-qa-suite` skill in the test client and connect only this MCP server.

Available tools:

- `get_reporting_guide`
- `search_findings`
- `get_finding`
- `get_ingestion_stats`
- `list_auth_profiles`
- `submit_finding`

The submit tool requires final-state verification, at least one absolute screenshot path, and explicit authentication intent. Protected findings may select a ready server-managed profile returned by `list_auth_profiles` or declare that authentication is required but not yet assigned. The server also exposes `bugspray://reporting-guide`, `bugspray://ingestion-schema`, and the `report_verified_bug` prompt.

For browser-based repro scripts on a machine without Chrome/Chromium, run once:

```bash
pnpm exec playwright install chromium
```

## Review Findings

The findings inbox supports search, sorting, status filtering, and include/exclude tag filters. Findings can be triaged through their status, marked as false positives with required feedback, reproduced from an attached Playwright script, or opened as Linear and GitHub issues after those integrations are configured.

## Authenticated Repros

Create authentication profiles in **Settings** with a login URL and a protected verification URL. **Authenticate** opens a visible Chrome window through Playwright; complete the login, including Google OAuth if needed, then close the window. bugspray saves the session under `data/auth-profiles/`, validates it in a fresh context, and loads it before running findings assigned to that profile.

Authentication state is sensitive and is never returned by the API, exposed through MCP, or stored as a finding artifact. Use dedicated low-privilege test accounts. Login-page findings should remain explicitly logged out.

## Submit a Finding

```bash
curl -X POST http://localhost:3737/api/findings \
  -F 'metadata={
    "title":"[Settings] Save button opens blank modal",
    "description":"What happened:\nClicking Save opens a blank confirmation modal.\n\nExpected behavior:\nThe modal explains the save result and offers actions.\n\nActual behavior:\nThe modal body is empty.\n\nUser impact:\nUsers cannot tell whether their profile was saved.\n\nEvidence:\nSee the attached video and console log.",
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

Uploaded WebM videos remain the browser playback source. When `ffmpeg` is available, bugspray also creates an H.264 MP4 for the download action; if conversion is unavailable, the original WebM is downloaded instead. Uploaded MP4 videos are used directly.

## Linear

Enter a Linear personal API key and team ID on the bugspray **Settings** page to enable **Create issue** on finding detail pages. The saved key is never returned by the settings API.

Optional, used for links back from Linear to bugspray:

```bash
QA_SUITE_PUBLIC_URL=http://localhost:3737
```

## GitHub

Enter a fine-grained personal access token and repository in `owner/repository` format on the bugspray **Settings** page to enable **Create issue** on finding detail pages. The token needs repository access with **Issues: write**, is stored by bugspray, and is never returned by the settings API.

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
  url: string;             // required, absolute http(s) URL where the bug occurred
  severity: number;        // required, 1.0 through 10.0
  reproSteps: string[];    // required, at least one non-empty step
  tags?: string[];         // optional, up to 10 unique non-empty tags, 32 characters each
  agentName?: string | null;
  sourceRunId?: string | null;
  appBaseUrl?: string | null;
  requiresAuth?: boolean;  // true for protected findings
  authProfileId?: string | null; // configured profile; requires requiresAuth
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

Every `POST /api/findings` attempt is logged to SQLite as an ingestion event. Successes, schema errors, upload errors, and server errors are included so success/error-first rates can be reviewed in Settings or through:

```http
GET /api/ingestion-stats
```

## Helper CLI

```bash
pnpm qa-submit \
  --title "[Settings] Save button opens blank modal" \
  --description ./finding.md \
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

`steps.json` and `--tags` values must be JSON string arrays. Either value can also point to a JSON file.

## Repro Script Contract

Repro scripts execute on the bugspray server only while **Trusted repro execution** is enabled in Settings. Treat uploaded scripts as trusted code. Settings also controls the run timeout and the default app base URL used when a finding does not provide one.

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

SQLite lives at:

```txt
data/qa.sqlite
```

Uploaded finding artifacts live under:

```txt
data/artifacts/findings/:findingId/
```

Repro run artifacts live under:

```txt
data/artifacts/runs/:reproRunId/
```
