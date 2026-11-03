# Editing current workflow reference videos

A workflow keeps its stable identity when recordings change. Each metadata edit, replacement or detach creates a new immutable saved definition with its own attachment snapshot. Earlier definitions retain their original associations, notes, illustrated definition, capture metadata, author/time and media bytes. Detaching the last clip leaves a valid zero-video workflow. These operations do not create QA outcomes, execute tests, modify repository suite declarations or change finding evidence.

| HTTP operation | JSON body | MCP tool |
| --- | --- | --- |
| `PATCH /api/product-workflows/{workflowId}/videos/{artifactId}` | `requestId`, `expectedVersion`, and at least one of `title`, `note`, `illustratedDefinitionId` | `update_workflow_video` |
| `POST /api/product-workflows/{workflowId}/videos/{artifactId}/replace` | Same bounded inline video and metadata contract as attach | `replace_workflow_video` |
| `DELETE /api/product-workflows/{workflowId}/videos/{artifactId}` | `requestId`, `expectedVersion` | `detach_workflow_video` |

All return `{result: {id, version, definitionId, url}, replayed}`. Required `requestId` is 1–128 characters and `expectedVersion` is a positive integer. Unknown fields fail. Titles are trimmed, required when supplied, and at most 200 characters; notes are at most 4000 characters and `null` clears them. The illustrated definition must belong to the same workflow. Existing workflow-owned clips can be marked as illustrating another saved definition of that same workflow; arbitrary artifact adoption and cross-workflow illustration are rejected.

Replacement accepts `video: {filename, mimeType, dataBase64}`, required `title`, and optional `note`, `illustratedDefinitionId`, `capturedAt`, `captureContext`. Existing MP4/WebM validation and the 25 MiB raw / 40 MiB JSON limits apply to the authenticated replacement route too. Replacement swaps only the selected association, preserves its display position, and works at the ten-video limit. It never deletes the replaced artifact. The replacement defaults to illustrating the newly saved definition; metadata edits retain the prior illustration unless explicitly changed. Capture metadata belongs to the new recording and is never inferred from the old clip.

The API accepts bounded inline replacement now. SYN-1329 owns staged-transfer endpoints, chunk/stream plumbing and upload progress/resume; none of its unmerged implementation is required here. The shared completed-upload seam is `consumeCatalogVideo(store, context, workflowId, uploadId, validatedMetadata, requestHash, currentWorkflow, replaceArtifactId?)`. A staged caller must establish trusted workspace context, validate metadata, compute a principal/request/content-bound hash, and read the current workflow from that context. The shared admission atomically checks owner, workflow, completion, expiry, active ancestors, row version and the selected current association before creating the artifact, new definition, receipt and consumed state. Omitting the final target retains existing attach behavior. A future public `uploadId` request must be validated by SYN-1329; it is not accepted or advertised by these inline routes/tools.

Mutations require the existing reviewer-or-higher role or MCP-authorized automation. Read-only users and read/submit-only tokens cannot mutate videos. The deployment chooses the workspace database before the shared service runs. Missing/wrong-workflow current association is 404; stale version or lifecycle/upload conflict is 409; changed-payload reuse of an admitted request ID is 409. Current-query parameters are not accepted on mutation routes. Receipts are checked before looking for a now-replaced/detached association, so uncertain retries replay the original result. Stale/failed transactions write no committed artifact, definition, association or receipt; completed staged bytes remain retryable until expiry.

Only newly copied association rows are updated/deleted. Historical rows are never rewritten. New metadata edits receive the editor/time on the new snapshot, while captured date/context remains unchanged. The UI labels these values as attachment metadata rather than claiming a new upload. A text edit keeps the original `illustratedDefinitionId` and the existing “Earlier expectations” label. Historical selection is read-only and uses that exact snapshot's metadata and existing player. Replace/detach use the vendored AFConfirmDialog within the Catalog's existing overlay styling; failure preserves the file/title/note draft, and stale edits require reviewing current attachments.

`GET .../videos?definitionId=...`, exact batch retrieval and signed download authorization continue to resolve the original saved association after replacement/detach and workflow/area/product archive/restore. Cleanup still excludes consumed uploads and every artifact referenced by any historical definition. This change introduces neither media garbage collection nor a migration.

## Verification

- `catalog-video-history-self-check.ts` runs on SQLite and actual local D1. It checks immutable metadata, replacement/detach, uncertain replay, wrong-workflow/illustration IDs, rollback, a text-edit/replacement race, expiry/cleanup refusal and historical retention.
- `catalog-video-history-adapter-self-check.ts` exercises HTTP and hosted MCP dispatch, including DELETE JSON bodies, and all three MCP tools. Existing API/authorization checks cover denied mutation roles/scopes.
- Actual local R2 is read back byte-for-byte for the original MP4 and replacement WebM after detachment/cleanup. No remote resources are used.
- Real synthetic imported manifests keep their many-to-many suite declarations, inventory identity and reverse links through replacement/detach. Current stable-ID resolution and exact earlier workflow/definition pairs remain distinct. This supplies the previously outstanding SYN-1427/SYN-1429 historical-video compatibility checks locally.
- `catalog-video-history-browser-self-check.ts` checks metadata forms, confirmation/cancellation, failed-upload draft retention, zero-video state, exact historical playback and ancestor archive/restore. Existing video/browser tests retain finding-player seeking, speed, markers and layout coverage.

Required full checks remain `pnpm test`, `pnpm build` and `pnpm duplicate:check`. Local D1/R2 and adapter proof does not claim live hosted canary playback, staged/resumable transfer delivery, deployment, tenant activation or CI execution.

## Isolated synthetic preview

Inspect listeners and choose free HTTP/HMR ports. Start this task worktree with its own data directory, without credentials:

```sh
QA_SUITE_DATA_DIR="$PWD/data/syn-1330-preview" PORT=3784 VITE_HMR_PORT=24784 BUGSPRAY_ENABLE_REPRO_EXECUTION=0 pnpm dev
pnpm exec tsx scripts/seed-catalog-video-history-preview.ts http://127.0.0.1:3784
```

Restart only that instance with the emitted `BUGSPRAY_SUITE_PRODUCT_ID` and `BUGSPRAY_TENANT_ID=synthetic-video-history`. The seed uses real catalog APIs and imports two actual synthetic suite declarations into that isolated registry. It contains a current WebM replacement with earlier MP4/title/note versions, a detached clip with playable history, and a synthetic finding player fixture with no outcome. Run `pnpm exec tsx scripts/check-catalog-video-history-preview.ts` for anonymous settings/findings, current/historical playback, suite resolution, reverse links and mobile confirmation checks. The seed's `review.json` records exact review URLs. No customer data, real provider requests or workflow execution is involved.
