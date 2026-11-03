---
module: product-workflow-catalog
tags: [catalog, video, storage, d1, authorization]
problem_type: feature
---

# Optional workflow reference videos

SYN-1328 adds one MP4/WebM per inline attachment request: at most 25 MiB of raw media, a 40 MiB JSON envelope, and ten attachments per saved definition. A workflow without video remains complete. Reference attachments never create a finding, QA outcome, test execution, or last-tested date.

`catalog-videos.ts` owns staging, consumption, and expiry. REST and hosted/local MCP use the same catalog service, validation, principal-scoped receipts, and workflow mutation admission. File content is checked against the declared MP4/WebM container and filename. Local stdio also offers bounded `videoPath` preparation; hosted MCP accepts inline bytes only. SYN-1330 adds metadata editing, replacement and detachment through saved snapshots; see [video history contracts](../../catalog-video-history.md). SYN-1329 extends UI and local stdio attachment to 500 MiB; see [resumable transfers](resumable-workflow-videos.md).

Staging is saved before storage writes. Its identity binds principal, workflow, request ID, and file digest, so a conflict can reuse completed bytes when the caller refreshes the expected row version. A committed receipt binds normalized metadata and content digest; changed requests cannot replay it. The admitted batch creates the artifact, appends the immutable definition and associations, consumes the owned unexpired upload, and saves the receipt together. Database failures retain staged media and roll back every saved-content write.

The `catalog-videos/` namespace is separate from finding uploads. Artifacts have neither finding nor repro ownership. Association clones retain their original illustrated definition, author, upload completion time, and capture metadata. Capture date/context are supplied independently of upload time. Historical associations and objects remain retained across text changes, moves, and archive/restore.

Five-minute hosted maintenance and equivalent local startup/interval cleanup process bounded batches. Cleanup atomically changes expired pending/completed uploads to `expiring`; consumption requires a completed unexpired upload. Consumed rows and referenced media are excluded. Storage deletion failures retry. Expiring bookkeeping is retained as a tombstone so a late storage write after a process crash remains discoverable. New expired uploads take priority over tombstone retries; no historical-media garbage collection is introduced.

Normal playback reuses the protected artifact route, whose Access verifier resolves current workspace membership. Signed download issuance first verifies the workflow/definition/artifact relation, then reuses the existing artifact-specific five-minute capability. Those URLs remain bearer capabilities until expiry. The download POST is read-authorized; upload remains reviewer-or-higher or MCP-authorized automation. Submit-only tokens gain no catalog authoring.

The application-local `VideoPlayer` retains the finding player's playback, seek, rate, keyboard, volume, fullscreen and WebM-duration handling. The finding wrapper owns repro markers, active-step coordination and theater layout. Workflow playback supplies no repro timings. Multiple players scope shortcuts to the focused player.

## Local verification and review

Focused checks live in `catalog-video-self-check.ts`, `catalog-video-api-self-check.ts`, `catalog-d1-self-check.ts`, and `catalog-video-browser-self-check.ts`. They exercise SQLite and actual local Wrangler D1/R2, ownership, rollback, replay, forced cleanup/consume interleavings, history retention, limits, REST/MCP authorization, signed downloads, HEAD/range, upload-draft recovery, MP4/WebM controls, and the finding wrapper's timing/theater behavior. Existing access, service-token, catalog and evidence checks remain in the full test chain.

Use a free port and a task-owned data directory. A reproducible synthetic review seed is available:

```sh
QA_SUITE_DATA_DIR="$PWD/data/syn-1328-preview" PORT=3752 pnpm dev
pnpm exec tsx scripts/seed-catalog-video-preview.ts http://127.0.0.1:3752 "$PWD/data/syn-1328-preview"
```

Inspect listeners before selecting that example port. The ordinary local preview requires no password or token. The seed contains a minimal video-less workflow, MP4 reference example, earlier illustrated WebM definition, and a synthetic finding with timing markers and no recorded outcome or executed test. Generated color frames/audio contain no customer media.

Local D1/R2 and adapter proof is not hosted acceptance. Actual hosted membership, storage and delivery acceptance remains a separate canary verification. This change requires no new schema migration because migration 0043 already created the catalog video tables; no remote migration or deployment is authorized here.
