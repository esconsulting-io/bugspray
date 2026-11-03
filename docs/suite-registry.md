# Repository suite registry foundation (SYN-1429)

This increment imports repository-owned suite declarations into immutable, exact-candidate inventory snapshots. It provides a local operator CLI and a shared service with SQLite and D1 adapters. It does not yet add a suite browser, HTTP/MCP endpoints, live catalog resolution or reverse links. SYN-1429 remains incomplete until that integration lands with SYN-1427.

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

The CLI checks that `origin` identifies the configured GitHub repository, verifies the candidate is an exact commit object and reads the manifest blob from that commit. Uncommitted files are ignored. It checks the blob size before reading and rejects invalid UTF-8/JSON. Output includes `id`, exact `candidateCommit`, `manifestPath`, `manifestDigest`, `importedAt`, scope, parsed manifest and `catalogResolution: pending_syn_1427`. An optional `--digest` additionally verifies a previously known expected blob digest.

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

Identical imports are idempotent and preserve import time. The inventory ID hashes workspace, canonical repository, product, exact candidate commit, manifest path and original-byte digest. A changed manifest (even whitespace), moved manifest or new commit creates a distinct snapshot; old bindings remain readable. Freshness means exact binding equality, not elapsed time. A missing binding returns `inventory_not_found`; callers must import the new candidate rather than reuse old evidence. The registry verifies the stored digest again on read. Imports do not prove the candidate is the current PR head; the future coordinator must establish that identity.

## Service and persistence boundary

`createSuiteRegistry(store, { scope, canImport })` exposes `importManifest(binding, manifestText)`, `read(binding)` and `getSuites(binding, suiteIds)`. `scope` is `{ workspaceId, repository, productId }`; `binding` is `{ candidateCommit, manifestPath, manifestDigest }`. Inputs are strict and failures use `SuiteRegistryError.code`: `validation`, `scope_mismatch`, `digest_mismatch`, `inventory_not_found`, `unknown_suite`, `read_only` or `corrupt_inventory`. CLI failures print a descriptive error and exit nonzero.

The service trusts its caller to attest that supplied text came from the bound candidate and that scope/writer authority was established independently of the manifest. The CLI supplies Git provenance and local operator authority. Any future API/provider adapter must derive the workspace from authenticated tenant context, verify product/repository authorization and fetch the exact candidate blob through the repository provider. Do not accept manifest-controlled workspace, product authorization or policy. Origin matching is a local sanity check, not proof of GitHub access or remote commit membership.

The registry's `SuiteRegistryStore` follows the existing asynchronous SQL `all`/atomic `batch` pattern. Its adapters reuse the catalog adapters as generic SQL transports only; they never initialize or query catalog tables. Use `createSqliteSuiteRegistryStore` with `initializeSuiteRegistry`, or `createD1SuiteRegistryStore` with migration `0044_suite_registry.sql`. The migration adds only the registry-owned `suite_inventory_snapshots` table, exact-binding uniqueness and an update-rejection trigger. The app's existing database and catalog are not rewired. The D1 adapter is tested against actual local D1; it is not exposed in a hosted API in this increment. No remote migration or provisioning is needed for review.

## Catalog and trusted CI policy dependency

Workflow reference syntax and manifest product/repository boundaries are validated here. Workflow existence, product membership, archival and immutable definition resolution remain **unverified** until SYN-1427 supplies shared bounded retrieval. Do not interpret a UUID's syntactic validity as a resolved workflow. Missing/archived references must remain visible when resolution lands. Runs must record exact resolved definition IDs; never silently replace an old definition with the latest one. Catalog authoring remains independent of executable suites.

Remaining SYN-1429 acceptance: suite list/detail presentation, actual workflow link resolution, derived workflow-to-suite reverse links and lifecycle-link verification through SYN-1427. No hardcoded catalog lookups or fake resolver are provided. The synthetic IDs are visibly examples, not fixtures claiming completed catalog integration.

Trusted CI owns commands, allowed runner bindings, mandatory smoke membership and fallback policy at a trusted revision. The manifest cannot set command, smoke, required, fallback or merge-policy fields. A future dispatcher must validate declared locators against trusted CI configuration before execution; do not execute raw locator strings or treat manifest declarations as authorization. This foundation neither selects PR suites nor changes the existing replay/exploration contract, runs tests, stores results, deploys, or makes merge decisions.

## Checks

- `pnpm test:registry`: SQLite/service contract, local D1 parity and end-to-end CLI with a disposable synthetic Git repository, dirty working-tree isolation, origin mismatch, exact snapshot reads and retained historical bindings.
- `pnpm test:registry:d1`: the same service contract against actual local D1, with isolated temporary configuration and no remote bindings.
- `pnpm test` includes all registry checks. `pnpm build` type-checks the adapters.

The contract checks cover schema/bounds, duplicate IDs, unknown requested suites, scope separation, read-only denial, digest mismatch, stale candidate/digest/path rejection, idempotent/concurrent imports, immutable rows and stable suite identity after a locator move. They establish inventory behavior, not execution coverage.
