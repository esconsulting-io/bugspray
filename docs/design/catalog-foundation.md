# Catalog foundation contract

Source: [Paper catalog](https://app.paper.design/file/01M6GCR348J80MVS050BGNSC82), pages 01 and 02. Values extracted from clean JSX and computed styles on 2026-11-03. Screenshots are verification evidence, not value sources.

`apps/web/src/catalog-ui` exports catalog-local React components. `main.tsx` imports the stylesheet, keeping Node static-render checks compatible. App wraps the existing `/products` hierarchy and `/suite-inventory` route. No API or capability behavior changes.

| Shared value | Source value |
| --- | --- |
| Resolved text family | `system-ui, sans-serif` (Paper System Sans-Serif) |
| Technical text family | Geist Mono, bundled variable TTF with OFL license |
| Sidebar | 224px, background #FAFAFA, border #E4E4E7 |
| Top bar | 72px; horizontal padding 48px |
| Content | 46px 48px; x272 at1440px |
| Display heading | 36px/42px,600,-.045em |
| Primary button | 38px high,14px horizontal padding,radius7px,#18181B |
| Input | 42px high,14px/18px,radius7px; focus #315BEB and3px #315BEB18 |
| Dialog | 540px default, radius14px, border1px, shadow0 24px 80px #00000022 |
| Dialog header | 28px top/horizontal; title23px/28px,600,-.025em; description14px/22px,gap9px |
| Dialog body/footer | body26px28px22px; footer16px28px,#FAFAFA |
| Sheet | 624px,full viewport height,right edge,border-left1px |

Page owners supply heading spacing, fixed table lanes, dialog width/height overrides and content. `CatalogBreadcrumbs({items,trailing})` portals into the shared top bar. Dialog props extend AFModal with `width`; `CatalogModal` aliases `CatalogDialog`. `CatalogSheet` uses the same API. Existing AF modal provides focus trapping, focus return, Escape and overlay handling.

Reference map: Products01, areas02, workflows03, reader/history04–05, dialogs06–09, states10, shared entry11, search12, move13, lifecycle14–16, suites17–20, videos21–22, links23, edge register24. Suite learning25 is maintained by the design/suite owners.

The original Products sidebar label is absolutely positioned, producing a14px navigation offset relative to expanded screen12's normal-flow label. The initial foundation uses screen12's resolved layout; integration must assess this source inconsistency explicitly.

Foundation verification: 1440×900 sidebar x0/w224/h900, topbar x224/w1216/h72; normal-flow nav x16/y170/w191/h40. Sheet x816/y0/w624/h900. Dialog controls have a single border with input42px and textarea108px. Native AF field wrappers are reset without changing legacy fields. One modal exists after portal initialization; forward/reverse Tab cycles remain trapped. At390px dialog width342px with24px viewport gutters.

All previews use synthetic local fixtures. Foundation alone retains existing page bodies; cross-screen parity is assessed by integration after feature owners' commits.
