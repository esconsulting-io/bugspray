---
module: product-workflow-catalog
tags: [catalog, video, multipart, r2, recovery, authorization]
problem_type: feature
---

# Resumable workflow reference recordings

SYN-1329 extends the existing workflow-video lifecycle with recordings up to 500 MiB. The browser uses resumable transfers above the unchanged 25 MiB inline limit. Local stdio `attach_workflow_video` streams `videoPath` in 20 MiB parts. Hosted inline MCP and small browser uploads keep the 25 MiB raw / 40 MiB JSON bounds. Replacement remains the inline path introduced by SYN-1330.

Migration 0048 adds transfer kind, immutable part hashes and provider-initialization attempt bookkeeping to the existing upload tables. Initialize, status, binary part PUT and complete live under `/api/product-workflows/:workflowId/video-uploads`. Attachment accepts either inline `video` or a completed owned `uploadId`. All transfer operations require reviewer-or-higher or an MCP-scoped service token. Status exposes neither storage keys nor provider IDs; another author or workflow receives 404.

Initialization saves a principal-scoped receipt and upload before calling storage. Each provider attempt has a distinct durable key and a short initialization lease. Retries recover committed parts by SHA-256 and recover ambiguous completion by inspecting the stored object. Repeated attachment uses the existing atomic workflow-version admission, upload consumption and mutation receipt. This does not promise exactly-once provider initialization: an R2 initialization response can be lost before its provider ID is known. Retained attempt bookkeeping enables recovery; unknown-ID R2 multipart data relies on the provider's configured incomplete-multipart lifecycle (seven days by default). Known IDs are aborted by cleanup.

Parts must arrive sequentially, match exact expected sizes and retain their first reserved hash. Finalization checks actual object size and MP4/WebM container structure through bounded reads. Local assembly streams files to a tracked temporary file and atomically renames it; neither local stdio nor server assembly creates a 500 MiB byte array or base64 envelope.

Staging expires after 24 hours. Existing cleanup claims expired rows before aborting provider attempts and deleting temporary objects; failures retain tombstones for retry. Consumed uploads retain canonical media and history; temporary local parts and orphan attempts remain eligible for bounded cleanup. No historical-media garbage collection is added.

The browser stores transfer identity and form metadata, never recording bytes, in local storage. Cancel stops the network request and preserves the draft. After reload, reselect the same local file to verify existing part hashes and resume. A lost successful attachment response reuses the original request ID and expected version. Start new transfer discards the browser's resume identity; abandoned server staging expires normally.

The new transfer, HTTP/MCP and browser self-checks join `pnpm test`. They cover real SQLite/filesystem and local D1/R2, owner and token boundaries, lost initialization/part/completion/attachment responses, checksum conflicts, cancellation, reload, cleanup races, retained history, playback and range delivery. A sparse 500 MiB file verifies 25 bounded client parts without retaining all payloads. Local D1/R2 proof is not hosted canary acceptance; no remote migration or deployment is performed.

For synthetic review, select unused application and HMR ports, then run:

```sh
QA_SUITE_DATA_DIR="$PWD/data/syn-1329-preview" PORT=3796 VITE_HMR_PORT=24796 BUGSPRAY_ENABLE_REPRO_EXECUTION=0 pnpm dev
pnpm exec tsx scripts/seed-catalog-video-transfer-preview.ts http://127.0.0.1:3796 "$PWD/data/syn-1329-preview"
```

The seed leaves a playable 26 MiB recording, a video-less workflow and a generated MP4 to select for another transfer. Use an ordinary password-free local preview and keep this database separate from all other worktrees.
