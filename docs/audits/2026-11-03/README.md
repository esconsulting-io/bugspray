# Bugspray production and open-source readiness audit

Date: November 3, 2026. Baseline: `337bb9931f3639be407341cc1e008d2e4da71892` on `origin/main`. This is an assessment and remediation plan, not a production deployment or security certification.

## Decision

**Do not publish the current repository as an open-source release or declare the full product generally production-ready yet.** The application has substantial working functionality and unusually broad self-check coverage, but publication rights, dependency security, default local access, reproducible packaging, merge controls, and operational acceptance still need work.

Treat these as three separate milestones:

| Milestone | Current assessment | Required outcome |
| --- | --- | --- |
| Public open-source repository | Blocked | An approved project license; redistributable dependencies; publication scrub; a safe, working clean-clone installation; security reporting and contribution instructions |
| Supported production beta for trusted teams | Conditional, not signed off | Security and packaging fixes; mandatory CI; hardened deployment defaults; verified isolated canary; complete restore and rollback drills; monitoring and incident ownership |
| Broad production launch, including automated suite selection/execution | Blocked | All beta gates plus capacity and reliability evidence, explicit runner trust boundaries, and completed suite-planning/CI/pilot integration if advertised |

Existing deployments were not changed. This assessment does not imply that an existing customer deployment is publicly exposed or compromised. Checked-in configuration, executable local behavior, and externally verified repository settings are distinguished below from unverified deployed state.

## Scope and method

The baseline contains 443 tracked files and 327 files under `apps`, `scripts`, and `cloudflare`. The audit examined the architecture and high-risk boundaries across React/Vite, Express/SQLite, Worker HTTP and MCP transports, D1/R2 persistence, Queues/Containers, hosted identity and roles, integrations, catalog/video transfer, suite registry/planning/delivery, provisioning, release, recovery, and repository publication.

Work included:

- A fresh task worktree and frozen-lockfile dependency installation, rather than auditing the stale primary checkout.
- Production build/type checks, the full repository test command, additional operational-script type checks, duplicate-detector tests, and Worker bundle dry runs. Final results and environment details are in [validation](validation.md).
- Dependency advisory scans for the complete and production dependency graphs. [The advisory inventory](dependencies.json) preserves packages, installed versions, dependency paths, and advisory links.
- Gitleaks 8.30.1 against all locally available Git refs, with redacted output and manual classification of its four matches. The downloaded executable's checksum was checked against its release checksum list.
- Harmless HTTP and actual Chromium cross-origin form probes against an isolated local server. Repro execution and notifications were disabled; all records were synthetic.
- A browser smoke of the inbox, Settings, Products, suite inventory, and `/admin` navigation; desktop/mobile inbox screenshots; review of existing browser and real local D1 checks.
- Authenticated, read-only GitHub CLI inspection of repository visibility, workflows, branch protection indicators, rulesets, and releases. The connected GitHub plugin could not access this repository, so the existing CLI connection was used.
- Current Cloudflare Worker guidance, limits, and published Workers types, plus primary advisory and licensing references.
- A read-only attempt to inspect the declared Cloudflare account's Worker settings. The connection returned 403 because it is authorized for a different account; no alternate account was inspected and no deployed configuration was verified.

This was a risk-led source and executable audit, not a line-by-line proof of every statement. No production login, customer-data access, provider installation, production secret inventory, infrastructure mutation, destructive recovery exercise, sustained load test, independent penetration test, full screen-reader audit, or live external-tenant isolation exercise was performed. Those are explicit release gates, not assumed passes. History scanning covers refs present locally after fetching `origin`; it does not cover deleted remote-only refs, GitHub attachments, issues, external packages' full source histories, or unrelated systems.

## What is already strong

- Hosted data-plane isolation is based on dedicated tenant Workers, databases, buckets, queues, and container namespaces. This is a useful boundary to preserve.
- Access JWT verification checks signature, issuer, audience, and identity. Hosted identity resolution checks current membership; request authorization has a role matrix. Service tokens are hashed, scoped, revocable, and expiry-aware.
- OAuth uses PKCE and bounded, expiring grants; the universal MCP path binds routing to the granted tenant. Registration and pending authorization requests already have limits.
- Hosted authentication state and provider tokens use encryption. Runner job bundles avoid forwarding application, provider, and control-plane secrets to uploaded scripts. The runner has execution/output limits and runs submitted code as an unprivileged user in the hosted image.
- Catalog mutations have explicit versions, idempotency receipts, immutable definitions/history, conflict handling, and SQLite/local-D1 parity tests. Video transfer includes ownership, resume/replay, expiry, and cleanup race checks.
- Runner leases, capacity admission, retry handling, recovery, and expiration have explicit implementations and checks. Health/operational-health endpoints, sanitized route telemetry, and a written observability runbook already exist.
- Builds pass and the repository has substantial API, browser, persistence, authorization, integration, and protocol checks. The problem is enforcing and extending that evidence, not starting from zero.

These observations are source/test evidence, not proof that every production tenant has the intended configuration.

## Prioritized findings

Priorities are release urgency, not CVSS. **P0** blocks open-source publication; **P1** blocks the affected supported release path; **P2** should be resolved or explicitly accepted before general availability; **P3** is follow-up hardening. Effort estimates are rough engineering days, exclude external approvals, and must be refined during implementation. Owners below are suggested roles, not assigned people.

| ID | Priority | Finding | Evidence status | Suggested owner | Rough effort |
| --- | --- | --- | --- | --- | --- |
| A01 | P0 | No project open-source license | Confirmed | Project owner | Decision + 0.5–1 day |
| A02 | P0 | Both vendored AgentFlow packages declare proprietary licenses | Confirmed metadata; rights unresolved | Project/dependency owners | Decision-dependent |
| A03 | P1 | Dependency graph has unresolved advisories | Scanner-confirmed; exploitability needs triage | Security/backend/frontend | 2–5 days initially |
| A04 | P1 | Main is unprotected; build/tests/security scans are not mandatory CI | Confirmed repository state | Maintainer/platform | 1–3 days |
| A05 | P1 | Default local server accepts foreign-origin writes and unexpected Host | Reproduced with HTTP and Chromium | Backend/security | 1–2 days |
| A06 | P1 | Main Docker dependency layer omits required vendored archives | Reproduced install failure | Platform | 0.5–2 days |
| A07 | P1 | Operational scripts are outside the build's type-check scope and have errors | Confirmed by additional type check | Platform/backend | 0.5–1 day |
| A08 | P1 | Root deploy config is customer-specific and diverges from tenant manifests | Confirmed source/configuration | Platform | 1–2 days |
| A09 | P1 | Password/legacy-runner exceptions remain in production manifests | Confirmed declared state; deployment unverified | Platform/security | 1–3 days plus verification |
| A10 | P1 | Complete backup/restore and incident recovery lack audit evidence | Operational gate; tooling is partial | Platform/operator | 2–5 days plus drill |
| A11 | P1 | Release promotion checks health but does not establish functional/container readiness | Confirmed release path; live outcome untested | Platform/QA | 2–4 days |
| A12 | P1 | Buffered hosted uploads lack a safe aggregate memory budget | Confirmed design risk; exhaustion not induced | Backend/platform | 2–4 days |
| A13 | P1 for hostile-code use | Runner permits trusted code and unrestricted egress | Intentional documented limitation | Security/platform/product | Scope-dependent |
| A14 | P2 | Retention, erasure, and artifact privacy need a complete policy and implementation | Source/runbook gap; live policies unverified | Backend/operator/product | 2–5 days |
| A15 | P2 | Public onboarding and repository governance are incomplete | Confirmed | Maintainer/docs | 1–3 days |
| A16 | P2 | Large duplicated runtime adapters increase drift and review risk | Confirmed maintainability risk | Backend/frontend | Incremental |
| A17 | P2 | Frontend ships a large initial bundle without measured performance budgets | Build-confirmed; field performance unmeasured | Frontend | 1–3 days initially |
| A18 | P2 | Validation needs a repeatable runtime/deployment matrix and release artifacts | Confirmed coverage gaps | QA/platform | 2–4 days |
| A19 | P1 if advertised | Suite-selection/CI execution remains observation-only or incomplete | Explicit implementation/docs boundary | Product/backend/QA | Separate feature work |
| A20 | P2 | Structured exception logging is not centrally redacted | Confirmed design gap; no credential leak demonstrated | Backend/security | 1–2 days |
| A21 | P1 | Git does not ignore ordinary `.env` credential files | Confirmed ignore-rule probe | Maintainer/security | 0.5 day |

### A01 — Choose and apply a project license before publication

There is no root project `LICENSE` or project license declaration in `package.json`; GitHub reports `license: null` and the repository is private. The font license is not a project license. `private: true` prevents accidental package publishing; it is not an open-source license and is not itself a defect.

**Recommendation:** the owner must choose the intended license after confirming ownership and third-party compatibility. Add the full license text, appropriate copyright/attribution, README license section, and package metadata. Decide explicitly how external contributions are accepted. Do not infer permission from the intention to open source.

**Acceptance:** an unfamiliar contributor can identify the license and permitted distribution model, and the dependency inventory is compatible with the chosen release. GitHub's [licensing guidance](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/licensing-a-repository) explains why making a repository public alone does not grant an open-source license.

### A02 — Resolve proprietary packages and reproducibility

`package.json:83–84` points at `vendor/useagentflow-ui-1.4.10-host-controls-scroll-position.tgz` and `vendor/useagentflow-sdk-2.2.11.tgz`. Both archives' embedded `package.json` declare `LicenseRef-Proprietary`, reference separate AgentFlow repositories, and declare Node `>=20 <25`. Neither archive contains a license/notice file. This proves the metadata boundary; it does not establish who owns the packages or whether the owners will authorize redistribution.

`vendor/README.md` describes private package-access problems and documents a differently named UI archive (`visible-scrollbars`, rather than the current `scroll-position` archive). The exact current artifact's provenance is therefore not fully documented there.

**Recommendation:** obtain explicit compatible distribution terms and publish reproducible source/build provenance, or replace these dependencies with redistributable equivalents. If the packages become open source, release source, license, exact commit, patch set, build instructions, checksums, and notices together. Removing the tarballs while leaving inaccessible private dependencies is not a usable community release. Review all transitive licenses and bundled fonts/assets as well.

**Acceptance:** a clean external clone installs and builds without organization credentials; the exact distributed packages have clear compatible terms and a reproducible source mapping. Correct `vendor/README.md` or retire it with the archives.

### A03 — Patch and triage the dependency graph

The complete scan returned **95 advisory entries: 2 critical, 36 high, 46 moderate, 11 low, across 22 package names**. The production-only scan returned **69 entries: 2 critical, 26 high, 33 moderate, 8 low**. These are scanner advisory counts, not 95 independently exploitable application vulnerabilities. Build tools are currently in `dependencies`, so `--prod` is not equivalent to the hosted Worker attack surface.

GitHub separately reported 114 default-branch vulnerability alerts during the audit branch push (2 critical, 46 high, 53 moderate, 13 low). Its underlying alert inventory was not fetched, so the difference from pnpm's 95 entries is not reconciled here. Use both inventories during remediation; do not add the counts or treat them as confirmed exploitable defects.

Relevant examples:

| Installed component | Reported concern | Required action |
| --- | --- | --- |
| MCP SDK 1.29.0 | HTTP transport/body/batch and validation memory exhaustion advisories | Move to an advisory-free compatible SDK; the scanned memory-validation advisory identifies 1.32.0 as patched. Recheck protocol/OAuth/client behavior. |
| Multer 2.2.0 | Crafted multipart fields, aborted uploads, and pending file-filter denial of service | Upgrade to a version covering every current advisory; the scan includes fixes through 2.5.0. Exercise malformed and aborted requests. |
| Zod 4.4.3 | Oversized constrained collections can exhaust memory | Upgrade beyond the affected range; scan lists 4.6.6 as patched. Preserve semantic validation tests and body limits. |
| `proxy-addr` 2.0.7 | Critical IP trust/subnet spoofing advisory | Review exact `trust proxy` use. The app uses hop count `1`, so do not label this a demonstrated auth bypass without matching prerequisites. Patch the graph. |
| DOMPurify 3.4.15 via the UI archive | Critical template/shadow-root mode advisory and other sanitizer advisories | Update the shared package/graph and determine whether the affected sanitizer modes are used by rendered surfaces. Do not assume every DOMPurify advisory is reachable. |
| React Router, Vite/PostCSS and Wrangler/Miniflare dependencies | Mode/platform-specific runtime, dev-server and tooling advisories | Separate shipped runtime, local development, build and optional feature exposure; patch or record a reasoned exception per advisory. |

**Recommendation:** update direct pins and lockfile deliberately; rebuild the shared packages where necessary; audit again; run full local/Worker/protocol regressions. Produce a short reachability/mitigation register for any remaining advisory with owner and expiry. Keep build/dev-only dependencies out of production images when they are not required by runtime startup.

**Acceptance:** no unresolved reachable high/critical advisory in supported release paths; any scanner-only exception has documented prerequisites and an expiry. Preserve a dependency/SBOM artifact for each release. See the primary [MCP memory advisory](https://github.com/advisories/GHSA-46jr-4wx8-v453) and [Multer multipart advisory](https://github.com/advisories/GHSA-wc9g-mqfw-jrwm), plus the complete linked inventory.

### A04 — Make correctness and security required merge gates

The only checked-in Actions workflow is `.github/workflows/duplicate-code.yml`. It installs dependencies and runs the duplicate detector, with detector self-tests only for detector/dependency changes. It does not run `pnpm build`, `pnpm test`, image builds, secret scans, or advisory triage. GitHub reports `main.protected: false`; the ruleset list is empty. The branch-protection endpoint also returned 404. The former two facts support the finding; the 404 alone would not distinguish absent protection from permission restrictions. A dynamic Dependabot Updates workflow exists, but no checked-in Dependabot policy was found.

**Recommendation:** require PR review and successful build, test, security, and packaging checks through an enforced ruleset. Include all supported application paths and operational scripts. Use read-only tokens for untrusted PR jobs; keep deploy credentials and production environments separate. Pin third-party Actions to reviewed commit SHAs with an update process. Configure dependency update ownership and private security reporting; verify push protection and secret scanning rather than assuming availability.

**Acceptance:** an intentionally failing build/test and a synthetic secret fixture cannot merge through the normal contributor workflow; untrusted fork PRs never receive release secrets. Docs-only checks may be lighter, but dependency/source/config changes must exercise their affected gates.

### A05 — Harden the default local server boundary

`apps/server/src/index.ts:167–176` enables access control only in production or when an admin password is provided, while repro execution defaults on outside production. `createAccessControl` immediately allows API access when disabled (`access.ts:138` vicinity); origin checks occur inside the enabled human-auth path. `requireIngestionToken` also permits requests when no token is configured. The API does not reject unexpected hosts before routing.

Against an isolated default local server with execution explicitly disabled:

- A foreign-origin unauthenticated multipart upload containing valid metadata and a harmless `.ts` attachment returned `201`.
- An actual Chromium form hosted at `http://audit.invalid` submitted that upload to localhost and received `201`.
- `/api/settings` returned `200` with a foreign `Origin` and unexpected `Host` header.

This is a demonstrated unwanted cross-origin write and missing host validation. It is **not** a demonstrated end-to-end arbitrary-code exploit: execution was disabled, no harmful script was submitted, and no sandbox escape was attempted. Because the normal local runtime can execute trusted uploaded scripts as the workstation user, the combination deserves release-blocking attention. CORS response restrictions are not sufficient protection against form submissions; browser/private-network behavior can vary.

**Recommendation:** validate allowed hosts before every API and MCP route; enforce same-origin/Fetch Metadata protections for browser mutations even without password mode; keep explicit CLI/service-token paths working; default execution to off with deliberate trusted-code opt-in. Require authentication for remote binds and document the local trust model. Do not rely on Vite's static middleware to protect earlier API handlers.

**Acceptance:** real cross-origin forms and unexpected-host requests fail without creating records or queuing work; normal same-origin local UI and explicitly authenticated agent requests succeed. Cover both development and production modes, with/without public URL and reverse proxy configuration.

### A06 — Repair and test clean Docker builds

The main `Dockerfile` copies only `package.json`, `pnpm-lock.yaml`, and `pnpm-workspace.yaml` before `RUN pnpm install --frozen-lockfile`; required `file:vendor/...` archives are copied only later by `COPY . .`.

Reproducing that dependency layer's inputs in an empty directory produced exit `254` with `ENOENT` for `vendor/useagentflow-sdk-2.2.11.tgz`. This is independent of the lack of Docker on the audit host. `Dockerfile.repro` already copies `vendor` before its production install; its analogous dependency-input check is recorded separately in validation.

**Recommendation:** copy all required archives/workspace manifests before installation; use a clean multi-stage build; retain only required runtime files/dependencies; build and smoke both images in CI. Review image/base OS vulnerabilities and use controlled image digests/update automation. Keep uploaded-script execution isolated from a server image containing writable application data.

**Acceptance:** `docker build` for both Dockerfiles succeeds from a clean clone with an empty cache, the server image runs as intended with a fresh volume, existing-volume upgrade works, the health check passes, and the runner's recording/route-analysis checks pass inside the built image. An install-input reproduction does not substitute for these image tests.

### A07 — Include production tooling in TypeScript validation

`tsconfig.json` includes application files, Vite, and Playwright config, but excludes `scripts/**`. `cloudflare/tsconfig.json` starts with `worker.ts`; it does not independently establish coverage of broker-only entrypoints or all operational scripts.

An additional strict script check found:

```text
scripts/import-surface-coverage.ts(13,44): TS7006: Parameter 'database' implicitly has an 'any' type.
scripts/tenant-onboard.ts(541,82): TS2304: Cannot find name 'AccessResources'.
```

The onboarding file imports `TenantAccessResources`, but `saveAccess` references the missing `AccessResources` name. `tsx` can execute code without these static checks, so a passing runtime self-check does not close the gap. This is a tooling correctness finding, not proof that the missing type causes a runtime crash.

**Recommendation:** introduce explicit application, tools/scripts, and all Worker entrypoint type-check projects; fix the errors; make all projects required CI.

**Acceptance:** every production executable entrypoint and deploy/provision/recovery script is type-checked under the intended strict configuration. A deliberate type error in an otherwise unimported operational script fails CI.

### A08 — Remove customer infrastructure from public defaults

Root `wrangler.jsonc` targets the Syncly account, database, bucket, queue and hostname and declares password human auth with legacy callbacks enabled. `tenants/syncly.json` instead declares Cloudflare Access and broker mode. Root package scripts still expose direct `cloudflare:deploy` and `cloudflare:migrate` paths using root defaults. The example environment and Compose public URL also default to Syncly's hosted URL.

The dry run explicitly printed root password mode, confirming which config that path bundles. No remote deployment was made. Account/database IDs and public JWKs are not equivalent to secret credentials, but customer-specific defaults are unsuitable for a community release and create operational targeting risk for authorized operators.

**Recommendation:** make public defaults generic and require explicit deployment selection. Move actual tenant/broker resource manifests to a private operations repository or generated private configuration. Ensure all supported production deploy/migration paths route through reviewed target selection, backup, canary and verification controls. Make local examples self-contained and clearly separate direct provider registrations from the shared broker service.

**Acceptance:** a new user's documented commands cannot accidentally select Syncly infrastructure; rendering an explicit tenant uses its intended identity/auth/broker configuration; direct shortcut commands cannot silently bypass release prerequisites.

### A09 — Close or isolate migration exceptions

`tenants/datarobot.json` declares production tier with `passwordAuth: true` and `humanAccess.mode: password`. `tenants/syncly.json` still enables `acceptLegacyRunnerCallbacks`; the root config also enables this compatibility flag. The deployment guide says the legacy runner window should be removed after old jobs drain and describes shared passwords as a migration exception.

**Recommendation:** check actual deployed state and job inventory, migrate supported external production tenants to per-person identity, disable expired callback compatibility, and rotate bootstrap credentials after rollout. If an intentionally unpublished or migration-only tenant remains, mark and exclude it from launch scope instead of silently treating the manifest as production accepted. Update stale migration prose to match current declared state.

**Acceptance:** supported production manifests and deployed bindings have no unexplained shared-password or legacy-callback exceptions; role/revocation tests pass on actual disposable infrastructure; every temporary exception has owner, reason and expiry.

### A10 — Prove complete recovery, not only encrypted database export

`scripts/tenant.ts:377` implements encrypted D1 export and backup metadata, with safeguards against repository-local backup destinations and removal of the plaintext export. The metadata explicitly warns that R2 backup and preservation of the tenant data key are separate requirements. `docs/deployment.md` documents isolated restoration but does not supply evidence from a completed drill. The integration broker is also part of recovery: its registry, OAuth grants, provider credentials, signing identity and routing affect tenant availability.

**Recommendation:** define recovery point/time targets and implement scheduled D1 plus R2 backup with monitored freshness, retention and independent access controls. Preserve data, backup, broker and provider recovery material appropriately. Record consistent object/database inventories or a reconciliation strategy. Rehearse restore into a new isolated account/resource set or restricted non-production tenant; verify media, encrypted auth state, integrations and schema compatibility. Establish key rotation/migration and emergency revocation procedures.

**Acceptance:** an operator other than the author restores a complete tenant and broker-dependent access within the agreed targets, with integrity checks and no production writes. Losing the primary operator's workstation must not make restoration impossible. Keep signed-off drill evidence and backup alerts outside ignored local `.wrangler` directories.

### A11 — Promote only a functionally verified build and runner image

`scripts/release.ts` has useful clean-main, backup, migration, canary and batch-stop safeguards. However, it runs build and Wrangler dry-run, then direct `wrangler deploy`; it does not require `pnpm test` or a durable CI attestation. `verifyTenant` checks `/api/health`, tenant identity/header and release SHA. That does not prove R2 read/write, auth, ingestion, MCP, queue consumption, browser recording, or integration delivery. The separate `scripts/cloudflare-deploy.ts` waits for container rollout, but the tenant release path invokes Wrangler directly.

The canary argument proves an already deployed exact SHA answers health; the fact that it was observed through a meaningful soak is an operator assertion rather than persisted, enforced evidence.

**Recommendation:** bind promotion to successful CI evidence and immutable Worker/asset/container artifacts; verify runner image identity and rollout completion; require a small functional canary including submission, artifact delivery, authenticated discovery/repro, cancellation and operational health. Persist release evidence centrally. Design forward-compatible migrations and rehearse code rollback against the advanced schema. Preserve the existing bounded-batch stop behavior.

**Acceptance:** a healthy Worker with a broken/stale container image, failing artifact store, or missing required migration cannot be promoted. Interrupted releases resume safely, failed batches stop, and rollback preserves existing findings/history/media.

### A12 — Budget upload memory, storage, and request admission

Hosted `worker-app.ts:744–746` uses Multer memory storage with a **95 MiB per-file** limit and up to 30 files. File counts do not provide an aggregate request-memory bound. The general JSON parser permits 42 MiB; base64 decoding, raw buffers and concurrent requests add more allocations. The root Worker may share its memory budget across concurrent requests. Cloudflare documents a [128 MB Worker memory limit and the need to avoid buffering large bodies](https://developers.cloudflare.com/workers/platform/limits/).

Staged 20 MiB multipart paths already exist and should become the default for large artifacts. This finding is based on buffering/limits and platform documentation; memory exhaustion was not deliberately induced. Per-operation validation and session capacity limits exist, but a general tenant/token ingestion/storage/queue budget was not established in the inspected code.

**Recommendation:** set a conservative aggregate direct-body cap, reject size early and while streaming, stream to object storage or require staged uploads, and handle aborted/incomplete transfers. Apply configurable tenant/principal rate and storage limits, queue admission/backpressure, fair scheduling and spend alerts. Verify Content-Length-independent enforcement and actual Cloudflare ingress limits for the intended plan. Authenticate before expensive body parsing where possible.

**Acceptance:** concurrent near-limit, chunked, malformed, compressed, aborted and multi-file requests receive bounded errors without isolate restarts or unbounded disk/object growth. R2 multipart leftovers are reclaimed after crashes, and queue/storage budgets fail predictably with actionable retry information.

### A13 — Make the runner trust contract explicit

`README.md`, `docs/deployment.md`, `Dockerfile.repro`, and `cloudflare/worker.ts` consistently describe **trusted tenant code**, not hostile-code sandboxing. Containers enable outbound internet; local execution runs as the local service/workstation user. Hosted scripts receive browser state for dedicated test accounts. Removing deployment secrets and using an unprivileged child are useful defenses, but do not make arbitrary code, dependencies, browser requests or egress safe.

Discovery routing restricts top-level navigation origins, not every subresource or public/private network destination (`apps/repro-runner/src/index.ts`, context route handler). This is consistent with the narrower documented navigation scope; it must not be advertised as a complete egress boundary.

**Recommendation:** launch a trusted-team tier with explicit supported inputs and least-privilege test accounts, or separately design hostile-code support before accepting untrusted public/fork submissions. Include private/metadata-network denial, DNS/rebinding and redirect controls, egress policy, process/filesystem restrictions, CPU/memory/output limits, credential isolation, and red-team tests in that design. Do not treat regex-based repro preflight as a security sandbox.

**Acceptance:** product docs and UI explain who may submit executable code and what it can access. Any hostile-code claim has independent evidence. For trusted mode, uploaded scripts cannot obtain control-plane/provider secrets; tenants and jobs remain isolated; expired/revoked credentials and cancelled jobs stop working.

### A14 — Complete retention, deletion, and sensitive-artifact handling

Hosted repro stdout/stderr have a 30-day cleanup path, and temporary upload/discovery/OAuth cleanup exists. That does not establish a complete retention/erasure policy for findings, comments/history, recordings, screenshots, network logs, auth profiles, audit events, MCP activity, provider data, backups and offboarding. Local browser state is permission-restricted, but local Slack/Linear tokens are stored in SQLite as plaintext values; hosted encryption does not automatically protect local installations or their backups.

**Recommendation:** document data categories and default retention, configurable limits, restricted export/download, complete tenant offboarding, backup expiration and audit preservation. Use least-privilege test identities and prevent credentials/PII entering evidence where practical. Decide whether supported local production requires OS/disk-level encryption or application encryption, and document/enforce it. Review thumbnail/video/log/export rendering with untrusted text/URLs and ensure downloadable active content cannot become same-origin executable content.

**Acceptance:** a disposable tenant can be exported and erased according to policy, including media and orphaned objects, with a documented backup-expiry schedule. Secret canaries in browser state/provider errors never appear in UI/API/MCP/log/evidence exports unintentionally. Deletion semantics are tested for history, archive/restore, active jobs and object-store failures.

### A15 — Prepare a usable public repository

No project-level `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, or `CODEOWNERS` was found. README and deployment documentation mix product instructions, Syncly-specific operations, internal references and partially completed features. `review/` includes screenshots and review records; source/docs/history include named customer environments and operational identifiers. The four Gitleaks matches were resource identifiers, not confirmed credentials. That is useful evidence but not a complete publication/privacy review.

**Recommendation:** provide a short external quickstart, supported deployment modes/OS/runtime matrix, explicit credentials required for optional integrations, configuration reference, upgrade/migration guide, trust model, support/security contacts, contribution/test instructions and release policy. Keep internal operations and actual tenant manifests private. Review screenshots, sample data, commit messages, archived binaries, links, personal/customer identifiers and trademarks before publication. If the repository history is unsuitable for public release, choose a reviewed clean export rather than rewriting shared history casually.

**Acceptance:** someone outside Syncly follows the clean-clone quickstart successfully, with no internal account or undocumented package access. They can report a vulnerability privately and know which versions are maintained. Ownership of assets/dependencies is recorded; links and commands in public docs are checked.

### A16 — Reduce drift through incremental boundaries

`index.ts` is 4,188 lines, `worker-app.ts` 6,467, `App.tsx` 4,120 and `mcp.ts` 1,892. Both runtime adapters contain HTTP registration, persistence behavior, validation, integrations and execution orchestration. Local startup has substantial inline DDL and `ensureColumn` evolution alongside hosted migration files. Recent catalog code demonstrates a better shared-service/adapter approach.

**Recommendation:** extract one domain at a time into shared services with explicit store/execution interfaces; keep routes and transport/auth in adapters. Centralize authorization policy and route contracts rather than maintaining multiple regex allowlists. Expand existing SQLite/D1 contract tests around extracted behavior and migration/upgrade fixtures. Split frontend routes/features and preserve current conflict/draft/error behavior. Keep SQL identifiers dynamic only from fixed internal allowlists.

**Acceptance:** changes to a shared operation get the same validation, auth expectations, idempotency and persistence behavior across HTTP/MCP and local/hosted paths. Refactoring is incremental and accompanied by behavioral evidence. A wholesale rewrite is not a launch prerequisite.

### A17 — Establish frontend performance and accessibility budgets

The production build emits one approximately **1,433.89 kB JS asset (423.18 kB gzip)**, **625.75 kB CSS (82.87 kB gzip)**, and a 171.95 kB mono font. Vite warns about chunk size. These are build measurements, not measured user latency or Core Web Vitals.

The local Chromium smoke produced no uncaught page errors on inspected routes and no inbox horizontal overflow at 390 px. That is not full accessibility, responsive or cross-browser acceptance; `/admin` navigation on the local adapter is not evidence of hosted dashboard authorization.

**Recommendation:** lazy-load major routes/admin/integrations/catalog-heavy features, narrow shared UI imports, examine tree-shaking and font use, and introduce bundle budgets. Measure representative empty/large inbox, detail/video, catalog search and Settings flows on mobile and desktop. Add automated accessibility checks plus keyboard, focus restoration, screen-reader, contrast, reduced-motion and upload/video-control review. Test failure/retry/conflict/expired-session states, not only happy paths.

**Acceptance:** publish agreed performance budgets and meet them on representative data/devices; key workflows are keyboard-usable with meaningful accessible names and stable focus. Chromium-only checks do not establish Firefox/WebKit or assistive-technology support.

### A18 — Turn broad tests into reproducible release evidence

The repository does have meaningful executable API and browser tests and actual local D1 checks. Some surfaces use source-text assertions or injected provider seams, and container recording checks live in the Docker build. Passing these cannot establish real Access policies, public provider OAuth approvals, production service-binding topology, or image execution. The full test command is a long sequential shell chain that stops at the first failure; it lacks a single structured release report.

**Recommendation:** define supported Node versions and test them consistently with images, dev instructions and dependency engine bounds. Separate fast unit/contracts, real persistence, browser, image and disposable-cloud checks into named CI jobs with timeouts and artifacts. Include all Worker entrypoints, broker/gateway, operational scripts and both images. Make fixtures isolated and hermetic; keep intentional synthetic error logs distinguishable from failures. Capture skipped/blocked checks explicitly. Preserve versioned upgrade fixtures and backup compatibility tests.

**Acceptance:** every release has reproducible command/environment/results, with no silent skip counted as a pass; PRs expose which runtime/deployment paths were exercised. The test result must remain green on the patched dependency graph, not just this audited baseline.

### A19 — Keep suite planning and CI claims within proven scope

`docs/suite-planning.md` states that plans remain observation-only, blocked for execution, `canSkip: false`, and `canAutoMerge: false`. `docs/suite-ci-handoff.md`, `docs/suite-ci-delivery.md`, and `docs/suite-pilot-readiness.md` describe remaining trusted provider/coordinator wiring, persistence/authorization bridges, preview/service/fixture attestation, cancellation/reconciliation and real pilot evidence. The pilot readiness record is explicitly blocked. Synthetic coordinator tests are not observed provider execution.

**Recommendation:** release the QA inbox/MCP/catalog capabilities on their own evidence, and label/disable incomplete suite execution as experimental. If automated selection/execution is part of launch, finish the trusted integration and measure selection against same-candidate full execution, fixed smoke, real historical/controlled regressions, runtime/cost/latency, flake and blocked rates. Never infer permission to skip tests or merge from a generated plan.

**Acceptance:** launch messaging matches actual supported behavior; no blocked/unrun plan is displayed as passed coverage. Any enabled coordinator has exact revision/environment/fixture provenance, real immutable receipts, current authorization, cancellation/retry evidence, and observed regression-detection performance.

### A20 — Centralize sensitive error redaction and verify alerts

Request telemetry deliberately templates paths and omits query strings; invocation logs/traces are disabled for a documented reason. These are good controls. However, `observability.ts:43–47` serializes arbitrary exception message/stack, and other integration/cleanup paths still use direct console logging. URL sanitization alone does not prove provider errors, nested exception text or browser logs cannot include sensitive data. No leak was demonstrated.

**Recommendation:** add a shared redaction/bounding policy for error fields and provider diagnostics; test nested URLs, credentials, authorization/cookie headers and customer identifiers with synthetic canaries. Preserve useful request/job/tenant correlation. Provision the alerts described in `docs/observability.md`, define an on-call destination and severity/runbooks, and trigger a controlled failure to verify routing. Keep query-bearing tracing disabled until redaction is enforced and tested.

**Acceptance:** synthetic secrets do not survive error serialization, and an operator receives meaningful alerts for Worker failures, auth failures, queue age, stuck work, expired cleanup, backup freshness and budget thresholds. Logs remain diagnostically useful and access/retention are documented.

### A21 — Prevent accidental environment-file commits

Root `.gitignore` excludes `.dev.vars*`, `.wrangler/`, local data and logs, but does not exclude `.env`, `.env.local` or `.env.production`. A `git check-ignore --no-index` probe confirmed that those ordinary credential filenames are not ignored. `.dockerignore` excluding them does not protect Git commits. The tracked `.env.production.example` contains placeholders; this is a prevention gap, not a discovered credential leak.

**Recommendation:** ignore local environment/credential files while explicitly retaining reviewed `.example` templates; add automated secret scanning/push protection as part of A04. Include documented recovery/key bundle paths and private operator configuration in the review. Avoid broad allowlists that would hide genuine secrets in fixtures.

**Acceptance:** `git check-ignore` matches real local environment files, examples remain trackable, and a synthetic credential accidentally staged in another file is caught by the required secret gate.

## Required production acceptance matrix

Use two disposable tenants and synthetic repositories/accounts. Record candidate SHA, image digest, config/migration version, actor/role, request/job IDs, expected result, actual result and retained evidence. Do not use production customer fixtures.

| Area | Required scenarios | Gate |
| --- | --- | --- |
| Identity/roles | Valid/expired/wrong-issuer/wrong-audience JWT; nonmember; removed member; every role against read/write/admin/owner endpoints; bootstrap-owner restrictions | No unauthorized read/write; revocation effective |
| Service/MCP | Each token scope; expiry/revoke; API/MCP parity; OAuth code/refresh replay; consent/PKCE/redirect/resource mismatch; caller-supplied tenant routing | No privilege escalation or tenant reassignment |
| Tenant boundary | A credentials/IDs/artifacts/uploads/auth profiles/jobs against B; broker state/assertion replay; alternate host, preview URL and workers.dev | No cross-tenant disclosure or action |
| Ingestion/media | Valid/invalid schema; multi-file aggregate limits; streaming/resume; duplicate/replayed completion; aborted requests; signed-link expiry/tampering; range/HEAD; malformed active content | Bounded resources and consistent records/objects |
| Execution/discovery | Correct/no/expired auth state; blocked credentials; duplicate Queue delivery; expired lease/callback; container crash; capacity exhaustion; cancellation; output caps; cleanup failure | Bounded, isolated jobs with terminal state and no secret exposure |
| Integrations | OAuth install/uninstall; token rotation/revocation; webhook signature/replay/order; permission errors; provider rate limit/outage; duplicate issue/notification requests | Correct tenant/user attribution and safe recovery |
| Catalog/registry | Concurrent edits, replay, archive/restore/move, exact definition links, video/history integrity, stale inventories/plans | No lost updates or relabeled historical evidence |
| Upgrade/rollback | Empty and representative older SQLite/D1; migration interruption; mixed code/schema window; failed deploy; old image with new Worker | Data preserved and safe rollback/forward recovery |
| Recovery/offboarding | D1+R2+keys/broker recovery; missing/corrupt object; backup expiry; suspend/resume; erase/export | Agreed RPO/RTO met, no neighbor impact |
| Reliability/cost | Expected concurrency plus bursts; large dataset/search; queue saturation; provider outage; spend/admission caps | Defined latency/error/backlog/cost targets met |
| User experience | Submission/triage/comment/assignment/video/repro; auth expiry; offline/timeouts; optimistic conflicts; narrow layout; keyboard/assistive technology | Clear recoverable states and accessible critical paths |

The source tests already cover parts of this matrix. The requirement is to map their evidence and fill deployment/runtime gaps, rather than assume all entries require new tests or all are already proven.

## Recommended execution order

1. **Set the release scope and resolve publication rights.** Name an accountable release owner, select the license, resolve the AgentFlow package model, and decide whether suite execution and hostile-code submissions are excluded. These decisions determine the rest of the work.
2. **Fix confirmed engineering blockers in small PRs.** Patch dependency advisories; enforce local host/origin checks and safe execution defaults; fix Docker inputs and operational-script types; add mandatory CI and branch rules; remove customer-specific public defaults. Re-run this audit's probes after each affected change.
3. **Prove a trusted-team canary.** Build clean images; deploy only disposable infrastructure; exercise tenant/auth/protocol/ingestion/artifact/runner/integration paths; remove or scope migration exceptions; rehearse rollback and complete recovery; verify monitoring delivery and retention controls.
4. **Run a documented beta acceptance period.** Define expected users, workload, supported devices, latency/error/backlog and spend targets. Observe actual deployments, record incidents/flake and close P1s. Assign owners and deadlines to accepted P2s. Do not substitute an arbitrary soak duration for workload evidence.
5. **Publish and promote the reviewed release.** Perform final secret/privacy/license review of the exact public source and history; complete an external clean-clone trial; tag the reviewed commit and publish artifacts, release notes, SBOM, checksums and known limitations. Promote hosted tenants in bounded batches with rollback/recovery owners available.

Much of this can proceed concurrently within a team. A fixed launch date is not supportable from source inspection alone: dependency rights, infrastructure readiness and actual recovery/pilot evidence are the main schedule uncertainties.

## Sign-off checklist

- [ ] Project license and dependency redistribution rights approved; notices and provenance complete.
- [ ] Exact public tree/history/assets reviewed for secrets, internal/customer data and inaccessible dependencies.
- [ ] External clean clone, supported runtime build, both container builds and upgrade smoke pass.
- [ ] Reachable high/critical advisories resolved; remaining exceptions owned and time-limited.
- [ ] Cross-origin/Host probes rejected; executable upload trust and default behavior safe and documented.
- [ ] Build, full tests, all entrypoint/script type checks, security and packaging gates enforced on main.
- [ ] Explicit generic deployment targeting; actual production identity and compatibility exceptions verified.
- [ ] Functional exact-build canary and container rollout acceptance complete.
- [ ] Two-tenant isolation, token/role/revocation and provider integration acceptance recorded.
- [ ] D1/R2/broker/key restore and schema-compatible rollback meet agreed recovery objectives.
- [ ] Alerts, backup freshness, retention/erasure, capacity/backpressure and cost controls exercised.
- [ ] Critical UI flows, representative performance, keyboard and declared browser support accepted.
- [ ] Incomplete suite execution/selection and hostile-code capabilities excluded or separately proven.
- [ ] Release owner, incident operator, security reporting channel and maintained-version policy published.

## Supporting material

- [Executed checks, outcomes and limitations](validation.md)
- [Machine-readable dependency advisory inventory](dependencies.json)
- Repository design/runbooks: [deployment](../../deployment.md), [tenant isolation](../../tenant-isolation-plan.md), [observability](../../observability.md), [suite pilot readiness](../../suite-pilot-readiness.md).
- Platform reference consulted: [Cloudflare Worker best practices](https://developers.cloudflare.com/workers/best-practices/workers-best-practices/). Published Workers types retrieved during the audit were `5.20261103.1`; the project pins `5.20260713.1`. Newer types alone are not evidence of an application defect.
