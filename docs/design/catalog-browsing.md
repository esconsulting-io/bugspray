# Catalog browsing redesign

Implemented against [the approved Paper file](https://app.paper.design/file/01M6GCR348J80MVS050BGNSC82), using both page inventories and clean JSX/computed styles for screens 01–03, 06–07 and 12–16. Designs use resolved `system-ui, sans-serif`; all relevant artwork is inline vector markup, with no raster fill dependency. Shared primitives and font assets belong to the foundation branch.

## Geometry verified in a real browser

At 1440 × 900, the Products heading begins at (272, 123), with its list heading at y=254 (46px) and product rows at y=300 (112px). Product-wide Workflows heading begins at (272, 118), height78; tabs y=240/48px; search y=316/40px; scope y=379/16px; columns y=416/42px; rows y=458/82px. Both product and area forms measure (450, 211), 540 × 478, including the source's trailing16px white space below the natural footer. Form fields use the source's42px input and108px textarea, with focus initially on the name.

The collapsed Area view matches source03 columns y=338/42px and rows y=380/76px, using lanes650/170/260/40 and real author metadata. The workflow owner supplies the approved Search disclosure and section positioning, while this branch supplies the optional `toolbarVisible` and `toolbarId` browser props. Hiding a toolbar retains the form node, its draft and all URL state.

## Behavior preserved

No API or storage contracts change. Product/area creation and editing retain schema validation, mutation replay keys, field errors, version reconciliation and saved drafts. Workflow search remains literal and URL-backed; query-only historical links open Workflows. Explicit tabs preserve query, area, archive and independent cursor parameters. Clearing product search retains the workflow view. Actions retain capability checks, stable IDs/direct URLs, same-product moves, ancestor archival behavior, restore-name collision feedback and immutable historical definitions.

Copy link uses the public URL returned by the server and provides accessible success/failure feedback. Sample names/counts/versions/actors are never application constants.

## Verification and limits

- `pnpm install --frozen-lockfile`, TypeScript and production build passed.
- Local SQLite search, lifecycle and ancestor checks passed.
- `CATALOG_BROWSER_BASE=http://127.0.0.1:<owned-port> pnpm exec tsx apps/web/src/catalog-browsing-design-browser-check.ts` passed against an isolated, credential-free synthetic preview. It checks preserved conflict drafts, name focus, literal special-character search, query-only clearing, tab/filter preservation, reloads, stable moves, archive/restore collisions and390px overflow.
- The integration coordinator owns the existing broad presentation/browser regression updates and consolidated review gates. Earlier assertions for legacy cards, generic Name/Save product labels and plural1-workflow statuses require their intentional redesign adaptation; no gate is waived.
- The combined Product Areas view intentionally retains the expanded screen12 tabs together with screen02's real metadata/list. This combined state appears lower than original02; the design coordinator approved that variation.
- Visual review: spacing, system typography, neutral contrast, fixed lanes and viewport fit were checked in captured browser screenshots. Inline area/workflow/link glyphs reuse the extracted vector paths; Products arrows retain the source's40px slot with25px trailing whitespace. Repeated rows follow the approved source rhythm.
- Paper's normalized sidebar is consumed from the foundation followup. Synthetic data, record sorting and actor identities differ from illustrative Paper content. Matching the measured geometry does not claim full pixel parity across all live data/states.
- All validation is local. No hosted test execution, migration, deployment, main merge or manual CI dispatch occurred.
