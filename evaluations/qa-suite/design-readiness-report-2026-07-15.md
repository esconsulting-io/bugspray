# Design Readiness Report

**Repository:** bugspray (`qa-suite`)
**Path:** `/home/pi/sn-worktrees/qa-suite-design-readiness-20260715`
**Evaluated:** 2026-07-15
**Overall Level:** Level 1 - Not Design-Ready

## Executive Summary

Bugspray has one coherent React/Tailwind UI, a clear single-system boundary, a small shared primitive file, passing repository checks, and a practical local render path. It remains Level 1 because only D2 is Met: semantic tokens are incomplete and unused, the shared primitives are neither comprehensive nor governed as a core catalog, component guidance is largely implicit, and no design-review or deterministic design-enforcement loop exists.

## Discovered UI Applications

| Application | Root Directory | Stack | Scoring Scope |
| --- | --- | --- | --- |
| Bugspray web UI | `apps/web` | React 19, React Router 7, Vite 7, Tailwind CSS 3 | Included |
| Local/API server | `apps/server` | Express, SQLite, TypeScript | Excluded - backend-only |
| Shared contracts | `apps/shared` | TypeScript schemas and helpers | Excluded - non-UI shared code |
| Repro runner | `apps/repro-runner` | Playwright/TypeScript worker | Excluded - backend automation |
| Cloudflare runtime | `cloudflare` | Worker, D1, R2, Queue, Container | Excluded - backend/deployment runtime |

The boundaries come from `AGENTS.md:5-7`, `vite.config.ts:5-16`, `package.json:22-48`, and direct inspection of all `apps/` roots. No second UI manifest, framework configuration, Storybook, or UI root was found.

## Metrics Evidence

Collector command:

`node /home/pi/sn/.cursor/evaluate-design-readiness-generic/evaluate-design-readiness-generic/scripts/collect-metrics.mjs apps/web`

The collector completed successfully against the sole UI app and reported 8 files, 7 source files, no token root, 13 hard-coded color matches (`src/index.css`: 9; `src/App.tsx`: 4), 26 pixel-value matches (`src/index.css`: 17; `src/App.tsx`: 9), no token references, 24 raw-control matches (`src/App.tsx`: 19; `src/components/ui.tsx`: 5), no discovered page files, no important design documents, and no design-enforcement signal. Its filename-based component census recognizes only `App.tsx`, so a direct source count supplements it: shared primitives are used frequently (`Button` 21, `Card` 13, `Input` 10, `EmptyState` 12), while application code also contains 15 raw `<button>`, 5 raw `<input>`, one `<select>`, one `<textarea>`, and one `<dialog>`.

Repository validators run during this evaluation:

- `pnpm test` exited 0. The web evidence self-check and all server, schema, upload, runner, API, access, and MCP self-checks passed.
- `pnpm build` exited 0. Both TypeScript checks passed and Vite built 1,662 modules; the emitted UI bundle was 313.56 kB JavaScript and 36.21 kB CSS before gzip.

Rendered inspection used a disposable local database (`QA_SUITE_DATA_DIR=/tmp/bugspray-design-readiness-20260715`) and a temporary server at `http://127.0.0.1:3741` from this worktree. A disposable finding enabled inspection of `/findings/:id`; Playwright rendered `/`, `/findings/:id`, `/settings`, and `/sessions` at 1440x900 and the first three at 390x844. All seven checks completed without document-level horizontal overflow. Desktop and mobile screenshots showed a consistent shell and readable cards, while also confirming the sparse Sessions route and the lack of a reusable page-header/archetype layer. These temporary screenshots and fixture data are evaluation evidence and are not committed.

## Tier 1 Criteria - Foundations

### D1: Design Token Foundation - Not Met
**Per-app scores:** Bugspray web UI - Not Met.
**Evidence:** `tailwind.config.ts:3-16` defines only five semantic colors. Direct search found no consumption of `border`, `background`, `foreground`, `muted`, or `muted-foreground` utilities in `apps/web/src`; the product instead uses palette utilities such as `slate-*`, `red-*`, and `emerald-*` throughout `apps/web/src/App.tsx` and `apps/web/src/components/ui.tsx`. `apps/web/src/index.css:9-50` and `apps/web/src/index.css:235-305` add raw colors and dimensions for body, scrollbars, status motion, and video controls. The collector found no token root or token references, 13 hard-coded colors, and 26 pixel values.
**Gaps:** No discoverable semantic spacing, typography, radius, elevation, scrollbar, or complete status token set exists; token roles are undocumented; raw-value debt is neither classified nor prevented from growing.

### D2: Design System Boundary Clarity - Met
**Per-app scores:** Bugspray web UI - Met.
**Evidence:** The sole UI has one declared stack and precedence: `AGENTS.md:34-42` directs agents to follow React/Tailwind patterns, reuse `apps/web/src/components`, and use Lucide before creating primitives. `apps/web/src/main.tsx:1-13` has one app root and no competing theme provider. `tailwind.config.ts:1-17`, `apps/web/src/components/ui.tsx:1-187`, and Lucide imports are the only system-level styling/component sources found. No secondary UI kit, theme root, or overlapping design system exists.

### D3: Shared Component Library - Partial
**Per-app scores:** Bugspray web UI - Partial.
**Evidence:** `apps/web/src/components/ui.tsx:5-187` provides `Button`, `Badge`, card parts, `Input`, `MenuSelect`, table parts, `Skeleton`, and `EmptyState`; `apps/web/src/App.tsx:48-50` imports and repeatedly consumes them. Direct counts found 21 `Button`, 13 `Card`, 10 `Input`, 4 `Table`, 2 `Skeleton`, and 12 `EmptyState` uses across the UI sources.
**Gaps:** Navigation, page/layout, dialog/overlay, textarea, switch, media control, and shared error/status surfaces are missing. Application code contains unclassified raw controls and local replacements, and no check prevents new forks.

### D4: Curated Core Catalog - Not Met
**Per-app scores:** Bugspray web UI - Not Met.
**Evidence:** `apps/web/src/components/ui.tsx` is a useful primitive module but has no catalog index, category model, stated core boundary, ownership, or deprecation map. It does not cover all core jobs, and free-form `className` overrides are part of nearly every API (`apps/web/src/components/ui.tsx:9-65`, `169-186`). `apps/web/src/App.tsx:1109-1193`, `1196-1610`, `2398-2649` locally define dialog, media controls, menus, filters, and status variations.
**Gaps:** Agents cannot consult a bounded catalog with one canonical component per action, form, feedback, layout/surface, overlay, media, and typography job; variants and state contracts are inconsistent and overlaps have no named replacements.

### D5: Component API Discoverability - Partial
**Per-app scores:** Bugspray web UI - Partial.
**Evidence:** TypeScript exposes native prop inheritance and the `Button` variant union in `apps/web/src/components/ui.tsx:9-27`; `MenuSelect` enumerates value, option, alignment, and accessibility props at `apps/web/src/components/ui.tsx:69-91`. Product-specific components also have typed props, for example `FindingVideo` (`apps/web/src/App.tsx:1196-1206`) and `StatusSelect` (`apps/web/src/App.tsx:2375-2395`).
**Gaps:** There are no generated docs, stories, focused examples, accessibility contracts, or component tests. Recurring treatments rely on arbitrary `className` strings and local maps such as `statusColor` (`apps/web/src/App.tsx:2492-2500`), so composition and supported styling require source/call-site archaeology.

### D6: Design Documentation Entry Point - Partial
**Evidence:** `AGENTS.md` is the canonical agent entry point and establishes source authority (`AGENTS.md:5-8`), commands (`AGENTS.md:26-32`), component precedence, and accessibility basics (`AGENTS.md:34-42`). `README.md:11-24` documents local rendering and `README.md:82-90` describes major findings/auth workflows.
**Gaps:** The entry point does not link to token definitions, a component catalog, layout/workflow patterns, design review rubrics, rendered-state fixtures, or design validators. Design guidance is limited to three implementation bullets and leaves most UI decisions implicit in `App.tsx`.

## Tier 2 Criteria - Enablers

### D7: Composite Component Pattern Adherence - Partial
**Per-app scores:** Bugspray web UI - Partial.
**Evidence:** `apps/web/src/components/mcp-setup-card.tsx:1-95` composes the shared card/button primitives, and `apps/web/src/App.tsx:48-50` consistently imports the shared module. However, `FalsePositiveDialog`, `FindingVideo`, `FindingActionsMenu`, and `TagFilter` locally implement core control, overlay, focus, surface, and positioning behavior (`apps/web/src/App.tsx:1109-1610`, `2398-2649`).
**Gaps:** There is no owned feature-area convention or anti-fork review/check. Composites mix shared primitives with locally recreated core visuals and free-form palette/spacing choices.

### D8: Layout Archetypes and Page-Level Adherence - Partial
**Per-app scores:** Bugspray web UI - Partial.
**Evidence:** `AuthenticatedApp` supplies one shared header and constrained main shell for all routes (`apps/web/src/App.tsx:112-145`). Rendering confirmed consistent cards, spacing, and body scroll at desktop/mobile widths. No layout archetype or page-header documentation exists, and the collector found no page files or likely layout primitives.

| Application | Sampled route/page | Shell/header/sections/surfaces/scroll findings | Verdict |
| --- | --- | --- | --- |
| Bugspray web UI | `/` - `Dashboard`, `apps/web/src/App.tsx:267-575` | Shared app shell; filter and table cards; no page title/header primitive; body owns page scroll and table owns horizontal overflow. | Adheres |
| Bugspray web UI | `/findings/:id` - `FindingPage`, `apps/web/src/App.tsx:577-1083` | Shared shell; raw `h1`; two-column responsive detail; cards for evidence, description, debug, and history; body scroll plus intentional sticky side-list scroll at XL. | Adheres |
| Bugspray web UI | `/settings` - `SettingsPage`, `apps/web/src/App.tsx:1844-2273` | Shared shell; card-led sections with no page-header primitive; body owns page scroll; responsive auth-profile grid. | Adheres |
| Bugspray web UI | `/sessions` - `SessionsPage`, `apps/web/src/App.tsx:2275-2277` | Shared shell but only a bare empty state, no heading/sections, and no navigation entry in `AppNavigation`. | Diverges |

**Gaps:** Route structure is implementation convention rather than an agent-readable contract; page header, section, scroll-owner, and responsive archetypes are undocumented, and the Sessions divergence is untracked.

### D9: Workflow and State Patterns - Not Met
**Per-app scores:** Bugspray web UI - Not Met.

#### Workflow coverage
| # | Pattern | Status | Source or product-specific reason |
| --- | --- | --- | --- |
| 1 | Create | Partial | Settings creates authentication profiles (`apps/web/src/App.tsx:1949-1969`, `2062-2104`), while findings are created through documented agent/API ingestion (`README.md:92-117`); no shared create-form ownership guidance exists. |
| 2 | Edit | Partial | Settings, finding status/authentication, and false-positive feedback are editable (`apps/web/src/App.tsx:733-777`, `1911-1936`); patterns and mutation-state ownership are undocumented. |
| 3 | Delete/destructive actions | Partial | Archive, profile removal, integration disconnect, and credential removal exist (`apps/web/src/App.tsx:375-383`, `1938-1947`, `1988-2002`); confirmations and aftermath are inconsistent and unguided. |
| 4 | Duplicate/clone | Not applicable | Bugspray ingests original external findings and has no record-clone workflow; `duplicate` is only a triage status (`apps/web/src/App.tsx:53-66`). |
| 5 | Save/cancel/discard | Partial | Settings has explicit save and feedback dialog has save/cancel (`apps/web/src/App.tsx:1130-1191`, `1926-1936`, `2258-2266`), but there is no dirty-state or unsaved-change contract. |
| 6 | Selection/bulk actions | Partial | `Run all tests` is a bulk operation without selection or per-item preflight (`apps/web/src/App.tsx:347-373`, `455-464`); no general bulk-action pattern exists. |
| 7 | Search/filter/sort | Partial | Inbox behavior is documented (`README.md:82-85`) and implemented (`apps/web/src/App.tsx:267-327`, `428-478`), but query/state/empty ownership is not durable design guidance. |
| 8 | Pagination/load more | Missing | The inbox exposes no pagination or load-more path; the implementation notes a 500-finding ceiling (`apps/web/src/App.tsx:347-354`). |
| 9 | Settings changes | Partial | Settings uses local draft state and a shared success string (`apps/web/src/App.tsx:1911-1936`, `2258-2266`), but save status, validation, and dirty-state behavior are not specified. |
| 10 | File upload/attachments | Partial | Agent/API artifact upload is documented (`README.md:92-117`) and artifacts are rendered/downloaded (`apps/web/src/App.tsx:700-710`, `1814-1841`); there is no human UI upload or reusable attachment pattern. |
| 11 | Collection management | Not applicable | The product has no user-managed collections or ordering model; findings are a single server-owned inbox. |
| 12 | Multi-step flows | Partial | Auth-profile creation, browser authentication, and validation form a documented multi-step flow (`README.md:86-90`; `apps/web/src/App.tsx:1949-2002`), but step, interruption, and recovery states are not a reusable pattern. |
| 13 | Import/export | Not applicable | Bugspray accepts structured finding ingestion and artifact downloads but has no end-user record import/export workflow (`README.md:92-117`). |
| 14 | Long-running operations | Partial | Repro start, polling, duration, stop, and outcome are implemented (`apps/web/src/App.tsx:673-684`, `743-768`, `917-930`), but no durable background-operation pattern defines ownership and recovery. |
| 15 | Transient feedback | Partial | Inline error/status banners and copy feedback exist (`apps/web/src/App.tsx:480-481`, `1854-1857`, `2265`; `apps/web/src/components/mcp-setup-card.tsx:14-27`), but there is no shared notification contract. |
| 16 | Undo/recovery | Missing | Archive/profile/integration removal have no undo; recovery guidance is absent after destructive or bulk actions. |
| 17 | Concurrent-edit conflicts | Missing | UI mutations have no version, stale-data warning, or conflict-resolution pattern; re-fetching is the only reconciliation behavior (`apps/web/src/App.tsx:733-741`). |

#### State coverage
| # | Pattern | Status | Source or product-specific reason |
| --- | --- | --- | --- |
| 1 | Loading | Partial | Session text, `Skeleton`, `aria-busy`, and running indicators exist (`apps/web/src/App.tsx:103-105`, `497`, `687-697`, `2004`), but loading levels and ownership are not documented or consistently surfaced. |
| 2 | Empty | Partial | `EmptyState` is shared and used for filtered, first-use, evidence, and history emptiness (`apps/web/src/components/ui.tsx:185-187`; `apps/web/src/App.tsx:559`, `979`, `1041-1043`), but no empty-state taxonomy exists. |
| 3 | Error/recovery | Partial | Fetch/mutation errors render inline banners (`apps/web/src/App.tsx:285-303`, `629-632`, `2013`); most expose no retry action or shared recovery pattern. |
| 4 | Validation | Partial | Native `required`, URL/number bounds, and explicit feedback validation exist (`apps/web/src/App.tsx:1135-1149`, `2040-2049`, `2062-2097`); no field-error component or form validation guidance exists. |
| 5 | Disabled/read-only | Partial | Disabled actions often include titles and accessible labels (`apps/web/src/App.tsx:455-464`, `891-930`, `2121-2149`), but the treatment is implemented per surface. |
| 6 | Permission/role gating | Partial | The login shell and single-admin/service-token boundary are documented (`README.md:44-63`; `apps/web/src/App.tsx:84-205`), but no reusable permission-denied or role-gated UI state exists. |
| 7 | Success/confirmation | Partial | Settings and bulk-run status use `role=status` (`apps/web/src/App.tsx:481`, `2265`), while other mutations rely on disappearance/reload; no shared confirmation pattern exists. |
| 8 | Responsive behavior | Partial | Tailwind breakpoints support detail, settings, tables, and evidence (`apps/web/src/App.tsx:855-1009`, `2062`, `2286-2323`); rendered checks at 390 and 1440 pixels passed without document overflow, but breakpoints/states are undocumented and not regression-tested. |
| 9 | Focus/keyboard/accessibility | Partial | `AGENTS.md:41` requires semantic controls, keyboard operation, names, and selectors; source includes focus-visible styling and keyboard row/video behavior (`apps/web/src/App.tsx:414-418`, `1281-1303`), but no automated accessibility check or comprehensive focus/state contract exists. |

**Evidence:** The inventories use the complete UI source, `README.md`, `AGENTS.md`, collector output, and rendered desktop/mobile checks. Shipped implementations demonstrate behavior but do not qualify as durable pattern guidance on their own.
**Gaps:** Applicable items remain Partial or Missing throughout, particularly pagination, undo/recovery, concurrent-edit handling, error recovery, and shared ownership of loading/validation/feedback states.

### D10: Source-Backed Exemplars and Anti-Patterns - Not Met
**Evidence:** No exemplar, anti-pattern, Storybook, design playbook, or maintained source-citation document was found. `README.md` documents product/API operations, and `AGENTS.md:34-42` states broad implementation preferences, but neither identifies UI source to repeat or replacements/user impact for anti-patterns.
**Gaps:** Agents have no maintained exemplars or anti-pattern catalog and must infer accepted UI patterns from current production code and git history.

### D11: Graded Review Rubric - Not Met
**Per-app scores:** Bugspray web UI - Not Met.
**Evidence:** No repository UI review skill, checklist, grading matrix, evidence standard, or output template was found. `AGENTS.md:41` supplies accessibility basics but no scope, scoring, or rendered-versus-source review procedure.
**Gaps:** UI review remains ad hoc and has no repeatable dimensions, evidence rules, score/pass criteria, or routed guidance.

## Tier 3 Criteria - Multipliers

### D12: Deterministic Enforcement - Not Met
**Per-app scores:** Bugspray web UI - Not Met.
**Evidence:** `pnpm test` and `pnpm build` both passed during this evaluation. `package.json:10-20` shows that the only web test is `apps/web/src/evidence-self-check.ts`, which checks artifact ordering/filtering (`apps/web/src/evidence-self-check.ts:1-43`); build performs type checks and Vite compilation. No lint, raw-token/control rule, accessibility test, component demo check, visual regression, catalog drift check, or baseline exists, and the collector reported no enforcement signal.
**Gaps:** Passing correctness/build checks do not deterministically enforce the design system or accessibility; compliance is manual.

### D13: Design Governance Loop - Not Met
**Evidence:** `AGENTS.md:18-24` defines general branch/review lifecycle, but no accepted design-rule index, owner, decision record, exception process, debt baseline, or promotion/rejection path exists. No design ADR, governance file, or design changelog was found.
**Gaps:** Design decisions remain embedded in source, commit history, and review context without a maintained status model.

### D14: Rendered-Evidence Affordances - Partial
**Per-app scores:** Bugspray web UI - Partial.
**Evidence:** `README.md:11-24` documents `pnpm dev` and the local URL; `package.json:22-38` includes Playwright, React, and Vite. During this evaluation, a disposable local server and fixture allowed Playwright to render every route at desktop and three routes at mobile widths, with no document-level horizontal overflow. `README.md:76-80` documents installing Chromium if absent.
**Gaps:** There is no component workbench, UI fixture/seed command, browser smoke suite, screenshot/visual regression workflow, or documented auth/test-data setup for inspecting all interaction and responsive states. Rendering is practical but depends on evaluator-discovered setup and covers no canonical state matrix.

## Score Summary

| # | Criterion | Score |
| --- | --- | --- |
| D1 | Design Token Foundation | Not Met |
| D2 | Design System Boundary Clarity | Met |
| D3 | Shared Component Library | Partial |
| D4 | Curated Core Catalog | Not Met |
| D5 | Component API Discoverability | Partial |
| D6 | Design Documentation Entry Point | Partial |
| D7 | Composite Component Pattern Adherence | Partial |
| D8 | Layout Archetypes and Page-Level Adherence | Partial |
| D9 | Workflow and State Patterns | Not Met |
| D10 | Source-Backed Exemplars and Anti-Patterns | Not Met |
| D11 | Graded Review Rubric | Not Met |
| D12 | Deterministic Enforcement | Not Met |
| D13 | Design Governance Loop | Not Met |
| D14 | Rendered-Evidence Affordances | Partial |

**Level Result:** Level 1 - Not Design-Ready
**Level Justification:** Only one of six foundations (D2) is Met. Level 2 requires at least four Met foundations, so the score matrix mechanically derives Level 1 regardless of later-tier scores.

## Prioritized Action Items

Target Level 2 - Design-Assisted by making at least three additional foundations Met.

1. **Establish and consume semantic UI tokens (D1)** - Extend the Tailwind/theme source to cover color/status, surface/elevation, spacing, typography, radius, shadow, and scrollbar roles; migrate visible raw/palette values; document allowed exceptions; and add a regression check.
2. **Turn `components/ui.tsx` into a bounded, typed core catalog (D3, D4, D5)** - Name one canonical component per current core job, add the missing overlay/form/layout/feedback jobs that the product already reimplements, document variants/states/accessibility, classify native exceptions, and prevent new raw-control forks.
3. **Create one canonical design entry point (D6)** - Link tokens, the core catalog, layout/workflow/state conventions, local render fixtures, review criteria, and validators from `AGENTS.md`, with explicit source precedence and no duplicated guidance.
