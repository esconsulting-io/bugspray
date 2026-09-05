# Adopt `@useagentflow/ui` primitives in the Bugspray web app

Status: in progress
Branch: `feat/agentflow-ui-primitives`

## Goal

Make Bugspray, AgentFlow, and Syncly share one visual language by consuming the
governed AgentFlow design system (`@useagentflow/ui`, repo
`esconsulting-io/agentflow-ui`) instead of Bugspray-local UI primitives.

`agentflow-ui` is the canonical owner: `design-system/agent-readiness.json` defines
26 canonical component "jobs", layout archetypes, workflow/state patterns, and a
graded review rubric, enforced by `pnpm run tokens:check` and
`pnpm run design-readiness:check`. Bugspray is a host; it should not re-derive
these visuals locally.

## Scope of this pass (pass 1: primitives swap)

Replace `apps/web/src/components/ui.tsx` internals and every call site with
AgentFlow primitives, import `@useagentflow/ui/styles.css` once, and let
`--afui-*` tokens own color/spacing/typography. App structure and routing in
`App.tsx` are intentionally left alone.

### Component mapping

| Bugspray local (uses on `main`) | AgentFlow canonical | Entrypoint |
| --- | --- | --- |
| `Button` (56) | `AFButton` | `@useagentflow/ui/react/primitives` |
| `Badge` (26) | `AFPill` | `react/primitives` |
| `Card` / `CardHeader` / `CardTitle` / `CardContent` (80) | `AFCard` family | `react/primitives` |
| `Input` (17) | `AFTextInput` | `react/primitives` |
| `MenuSelect` + `MenuChevron` (11) | `AFDropdown` | `react/primitives` |
| `Table` / `Th` / `Td` (68) | `AFDataTable` / `AFDataTableCell` | `react/table` |
| `Skeleton` (6) | `AFDataTableSkeleton` only covers table shape — see gaps | `react/table` |
| `EmptyState` (12) | `AFEmpty` family | `react/primitives` |
| `Metric` | `AFMetricTile` | `react/primitives` |

Raw native controls also in scope: `<button>` (23), `<input>` (11), `<select>` (9),
`<textarea>` (2), `<dialog>` (1). The design core permits a native control only when
it is recorded in `agentflow-ui`'s `design-system/native-control-baseline.json`, so
each of these either becomes an `AF*` component or gets an explicit baseline entry.

### Expected upstream additions to `agentflow-ui`

Only add upstream when no canonical `job` covers the need, following that repo's
governance loop (registry entry + validator + rendered evidence, not just a component):

- A generic content skeleton/loading placeholder. Today only `AFDataTableSkeleton`
  and chat-specific skeletons exist; Bugspray uses non-table skeletons.

Confirm each gap against `agentFlowDesignCoreCatalog` before writing a new component.

## Deferred options (deliberately not in pass 1)

Recorded so they stay live choices rather than being forgotten:

1. **Layout archetypes.** Restructure `App.tsx` surfaces onto `AFMasterDetailLayout`,
   `AFStickyHeaderLayout`, and `AFAdminTabs`, and move scroll ownership to
   `afui-scroll-area`. The registry requires naming an archetype for every
   page-equivalent surface, so Bugspray is only partially conformant after pass 1.
   Large diff against a 4.8k-line `App.tsx`; wants its own PR.
2. **Retire Tailwind.** Remove Tailwind/`slate-*` utility styling from the web app so
   `--afui-*` tokens are the single design source. Biggest blast radius; only worth
   doing once passes 1 and 2 prove token coverage is sufficient.

Also deferred: `snc-spa` (Syncly) adoption via `@useagentflow/ui/vue` custom-element
wrappers. Syncly has its own `S*` shared component library and reuse rules, so that
is a separate scoping exercise, not a follow-on commit.

## Prerequisite

`@useagentflow/ui` publishes to GitHub Packages under the `@useagentflow` scope.
Installing it requires a token with `read:packages`; a `repo`-scoped token returns
`403 token does not match expected scopes`. Bugspray needs an `.npmrc` in the same
shape Syncly's `snc-spa` uses for `@synclyus`, reading the token from the
environment rather than committing it.
