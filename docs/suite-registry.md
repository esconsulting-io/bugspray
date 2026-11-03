# Repository suite registry foundation (SYN-1429)

This increment imports repository-owned suite declarations into immutable, exact-candidate inventory snapshots. It provides a local operator CLI, shared SQLite/D1 service, automatic authenticated PR-candidate discovery and read-only inventory/status UI. Shared bounded catalog retrieval now resolves declared workflows on Suites and derives reverse links in workflow detail; see [catalog reference contracts](catalog-suite-links.md). This integration does not add registry MCP endpoints or execution. SYN-1429 retains the reference-video lifecycle integration check until verified.

A registered suite declares intended coverage. Registration is neither evidence that a test exists at its locator nor a claim that it ran or passed. The synthetic example is illustrative; it registers no Syncly workflow or real test.

## Manifest v1

Use [the complete synthetic example](examples/suite-manifest.v1.json). The executable contract is `apps/shared/suite-registry.ts` (`suiteManifestSchema`). The repository manifest is the only editable source of declarations; snapshots retain its original JSON text and SHA-256 digest. No suite mapping columns are added to catalog records.

| Field | Meaning |
| --- | --- |
| `schemaVersion` | Exactly `1`; unknown versions and fields fail. |
| `repository` | GitHub `owner/name`, normalized to lowercase; must match the trusted scope. |
| `productId` | System-generated catalog product UUID; must match the trusted scope. |
| `suites[].id` | Stable lowercase key, independent of file locations. Keep it across renames/moves. Never reuse a retired identity for a different suite. |
| `name`, `description` | Readable suite intent, including limits of coverage. |
| `workflowIds` | Stable system-generated workflow UUIDs. Many-to-many declarations; an empty array explicitly declares no catalog links. |
| `runner` | Inventory locator: `provider: github-actions`, relative `.github/workflows/<file>.yml` or `.yaml`, `job` and CI's `suite` key. No executable command. |
| `fixtures` | Explicit list of fixture `id`, `version`, `description`; empty if none are required. No secrets or fixture contents. |
| `environment` | Explicit service requirements with `service`, `revision: candidate` or `compatible-baseline`, and `description`. These are requirements, not an environment verification result. |

Bounds: 256 KiB UTF-8 JSON, at most 100 suites, 50 workflow IDs per suite, 30 fixtures and 30 environment services per suite. Keys are 1–100 lowercase ASCII letters/digits/dot/underscore/hyphen, beginning with a letter or digit. Names are 1–200 characters; descriptions 1–4000; requirement descriptions 1–1000 and fixture versions 1–100. Text cannot have surrounding whitespace or control characters. Relative paths are at most 300 characters and reject traversal, empty segments and backslashes. Duplicate suite IDs, workflow IDs within a suite, fixture IDs and environment services fail. Distinct suites may reference the same workflow. Empty inventories are valid and do not imply adequate validation.

Changing a runner locator preserves the suite ID. Removing or replacing suites/workflow declarations requires an explicit repository manifest change. Old snapshots retain old declarations. The registry does not silently recycle or redirect references.

## Import and read

Run `pnpm install --frozen-lockfile` first. The CLI is a **local trusted-operator tool**, not a remotely exposed authorization boundary. Choose a registry-owned database under the worktree's ignored `data/` directory; do not point concurrent worktrees at the same database. Do not use the findings database for the standalone CLI.

For a real repository, commit the manifest first and use its complete candidate SHA (40 hex characters for SHA-1 or 64 for SHA-256). The checkout must already contain that commit; this command never fetches or changes the checkout:

```sh
pnpm registry import \
  --db data/suite-registry.sqlite \
  --workspace example-workspace \
  --repository example/synthetic-app \
  --product 11111111-1111-4111-8111-111111111111 \
  --candidate <FULL_CANDIDATE_COMMIT> \
  --manifest .bugspray/suites.json \
  --checkout /absolute/path/to/repository
```

The CLI checks that `origin` identifies the configured GitHub repository, verifies the candidate is an exact commit object and reads the manifest blob from that commit. Uncommitted files are ignored. It checks the blob size before reading and rejects invalid UTF-8/JSON. Output includes `id`, exact `candidateCommit`, `manifestPath`, `manifestDigest`, `importedAt`, scope, parsed manifest and `catalogResolution: "not_requested"`. An optional `--digest` additionally verifies a previously known expected blob digest.

Retain the returned binding. Read with all of it; there is deliberately no implicit latest-inventory operation:

```sh
pnpm registry read \
  --db data/suite-registry.sqlite \
  --workspace example-workspace \
  --repository example/synthetic-app \
  --product 11111111-1111-4111-8111-111111111111 \
  --candidate <FULL_CANDIDATE_COMMIT> \
  --manifest .bugspray/suites.json \
  --digest <MANIFEST_SHA256>
```

Append `--suite navigation` (repeat for several IDs) for a bounded lookup of declared suites. A single unknown ID rejects the whole lookup with `unknown_suite`; no partial success or invented mapping. Lookup does not filter by changed test files, so unchanged suites remain available. Reads open SQLite in read-only mode.

Identical imports are idempotent and preserve import time. The inventory ID hashes workspace, canonical repository, product, exact candidate commit, manifest path and original-byte digest. A changed manifest (even whitespace), moved manifest or new commit creates a distinct snapshot; old bindings remain readable. Freshness means exact binding equality, not elapsed time. A missing binding returns `inventory_not_found`; callers must import the new candidate rather than reuse old evidence. The registry verifies the stored digest again on read. Imports do not prove the candidate is the current PR head; the automatic importer establishes that identity through the authenticated provider, while CLI callers must verify it independently.

## Service and persistence boundary

`createSuiteRegistry(store, { scope, canImport })` exposes `importManifest(binding, manifestText)`, `read(binding)` and `getSuites(binding, suiteIds)`. `scope` is `{ workspaceId, repository, productId }`; `binding` is `{ candidateCommit, manifestPath, manifestDigest }`. Inputs are strict and failures use `SuiteRegistryError.code`: `validation`, `scope_mismatch`, `digest_mismatch`, `inventory_not_found`, `unknown_suite`, `read_only` or `corrupt_inventory`. CLI failures print a descriptive error and exit nonzero.

The service trusts its caller to attest that supplied text came from the bound candidate and that scope/writer authority was established independently of the manifest. The CLI supplies Git provenance and local operator authority. API/provider adapters must derive the workspace from authenticated tenant context, verify product/repository authorization and fetch the exact candidate blob through the repository provider. Do not accept manifest-controlled workspace, product authorization or policy. Origin matching is a local sanity check, not proof of GitHub access or remote commit membership.

The registry's `SuiteRegistryStore` follows the existing asynchronous SQL `all`/atomic `batch` pattern. Its adapters reuse the catalog adapters as generic SQL transports only; they never initialize or query catalog tables. Use `createSqliteSuiteRegistryStore` with `initializeSuiteRegistry`, or `createD1SuiteRegistryStore` with migration `0044_suite_registry.sql`. The migration adds only the registry-owned `suite_inventory_snapshots` table, exact-binding uniqueness and an update-rejection trigger. Runtime wiring initializes the registry in the local app database and uses the migrated tenant D1 database for hosted APIs; catalog records receive no suite mapping columns. SQLite and actual local D1 run the same import/storage contract. No remote migration or provisioning is needed for review.

## Catalog and trusted CI policy dependency

Workflow reference syntax and manifest product/repository boundaries are validated on import. The immutable inventory stores declarations, not a catalog resolution verdict. Suites explicitly resolves current summaries through shared bounded retrieval and shows archived and missing/unavailable references. Exact historical pairs are retrieved separately; runs must record the exact definition IDs used. Catalog authoring remains independent of executable suites.

SYN-1427 adds actual workflow resolution, derived reverse links and rename/move/edit/archive/restore checks on SQLite and local D1. Reference-video replacement remains dependent on the separate video integration and is not verified here. Example manifest UUIDs remain illustrative; the link preview imports manifests referencing actual synthetic catalog records.

Trusted CI owns commands, allowed runner bindings, mandatory smoke membership and fallback policy at a trusted revision. The manifest cannot set command, smoke, required, fallback or merge-policy fields. A future dispatcher must validate declared locators against trusted CI configuration before execution; do not execute raw locator strings or treat manifest declarations as authorization. This foundation neither selects PR suites nor changes the existing replay/exploration contract, runs tests, stores results, deploys, or makes merge decisions.

## Checks

- `pnpm test:registry`: SQLite/service contract, local D1 parity and end-to-end CLI with a disposable synthetic Git repository, dirty working-tree isolation, origin mismatch, exact snapshot reads and retained historical bindings.
- `pnpm test:registry:d1`: the same service contract against actual local D1, with isolated temporary configuration and no remote bindings.
- `pnpm test` includes all registry checks. `pnpm build` type-checks the adapters.

The contract checks cover schema/bounds, duplicate IDs, unknown requested suites, scope separation, read-only denial, digest mismatch, stale candidate/digest/path rejection, idempotent/concurrent imports, immutable rows and stable suite identity after a locator move. They establish inventory behavior, not execution coverage.

## Automatic candidate discovery and read-only UI

With this increment, developers maintain the committed manifest; they do not run the CLI for every push. Automatic import is opt-in per deployment, independently of the existing quality gate:

- Connect and select the repository in Settings. Its numeric repository ID, name and installation ID are authoritative. The signed delivery must match all three.
- Set `BUGSPRAY_SUITE_PRODUCT_ID` to the authorized, active local catalog product UUID. The manifest cannot choose its authorization scope. The default path is `.bugspray/suites.json`; `BUGSPRAY_SUITE_MANIFEST_PATH` overrides it. Setting a path without a product is a configuration error. Leaving both unset disables discovery.
- Hosted tenant manifests may include `"suiteInventory": { "productId": "<catalog UUID>", "manifestPath": ".bugspray/suites.json" }`. `pnpm tenant:config -- <tenant>` renders those non-secret bindings; it does not deploy. No tenant manifest is enabled by this PR. Local Node uses environment variables and a workspace ID from `BUGSPRAY_TENANT_ID` (default `local`). Hosted workspace identity is always the tenant deployment binding.
- Configure the existing GitHub App webhook endpoint `/api/integrations/github/webhook` with `application/json`, a strong `BUGSPRAY_GITHUB_WEBHOOK_SECRET`, the `pull_request` subscription, and the existing provider permissions (`contents: read`, `pull_requests: read`). The broker owns hosted App credentials. Keep its installation ownership checks and tenant authentication intact. Local Node's new webhook imports inventory only; it does not implement the hosted replay gate.

Verified `pull_request.opened`, `reopened`, `synchronize` and `ready_for_review` deliveries discover the exact full candidate SHA, including drafts. Other PR actions and comment deliveries do not trigger imports. Ordinary branch `push` deliveries are not subscribed to: pushing a new PR commit produces `pull_request.synchronize`. This does **not** broaden expensive testing: existing `bugspray` label and authorized `@bugspray` comment gate semantics are unchanged. No import creates a check run, replay, exploration or test execution.

The provider first verifies the PR head. It traverses bounded nonrecursive Git trees at the full candidate SHA and reads that ordinary blob with a repository-scoped installation token. It never reads a server working tree, runs repository commands, follows symlinks/submodules or uses a mutable branch/download URL. Paths are limited to 20 segments, each tree response to 2 MiB, and manifest responses to 256 KiB with strict UTF-8 decoding. An incomplete/oversized tree is a visible provider failure, not proof of a missing manifest. These bounds may require choosing a shallower manifest path in exceptionally large repositories. Original valid UTF-8 text and SHA-256 are retained even when schema/product/repository validation fails; non-UTF-8, oversized or non-file objects are rejected before snapshot creation.

Imports are synchronous within the verified webhook handler. Candidate records use `ready`, `missing`, `invalid`, `provider_unavailable` and `superseded` states. A delivery already behind the PR head does not fetch a manifest. A head change during import leaves an exact historical snapshot with live `superseded` freshness rather than relabeling it as the new candidate. Retrying a delivery recovers temporary provider failures; ready snapshots are reused, and gate delivery deduplication still prevents another gate run. GitHub delivery retries/redelivery are supported; this pass adds no retry scheduler or historical backfill. Enabling configuration does not retroactively import older PRs: redeliver their open/update event, or wait for the next relevant PR event. No event delivery means `not_imported` (pending), not a successful empty inventory. Persistence failure is reported as an import error rather than a pass.

Open **Suites** (`/suite-inventory`) for the 30 most recently checked candidate records in the configured scope. Select one for its status, full candidate/path/digest and read-only suite details: stable identity, description, CI locator, fixture/environment requirements and declared workflow IDs. The inventory card appears only on the Suites page; PR run pages remain unchanged. Refresh rechecks status and PR-head freshness; it does not execute or re-import anything. These surfaces use actual SQLite/D1 inventory reads and ordinary deployment API authorization, including read-scoped service tokens. They offer no mapping edits or execution controls.

Read interfaces:

- `GET /api/suite-inventories`: deployment state, trusted scope/path and up to 30 candidate summaries.
- `GET /api/suite-inventories/<full-candidate>?pr=<number>`: exact recorded candidate and snapshot, or explicit pending/disabled/configuration failure. An optional `repository` query asserts the PR’s repository for display and rejects a mismatch with trusted configuration; it cannot grant access to another scope. No latest substitution. `freshness` is `current`, `superseded` or `unverified` based on a live provider head check; a provider outage keeps historical inventory readable and marks freshness unknown. Scope is derived server-side, never from query parameters.

This delivers a bounded read-only suite list/detail alongside import visibility. Workflow declarations now resolve on opening a suite through SYN-1427 shared retrieval. Current intent and exact saved expectations are distinguished, with missing/archived references explicit. Workflow detail derives read-only suite links with candidate/inventory context. See [catalog reference contracts](catalog-suite-links.md) for limits and remaining video-lifecycle verification. No suite selection, CI dispatch, results or smoke/fallback-policy changes are included. Migration `0045_suite_inventory_imports.sql` adds only registry-owned import records. Hosted deployment/migration, managed recovery/backup and container/Access readiness gates remain operator work and are not bypassed.


For an isolated synthetic review preview, start `pnpm dev` once to initialize this worktree's database, run `pnpm exec tsx scripts/seed-suite-inventory-preview.ts`, then restart with `BUGSPRAY_UI_PREVIEW=1 BUGSPRAY_ENABLE_REPRO_EXECUTION=0 BUGSPRAY_SUITE_PRODUCT_ID=11111111-1111-4111-8111-111111111111 BUGSPRAY_TENANT_ID=synthetic PORT=<free-port> VITE_HMR_PORT=<free-hmr-port> pnpm dev`. Open `/suite-inventory`. Inventory data comes from actual registry/import records; no PR-page fixture is required. The credential-free preview deliberately has no GitHub provider, so live freshness is unknown. This neither registers real automation nor accesses customer/provider data.
