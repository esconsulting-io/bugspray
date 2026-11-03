# Catalog integration acceptance

Source: [approved Paper](https://app.paper.design/file/01M6GCR348J80MVS050BGNSC82), pages 01 and 02, extracted 2026-11-03. Initial upstream: a0227faa86e4859d2189e9b3e587b215cac3b0f4. Screens 00/10/11/14/20/23/24 include implementation guidance and state references; their annotations are not production UI.

## Shared contract

Foundation owns `catalog-ui` and App shell wiring. Catalog routes keep their existing URLs. Legacy Findings, PR runs, sessions, settings retain the legacy shell; one Catalog navigation item opens Products, with Products/Test suites and Back to Bugspray in the catalog shell. Breadcrumbs portal into the top bar. Local feature styles stay scoped.

Resolved Paper: system-ui, sans-serif; 1440×900; sidebar 224px (#FAFAFA, 1px #E4E4E7), normalized Products y156/Test suites y201/h40; header 72px; content lanes start x272 and end x1392 (48px gutters). Product headline 36/42px weight600, tracking -.045em; description15/23px #71717A. Product table header y254/h46, rows h112. Dialog default540/r14; workflow dialog860; declaration drawer624. JSX and computed styles, never screenshot estimates, determine remaining metrics.

## Screen and behavior matrix

| Paper | Route / surface | Required visual and functional acceptance | Owner |
|---|---|---|---|
| 01,15 | `/products`, `?includeArchived=true`, cursor | Fixed product lanes, real counts/timestamps; create capability; archived badge/restore; next/first page; no sample data hardcoded | Browsing |
| 02 | `/products/:productId` | Product heading, Areas/Workflows URL tabs; area rows; create/edit product/area; independent areaCursor | Browsing |
| 03 | `/products/:productId/areas/:areaId` | CatalogPage owns fetched area heading/breadcrumb/Edit area; AreaWorkflows owns section heading/Search disclosure/New workflow; WorkflowBrowser owns mounted filter/table; fixed scope; creation capability. Final approved disclosure opens for URL search state and retains drafts/params when closed | Workflow + Browsing |
| 12,16 | product/area search query, areaId, includeArchived, workflowCursor | Literal normalized search, URL restoration, scoped filtering, empty/clear/include-archived, pagination without losing unrelated params | Browsing |
| 04 | `/products/:productId/workflows/:workflowId` | Current expectations, rail history, stable IDs/reference copying, editable only by capabilities | Workflow |
| 05 | same plus `definitionId` | Exact immutable historical definition; URL/reload; no latest fallback; read-only historical expectations | Workflow |
| 06,07 | new/edit product and area dialogs | 540px form; required labels/errors; pending lock; nonce reuse after ambiguous response; conflict reload preserves draft; Escape/focus trap/return | Browsing |
| 08,09 | new/edit workflow dialogs | 860px form; required behavior/result; optional prerequisites/ordered steps; ordering/removal keyboard accessible; immutable saved history and draft conflict handling | Workflow |
| 13,14,24 | workflow move/archive/restore and entity archive/restore dialogs | Same-product destination only; stable workflow identity; restore rename collision; archived ancestry/capability restrictions; pending/replay/version conflict handling | Browsing |
| 10,24 | all loading/error/empty/read-only states | Skeleton/status, inline retry, unavailable exact historical references, visible labels, preserved drafts; no annotations/ticket notes | All |
| 17 | `/suite-inventory`, repository query | 180/275/385/240 lanes;78px rows; repository/candidate identity; stale/superseded/missing/invalid/provider states distinguish declarations from results | Suites |
| 18 | same plus candidate/pr/repository params | Exact candidate inventory,92px rows; freshness refresh/read errors, empty manifest; real declarations/counts | Suites |
| 19 | declaration drawer | 624px; actual manifest declaration, command/path/reference metadata; exact commit links, no execution claims; focus/Escape | Suites |
| 25 | suite learning surface | Final approved 680×688 dialog, exact named-groups definition, Product→Area→Workflow, admin repository/product binding, manifest workflow IDs across same-product areas, automatic per-PR-commit imports; import is no run/pass claim | Suites |
| 21,22 | current/exact historical video panel and attach dialog | Only real merged SYN-1328 interface; preview-local media; exact version attachment; no fake support | Workflow / upstream |
| 23 | suite→workflow resolution and reverse workflow references | Only real merged SYN-1427 interfaces; explicit missing/archived/unauthorized/unavailable; exact history never falls back | Suites + Workflow / upstream |
| 11 | legacy `/`, `/findings`, `/pr-runs/:id`, `/sessions`, `/settings` | Legacy shell smoke; Catalog entry; back navigation and existing deep links retained | Foundation + Integration |

## Evidence gate

- Desktop screenshots at1440×900, device scale1, fonts loaded; representative route and every major dialog/drawer. Compare same content to Paper, using overlays/diffs and measured boxes where practical. Antialiasing differences reported separately. No parity claim before evidence.
- Narrow viewport390×844: no document horizontal overflow; internal lanes may scroll; controls remain reachable. Check accessible names, focus/trap/return, Escape, keyboard controls.
- Existing catalog browser regressions cover nonce replay, ambiguous retries, concurrency, ancestry, restore collisions, literal search, exact history and preserved drafts. Existing API/role checks remain.
- Integrated required `pnpm test`, `pnpm build`, `pnpm duplicate:check`; investigate failures without weakening behavior. External execution, deployments, migrations, CI dispatch excluded.
- Exact final head preview in this worktree only, synthetic isolated data/artifacts, free port, anonymous settings200 + page200 + findings200; report PID/cwd/branch/head and seeded routes. Leave running.
- Review implementation, push task branch, ready review PR; final comprehension gate remains pending user participation. Never merge main or waive gate.

## Dependency ledger

Initial check: SYN-1328 PR390 and SYN-1427 PR391 remain OPEN, not in a0227fa. Do not cherry-pick unfinished backend feature branches. Recheck upstream before final integration and record any real dependency commits separately.

| Component | Dependency commits | Owned commits | Integration status |
|---|---|---|---|
| Foundation | a0227fa base | d082e1c,9e8ce47,411a5ae | e2f0dfa,9c2000a,aa9eae1 |
| Browsing | foundation + workflow for owner QA only | 281b43b,952c33a,55ec173,a40c004,b549b34,09ce2b1 | eaf4afe,5a9940d,5c5b838,d6d3d05,ca3b433,bbf3ed6 |
| Workflow | foundation + browsing for final owner QA only | 53f7cd4,764cc68,be8a618 | 1c21e06,8a4e8a2,40c7ad8 |
| Suites | foundation | d372036,10bb955 | 486f0cd,3b193fd |
| Integration / visual QA | above, shared foundation integrated once | fbb838f,a87c6d5,ea2f9b2,1f7a20a,7e11b90 | matrix, shared action/row contracts, preserved regression coverage, label correction, same-content visual fixtures; final evidence report follows |

Distinct authored feature commits were cherry-picked in dependency order; owner-local foundation and cross-feature QA cherry-picks were not duplicated. Additive main.tsx stylesheet conflicts retained all three feature imports. Workflow row overlaps retained both area-specific lanes and the shared trailing action slot.
