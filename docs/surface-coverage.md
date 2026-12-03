# Workflow coverage operations

Hosted coverage is scoped to an authentication profile and its application origin. A preview URL must
match that profile's existing preview-origin allowlist. Use `get_surface_coverage` to reuse stable
`workflowKey` values and read balanced `coverage_gap` and `recheck` targets. Update `workflowLabel`
without changing the key when only the wording changes.
Use `routePrefix` or a short literal `query` over workflow labels/keys to locate existing identities
outside the default recommendation window. Filtered counts describe that view; the 5,000-surface cap
always applies to the entire profile/origin.

## Operator switch

Set a tenant manifest's optional `surfaceCoverageEnabled` to `false` to disable the map on that
deployment. It defaults to `true` and renders `BUGSPRAY_ENABLE_SURFACE_COVERAGE` as `0` or `1`.
The hosted server then omits the three coverage tools, map guidance and automatic coverage fetches
from reporting-guide responses, including scoped requests and fallback guides. Coverage API reads,
writes and deletes return `404` while disabled, so stale clients cannot keep using the map.
Browser discovery, findings and validation remain available. No stored coverage or follow-ups are
deleted; re-enabling restores the existing map. Use the reviewed tenant release path to change the
setting; never edit the database or hide coverage through prompt instructions as a substitute.

## Outstanding follow-ups

Each read also returns `followUps` and `followUpCount` for the entire profile/origin, independently of
`routePrefix` and `query`. Restoration obligations come before investigations, then oldest follow-up
updates first. Use `followUpOwner` to select a responsible person or stable automation ID. Matching
follow-ups lead `nextTargets` with reason `follow_up`, using at most half its slots so routine gaps and
rechecks retain a turn. Always inspect `followUps` before choosing a new area.

Use an entry's optional `followUp` to retain `kind` (`restoration` or `investigation`), `owner`, `status`
(`open`, `blocked`, or `resolved`), and a concrete `nextStep`. A blocked item also requires `blocker`.
Address authorized restorations first and advance an actionable owned investigation before routine
rotation. If blocked, record the missing dependency and the next check; do not repeatedly spend the
whole sweep retrying it. A follow-up never grants permission to change shared data or expand PR scope.

Omitting `followUp` preserves it, even when a later checkpoint reports healthy coverage. Explicit
resolution requires `depth: verified`, a healthy or finding outcome, and a `resolution` describing the
verified restoration, published finding, or evidence-based dismissal. Keep unresolved items in the run
handoff with the responsible person or automation and next action. Older free-text obligations remain
in their notes; agents should register them explicitly after checking the current state, without
guessing their status from old wording.

Restoration closure specifically requires a verified healthy restored state; publishing a finding does
not restore changed data. An unresolved restoration cannot be downgraded to an investigation to close it.

Pass `expectedVersion: 0` to create a follow-up, or the returned `followUp.version` when changing one.
Updates use an atomic version check and reject older browser evidence. A `follow_up_conflict` includes
`currentVersion`; reread the current workflow before deciding how to retry. A conflict rejects only that
entry, and other valid entries still save. One workflow can appear only once in a checkpoint batch that
changes its follow-up. `forget_surface_coverage` rejects unresolved follow-ups so cleanup cannot silently
disappear. Migration `0069_surface_follow_ups.sql` preserves existing coverage; apply it before deploying
the updated MCP/API contract.

Checkpoint each completed workflow with `record_surface_coverage`. Writes inherit a started discovery
session's pinned origin and last browser-action time. The current record preserves `lastVerifiedAt`
when a later attempt only observes or exercises the workflow. Coverage is self-reported evidence about
known workflows; it is not an exhaustive application inventory or a per-run audit log.

Previously verified workflows stay in the recheck group after shallow visits and retain their original
verification-based priority. Blocked or inconclusive rechecks rotate by their failed attempt time to
give other known workflows a turn, without pretending that verification occurred.

Each profile/origin retains up to 5,000 surfaces. Raising the runtime limit from 500 preserves existing
coverage without a migration or deleting evidence. Existing surfaces remain writable at capacity. New
entries that cannot fit appear in `rejected`, alongside the count of entries that were recorded.
`forget_surface_coverage` removes explicitly selected obsolete QA metadata in the same scope; do not
use it to silently evict useful coverage.

## Converting the earlier ledger

Apply `0042_surface_coverage_state.sql` before conversion or deploying code that reads the new table.
Stop the earlier ledger's writers during conversion. Keep the old `surface_coverage` table for rollback;
the new runtime reads only `surface_coverage_state`.

The utility normalizes record routes, collapses equivalent workflow labels, and preserves the latest
attempt separately from the last verified assertion. It checks every scope before writing and refuses
ambiguous or over-capacity imports. Rerunning an import preserves newer current-state evidence.

Run a local dry run with an explicitly selected config and isolated state:

```sh
pnpm exec tsx scripts/import-surface-coverage.ts --config /path/to/qa/wrangler.json --state /path/to/qa/state
```

Append `--apply` only after reviewing the dry-run counts. Local state must belong to a disposable QA
stack. For a shared database, use the intended tenant's config with the `DB` binding explicitly marked
`remote: true`, and pass `--remote` instead of `--state`. Obtain approval for that exact tenant/config
and full command before any shared `--remote --apply` run. The tool does not delete the source ledger.

If capacity changes during application, the utility fails explicitly. Retain the source, stop writers,
resolve capacity, and rerun; already imported identities do not multiply.

## Local verification

```sh
pnpm exec tsx apps/server/src/surface-coverage-self-check.ts
pnpm exec tsx apps/server/src/surface-follow-up-self-check.ts
pnpm exec tsx apps/server/src/surface-coverage-d1-self-check.ts
```

The first checks isolation, stable identity, stale retries, preserved verification time, capacity,
forgetting, MCP contracts, and legacy conversion. The second uses Cloudflare's persistent local D1
runtime to check two-session MCP rotation, simultaneous capacity admissions, independent acceptance,
and persistence after restarting the runtime. Both use isolated fixtures and leave shared data alone.

Updating `docs/cloud-agent-instructions.md` does not activate an external scheduled automation.
Refresh the actual scheduled prompt only when authorized, then observe a real run before claiming
scheduled-sweep activation.
