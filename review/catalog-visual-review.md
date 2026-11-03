# Catalog visual and functional review

Reviewed against the [approved Paper file](https://app.paper.design/file/01M6GCR348J80MVS050BGNSC82), both pages, including the finalized suite explainer and normalized sidebar/Search disclosure. JSX exports with node IDs disabled, computed styles, font metadata and vector paths supplied implementation values. Screenshots were used for verification only.

## Result and limits

### Follow-up: overview notice overlap

The user found a missed state after the initial review: without a configured repository binding, the disabled inventory notice overlapped the absolutely positioned learning link. The overview now keeps the link and its content in normal document flow, with a 15px gap. Existing configured-view reference positions remain unchanged. Browser checks cover no-scope disabled/configuration/provider notices, empty inventory, request failure and pending loading at 1440px and 390px, and verify the disabled-state explainer remains usable. Restoring the old positioning makes the overlap assertion fail. This suite browser check now runs through `pnpm test:catalog` and therefore the normal full test command.

The integrated supported Catalog screens have been clicked through in an actual browser by the integration and design coordinators. The independent clean-browser review found no remaining blocker in Products, areas, current/historical workflow navigation, editor, suite candidate/drawer or explainer. A final measured modal sweep identified and corrected the missing Move dialog Current location group in bbf3ed6. This report does not claim universal pixel parity.

SYN-1328 [PR390](https://github.com/SynclyUS/bugspray/pull/390) and SYN-1427 [PR391](https://github.com/SynclyUS/bugspray/pull/391) remain open and outside main. Video playback/attachment (21–22), resolved suite→workflow links and reverse workflow references (23) require those real interfaces. No unfinished backend implementation, dormant adapter, fake upload/resolution or execution claim was added.

## Measured desktop evidence

All reference captures use 1440×900, device scale1 and loaded fonts. Content varies only where real synthetic data differs from Paper examples. Screenshot-only read-only intercepts provide equivalent illustrative content for index and modal comparisons; they do not change application data or production UI.

| Surface | Paper / browser measurement |
|---|---|
| Shared shell | Sidebar224; topbar72; contentx272/w1120; Products navigationy156/h40, Test suitesy201 |
| Products | Headingx272/y123; columnsx272/y254/h46; rows112; source40px arrow slot with25px trailing space |
| Area, collapsed | Sectiony276/h62; columnsy338/h42; first rowy380/h76;650/170/260/40 lanes |
| Product workflow search | Headingy118; tabsy240; toolbary316/h40; scopey379; columnsy416/h42; rowsy458/h82 |
| Workflow reader | Headingx272/y116; behaviorx272/y292/w744; railx1080/y292/w312; expectedy420, prerequisitesy558, stepsy655 with equivalent text |
| New product / area | x450/y211/w540/h478;42px name input and108px description; name receives initial focus |
| New / edit workflow | x290/y60/w860/h780; native textareas and internal overflow preserve long drafts |
| Move workflow | Equivalent short contentx450/y237.5/w540/h425; explicit Current location, destination42px control, two-line immutable-history note; long/error content grows |
| Suite snapshots | Bindingy248/h62; helpy213/h20; columnsy433/h42; rowsy475/h78; footnotey762 for3rows |
| Candidate inventory | First declared suite rowy483/h92; reference metadata uses real scope and exact candidate |
| Declaration drawer | x816/y0/w624/h900 |
| Suite explainer | x380/y106/w680/h688 |

Equivalent-content New product crop comparison (540×478) produced mean absolute RGB-channel difference2.142/255;2.234% of pixels exceeded20 in at least one channel. The difference image concentrates around text/focus/native-control rasterization. This is evidence of remaining raster differences, not a zero-difference assertion. Native textarea resize handles are retained as a usability variation. System font rasterization/antialiasing and caret state can differ between Paper and browser captures.

## Intentional combined states

- Product Areas combines the approved expanded product tabs with the original area inventory and real updated/version/count metadata; the section sits lower than original02. The design coordinator explicitly accepted this combined state.
- Area Search is an approved disclosure in the original03 header. It is available to read-only users, opens for URL search/filter/pagination state, and retains the mounted input, unsaved search draft and URL filters when closed. Expanded search is an additive functional state.
- Include archived remains available. Real names, authors, timestamps, scope identities and counts replace illustrative Paper data. No sample IDs/counts are hardcoded in application components.
- Move's fixed425px Paper parent clips8px of redundant natural footer padding. The implementation preserves exact inner metrics and this visible footer crop while allowing long/error content to grow; interactive content remains reachable.

## Functional and accessibility evidence

The existing broad Catalog browser regression retains authoring validation, ambiguous-response nonce reuse, two-tab version conflicts and preserved drafts, immutable historical expectations, stable links after moves, ancestor inheritance, restore name collisions, literal Unicode/percent/underscore/apostrophe search, independent cursor pagination, URL reload/back/forward, loading/read error recovery and390px overflow checks. Selectors now follow the approved labels, table links, explicit tabs, scoped action menus and Search disclosure.

Focused integrated checks additionally verify exact dialog/drawer geometry; keyboard traps/Escape and focus return; exact manifest links and clipboard values; candidate freshness/read-only declarations;7 import/config/provider edge states; empty inventory; real product-name lookup; history paging and unrelated query-param retention. Legacy Findings, sessions, settings and the PR-run missing-state route were opened in the legacy shell. No real PR test execution was started.

## Evidence files and preview

Validation on frozen production source bbf3ed6:

| Check | Result |
|---|---|
| `pnpm build` | PASS; existing bundle-size advisory only |
| `pnpm duplicate:check` | PASS with `--no-suppress`; no exception marks |
| Integrated Catalog browser | PASS: authoring/history/lifecycle/search/paging/reload/error/narrow |
| Focused workflow, suites, and extended Move retry checks | PASS on the integrated preview / isolated harness |
| `pnpm test` | NON-GREEN: reached unchanged API self-check line1813; synthetic reproduction returned `inconclusive` instead of `reproduced` |
| Focused API diagnostic rerun | PASS, all original assertions unchanged; extra result logging only. Case1813 returned `reproduced`, runnerfinished, exitCode0, errornull, duration8.09s. Temporary diagnostic copy removed |
| Trailing access and MCP checks | PASS independently; these are after the API test in the full command |

The earlier baseline full suite passed. No server/shared/repro-runner implementation differs from origin/main; the isolated failing reproduction script sets its own static “Bug” HTML and never navigates Catalog. The final full-run failure did not reproduce in the focused run. Timing/environment sensitivity is an inference; the original inconclusive cause remains unconfirmed. The failed full invocation is retained rather than relabeled green. No assertion was weakened, and this pass is reviewable rather than declared merge-ready.

Local evidence root: `/Users/tobi/Documents/Code/syncly/survey-output/catalog-redesign-qa/`. `paper/` contains source exports/reference captures; `integrated/` contains representative route/modal/legacy/narrow screenshots and `measurements.json`; `workflow-final/`, `browsing-final/`, `suites-final/` and `regression/` contain focused behavior evidence. `06-dialog-diff.png` is the aligned reference difference. These artifacts contain synthetic content only.

Review server: `http://127.0.0.1:3764/products`, task worktree `/Users/tobi/Documents/Code/syncly/bugspray-catalog-integration`, branch `codex/catalog-integration`. Synthetic isolated SQLite/artifacts include products/areas, multi-version workflows, search/pagination, archived inheritance/name collisions, candidate inventories and local Findings media. Suite freshness is honestly unverified without provider credentials. Settings/provider mutations and execution are disabled through local preview mode; ordinary Catalog editing remains local.

Final head/PID, required check outcomes, PR link and independent review disposition are recorded in the final handoff. Final PR comprehension remains required by AGENTS.md; no gate was waived. No main merge, deployment, data migration or CI dispatch was performed.
