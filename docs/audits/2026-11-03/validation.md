# Validation record

Audit date: November 3, 2026. Source baseline: `337bb9931f3639be407341cc1e008d2e4da71892`. All application code remained unchanged. The audit task worktree was `bugspray-production-audit`; the original `bugspray` checkout and other task worktrees were preserved.

## Executed checks

| Check | Result | Interpretation |
| --- | --- | --- |
| `pnpm install --frozen-lockfile` | Pass, pnpm 11.1.2 | Fresh worktree, lockfile unchanged; installed 507 packages from available cache |
| `pnpm build`, host Node 26.0.0 | Pass | Application and imported Worker TypeScript plus Vite production assets; large-chunk warning |
| `pnpm test`, host Node 26.0.0 | Pass, exit 0 | Full root command including catalog/browser, actual local D1, API/access/MCP and operational self-checks |
| `pnpm build`, Node 22.19.0 | Pass | Explicit supported Node runtime selected through PATH; same large-chunk warning |
| `pnpm test`, Node 22.19.0 | Pass, exit 0 | Full root command on the supported runtime; expected SQLite experimental warnings |
| `pnpm --filter jscpd-scoped-i3 test` | Pass | 12 tests, 0 failures/skips |
| Additional strict operational-script type check | Fail, exit 2 | Two errors outside the normal build's explicit include set; below |
| `pnpm audit --json` | Advisory findings, exit 1 | 95 entries, 2 critical / 36 high / 46 moderate / 11 low |
| `pnpm audit --prod --json` | Advisory findings, exit 1 | 69 entries, 2 critical / 26 high / 33 moderate / 8 low |
| GitHub push-time default-branch vulnerability summary | 114 alerts reported | 2 critical / 46 high / 53 moderate / 13 low; separate inventory, not reconciled to pnpm or inspected for reachability |
| `pnpm exec wrangler deploy --dry-run` | Blocked by environment | Worker bundled; configured image build requires Docker, which is unavailable |
| `pnpm exec wrangler deploy --dry-run --containers-rollout=none` | Pass | Worker-only bundle validation, **not** a container build/rollout test; no deployment made |
| Main Docker dependency-input reproduction | Fail, exit 254 | Exact files copied before its install do not include required vendor archives |
| Runner Docker dependency-input reproduction | Pass | Manifest/lock/workspace plus vendor files allow `--prod` install; not a Linux/image execution test |
| Gitleaks 8.30.1 `git --log-opts='--all' --redact` | 4 matches, classified | 879 commits scanned, approximately 7.20 MB of diff data; all four are resource/audience identifiers |
| Foreign-origin HTTP multipart submission | Accepted `201` | Unwanted write with harmless script attachment, no credentials, execution disabled |
| Foreign-origin actual Chromium form submission | Accepted `201` | Same boundary confirmed through browser form navigation; saved synthetic result linked below |
| Unknown Host + foreign Origin request for local settings | Accepted `200` | Missing local API Host rejection; not a demonstrated complete DNS-rebinding exploit |
| Unauthenticated isolated local health/settings/findings | All `200` | Expected credential-free local mode; establishes probe setup |
| Chromium route smoke and mobile inbox layout | Pass within limited scope | No uncaught page errors; 390 px inbox has no horizontal document overflow |
| GitHub repository/settings reads | Completed | Private, no detected project license, main unprotected, rulesets empty, no releases |
| Cloudflare declared-account Worker settings read | Inaccessible, HTTP 403 | Connected account differs from the account in repo manifests; deployed bindings/policies remain unverified |
| `git check-ignore --no-index` environment-file probe | Prevention gap confirmed | `.dev.vars`/`.wrangler` ignored; `.env`, `.env.local`, `.env.production` not ignored |

The supported-runtime build's gzip sizes differ slightly from the host build: approximately 424.35 kB vs 423.18 kB for the same reported 1,433.89 kB JS asset. The report quotes the host build. Neither value is a network/latency benchmark.

The full suites intentionally inject provider, cleanup, schema and other failures. Their logs contain synthetic errors/HTTP failures; both command exit statuses were 0 and the final API, access and MCP self-checks passed. No full-suite failure was hidden or relabeled as a pass. The first supplementary script check omitted strict mode and also produced a configuration-dependent inference error; it was superseded by the strict check below. The initial `/opt/homebrew/opt/node@22` path resolved to Node 26, so it was not counted as Node 22 evidence. The actual supported-runtime runs used the installed Node 22.19.0 binary.

## Additional script type check

Command, run after dependency installation:

```sh
pnpm exec tsc --noEmit --strict --target ES2022 --module ESNext \
  --moduleResolution Bundler --esModuleInterop --skipLibCheck scripts/*.ts
```

Output:

```text
scripts/import-surface-coverage.ts(13,44): error TS7006: Parameter 'database' implicitly has an 'any' type.
scripts/tenant-onboard.ts(541,82): error TS2304: Cannot find name 'AccessResources'.
```

This supplementary command is not a replacement for checked-in type-check projects covering every executable entrypoint.

## Docker reproduction

An empty temporary directory was populated with exactly the main Dockerfile's files present before installation:

```text
package.json
pnpm-lock.yaml
pnpm-workspace.yaml
```

Running `pnpm install --offline --frozen-lockfile` there failed with:

```text
[ENOENT] ENOENT: no such file or directory, open '.../vendor/useagentflow-sdk-2.2.11.tgz'
```

An analogous empty-directory runner check included `vendor/` and ran `pnpm install --offline --frozen-lockfile --prod`; it passed. Offline mode used the existing package cache and isolates the missing local input from registry availability. Both checks ran on macOS, not inside the Docker base image; the main image failure is an input-order defect, while full image builds and Linux/browser/recording health remain required.

## Safe cross-origin reproduction

The local runtime used a unique temporary data directory with:

```sh
BUGSPRAY_ENABLE_REPRO_EXECUTION=0 \
QA_SUITE_DATA_DIR=<isolated-audit-directory> PORT=<free-port> pnpm dev
```

There was no admin password/API token/provider configuration. Metadata identified synthetic audit records, disabled notifications, and set `reproValidationRequired: false`. A harmless attachment contained only a comment. No submitted code was executed.

The browser probe served a synthetic form at `http://audit.invalid`, using Playwright's route fulfillment. The form posted `multipart/form-data` to the isolated server's `/api/findings` endpoint with `metadata` and `reproScript` fields. Chromium sent `Origin: http://audit.invalid`; the API created the finding and attachment with HTTP `201`. See [the synthetic response](cross-origin-browser.json).

The separate HTTP probe also sent a foreign origin and cross-site Fetch Metadata. An unknown Host and foreign Origin on `/api/settings` returned `200`. These are distinct checks: the actual browser form proves the cross-origin write; the Host-header probe establishes server behavior without claiming a complete browser DNS-rebinding exploit.

## Browser scope

The smoke opened `/`, `/settings`, `/products`, `/suite-inventory` and `/admin` in local Chromium, collected uncaught page errors, and captured inbox screenshots at desktop and 390×844 mobile sizes. [Structured results](browser-smoke.json) show the navigation/status and heading observations. All navigations returned the SPA successfully, and there were no uncaught page errors. `/admin` on this local adapter returned no observed headings; this is not proof that the hosted admin dashboard rendered or that hosted permissions were tested. No screenshot is presented as a production tenant view.

The full existing browser suites additionally exercised catalog authoring/history/lifecycle/search/paging/reload and narrow layout, video transfers/history, and suite catalog/discovery presentation with their own isolated fixtures. The audit did not perform a comprehensive manual screen-reader, contrast, Firefox/WebKit, mobile-device or full existing-finding workflow review.

## Git history scanner classification

Gitleaks release: `v8.30.1`, Darwin arm64 binary. SHA-256 matched the release's published checksum list. Command:

```sh
gitleaks git --log-opts='--all' --redact --no-banner \
  --report-format json --report-path <private-temporary-report>
```

| File at historical commit | Matched field | Classification |
| --- | --- | --- |
| `tenants/match.json:33`, `3ae1e6d70d9dec60df184f054039656bc7d49a10` | `serviceTokenId` | Cloudflare resource identifier; not the client secret |
| `scripts/tenant-self-check.ts:51`, `8664ab311b5a9755bbebcc181dee3a801097f0f5` | `BUGSPRAY_ACCESS_AUD` | Access audience identifier; not a bearer credential |
| `broker/manifest.json:8`, `39206e098a007e1957e5d05933e8fddd620d3ab9` | `accessServiceTokenId` | Cloudflare resource identifier; not the client secret |
| `tenants/datarobot.json:33`, same historical commit | `serviceTokenId` | Cloudflare resource identifier; not the client secret |

Values and raw scanner output are intentionally omitted. No live credential use/validation was attempted. A scan with classified false positives is not proof that no credential ever existed in any associated system, binary, deleted ref or external artifact. Customer/resource identifiers still deserve publication review independently of credential validity.

## Repository and cloud settings

Read-only GitHub API queries via the authenticated CLI established:

```text
visibility: private
license: null
default branch: main
main protected: false
repository rulesets: 0
published/draft releases returned: 0
checked-in workflow: Duplicate code
additional dynamic workflow: Dependabot Updates
```

The branch-protection endpoint returned 404; its result alone was not treated as sufficient evidence of absent protection. The protection flag and empty rulesets support the reported state. No repository settings were changed.

The connected Cloudflare API refused `GET /accounts/<declared-account>/workers/scripts/bugspray/settings` with 403 because that account is outside the connection's authorized accounts. No request was redirected to an unrelated account, no provider data was queried, and no production secret values or deployed bindings were fetched. Actual tenant Access policies, R2 privacy/backup configuration, deployed auth/compatibility settings, container rollout, alerts and secret rotation remain operator acceptance work.

## Evidence retention and remaining work

The checked-in evidence is the assessment, this validation record, the dependency advisory inventory and synthetic browser JSON. Raw build/test/scanner logs, temporary databases, downloaded audit tooling/types and browser images were kept under `/tmp/bugspray-audit-20261103` during execution; they are local scratch evidence and may expire. They are not a durable production release attestation. No customer database or artifact directory was copied or modified.

Before sign-off, re-run the checks on the remediated candidate and fill the [production acceptance matrix](README.md#required-production-acceptance-matrix). Docker/container execution, live two-tenant identity isolation, provider OAuth/webhooks, D1+R2+key/broker restoration, rollout/rollback, monitoring delivery, sustained load, complete accessibility and publication-rights approval are not established by this audit.
