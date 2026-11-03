# Catalog references for repository suites

Repository manifests own suite IDs, CI runner locators and many-to-many `workflowIds` declarations. Catalog authoring does not need a suite. Existing workflow detail exposes copy actions for the generated stable workflow ID/link and the displayed immutable definition ID/revision link. Suites resolve references when a suite is opened; the PR page is unchanged.

The requirements' illustrative **Save and reopen a filtered records view** workflow describes saving record filters as a named view and reopening it after reload. Its expected result is restoring the filter configuration and applying it to the records list. Bugspray generates workflow identity W and saved definition D1. Editing the expected result creates D2 under W; the suite continues declaring W. A validation that used W/D1 must record that exact pair and keep retrieving D1 after edits or archival. W/D2 is a different expectation reference. This is an illustration, not a claim about existing automation or Syncly permissions.

## Shared retrieval interface

Use `createCatalog(store, context)` with the existing SQLite or D1 adapter. The deployment authenticates and selects the workspace's database before calling this service; a caller cannot supply a workspace or database. All products in that workspace share membership. Required `productId` narrows retrieval further. HTTP and MCP call the same service, with no parallel catalog inventory.

| Service method | HTTP (JSON POST, 200) | MCP tool | Request |
| --- | --- | --- | --- |
| `resolveCurrentWorkflows` | `/api/product-workflows/resolve-current` | `resolve_current_workflows` | `{productId, workflowIds}`; 1–50 strings |
| `resolveWorkflowDefinitions` | `/api/product-workflows/resolve-definitions` | `resolve_workflow_definitions` | `{productId, references: [{workflowId, definitionId}]}`; 1–5 pairs |

Product IDs must be UUIDs. Reference strings are capped at 200 characters, checked as UUIDs and matched case-insensitively. Each response is `{productId, items}` with exactly one item per input, preserving order and duplicates. Unknown fields, malformed envelopes, non-string references and oversized batches fail with validation errors; no truncation occurs. There are no pagination cursors for batch requests. Read-only members and service tokens with `read` grants may use these read operations despite the POST transport.

Every item echoes its supplied reference(s), with one status:

- `resolved`: active workflow; includes `workflow` summary.
- `archived`: readable, inactive workflow; includes the same summary with own and inherited archive context.
- `invalid`: malformed UUID reference; includes no catalog record.
- `unavailable`: missing record, wrong workflow/definition pairing, or outside the required product/workspace; includes no catalog record. These cases are deliberately indistinguishable to avoid disclosure. The UI labels this “Missing or unavailable in this product/workspace.” Authentication failure rejects the entire HTTP/MCP request.

Current summaries include stable ID, current definition ID and sequence, product/area hierarchy, lifecycle, version and workflow link. They omit behavior, expected result, prerequisites, steps, videos and history. Exact resolution additionally returns `definition`, including its immutable ID, content, sequence and revision URL. An exact pair never becomes the latest definition. Definition content remains bounded by the catalog's 256 KiB content limit; exact batches permit at most five such records plus bounded identity metadata. Current batches permit at most 50 summaries. Existing literal search, filters, pagination and single-definition retrieval are unchanged.

```json
{"productId":"<generated product UUID>","workflowIds":["<generated workflow UUID>"]}
```

After choosing references from the summary response, retrieve focused expectations using:

```json
{"productId":"<generated product UUID>","references":[{"workflowId":"<workflow UUID>","definitionId":"<saved definition UUID>"}]}
```

These are live reads, not a transactionally frozen catalog snapshot. The current summary can advance while exact pairs are read; `definition` is always the requested saved content. A planner must pin and retain the exact pairs it used, handle every unavailable/invalid/inactive item conservatively, and never interpret registration or resolution as pass evidence. The registry's raw snapshot reports `catalogResolution: "not_requested"`; resolution is a separate explicit read, not an assertion stored on import.

## Derived reverse links

`GET /api/suite-inventories/workflow-links?productId=<UUID>&workflowId=<UUID>[&cursor=<cursor>]` derives declarations from real imported manifest snapshots for the configured workspace/repository/product/path. It returns `status`, `items` and `nextCursor`. Each item identifies the repository, inventory ID, candidate commit, manifest path/digest, PR number and matching suite IDs/names, with a Suites snapshot URL. Pages contain at most five imports (each manifest permits at most 100 suites). Follow `nextCursor` without changing workflow/product; pages use immutable import-ID ordering. These are live pages; restart from the first page to include new imports that sort before the current cursor. Invalid query fields/cursors fail rather than being ignored.

Disabled or mismatched configuration returns `unavailable`. No matches returns an explicit empty list. Archived products retain historical declarations. Each manifest is validated and its digest checked through the registry read contract. Links are read-only and candidate-bound; they do not assert current PR freshness, test execution or compatibility with the displayed definition. The Suites page independently shows freshness as current, superseded or unverified. No editable suite mappings, catalog suite columns, command execution or results tables are added.

Rename, same-product move, behavioral edits, archive and restore retain workflow identity and declarations. Replacement workflows receive new IDs and inherit no suite links: repositories must explicitly update manifests. After integrating reference videos, exact batch reads preserve each saved definition’s attachment set, including an earlier empty set and a one-clip set after a later clip is appended. SQLite/D1, HTTP/MCP and browser checks cover these historical associations. SYN-1330 extends the saved snapshot model to video metadata edits, replacement and detachment. Real imported synthetic declarations retain their inventory/reverse links, exact historical batches preserve old attachment metadata, and actual local R2 reads retain the original MP4 and replacement WebM byte-for-byte. See [video history contracts](catalog-video-history.md). Staged transfers and live hosted canary acceptance remain separate; these checks imply no execution or pass.

## Verification and preview

`pnpm test` exercises bounds, product isolation, exact historical content, identity/lifecycle, HTTP permissions, MCP adapters, reverse pagination and repository/workspace filtering. The shared assertions run on SQLite and actual local D1. This verifies hosted code paths locally; no remote database, tenant activation or deployment is involved.

For an isolated review database, first start this task worktree once with `PORT=<free-port> pnpm dev` to initialize its own schema, stop only that instance, then run `CATALOG_LINKS_PREVIEW_URL=http://127.0.0.1:<free-port> pnpm exec tsx scripts/seed-catalog-suite-links-preview.ts`. Restart with the emitted `BUGSPRAY_SUITE_PRODUCT_ID`, `BUGSPRAY_TENANT_ID=synthetic`, `BUGSPRAY_UI_PREVIEW=1`, `BUGSPRAY_ENABLE_REPRO_EXECUTION=0`, `PORT=<free-port>` and a free `VITE_HMR_PORT`. The fixture imports two real synthetic repository declarations for active, archived and missing references, with two saved expectation versions. No real credentials or provider requests are needed. Verify it with `CATALOG_LINKS_PREVIEW_URL=http://127.0.0.1:<free-port> pnpm exec tsx scripts/check-catalog-suite-links-preview.ts`. Open `/suite-inventory?candidate=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&pr=7`.
