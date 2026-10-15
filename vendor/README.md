# Shared UI package builds

These are distributions of the shared AgentFlow packages, not app-local component forks. Bug Spray imports their public React primitives and CSS tokens. The UI archive backports shared dropdown shadows and partial rows onto the existing host-controls build, without adopting unrelated library changes. GitHub Packages currently denies package reads for the available token.

| Archive | Source |
| --- | --- |
| `useagentflow-ui-1.4.10-host-controls-shared-dropdown-scroll.tgz` | `esconsulting-io/agentflow-ui`, base `f08097e04d38999172652a15570456897d37acb3` plus the shared dropdown changes in `2f53a7b2d7f6a1b4170d33f7d7bf30752fbc453b` (https://github.com/esconsulting-io/agentflow-ui/pull/298), including the scroll-position correction from https://github.com/esconsulting-io/agentflow-ui/pull/304 |
| `useagentflow-sdk-2.2.11.tgz` | `esconsulting-io/agentflow-typescript-sdk`, tag `v2.2.11`, commit `d3719b3ffa64158f797944c5db012bc707417364` |

Build the SDK with Node 24.15.0 and pnpm 10.32.1: `pnpm install --frozen-lockfile`, `pnpm build`, then `pnpm pack --out <archive>`. Build the UI with the same tool versions: `pnpm install --frozen-lockfile`, `pnpm run ci`, then `pnpm pack --out <archive>`. Its SDK development dependency can use the identical locally built SDK archive when registry access is unavailable. No source changes are needed for that dependency substitution.

For the shared dropdown build, apply the focused diff from library main `241d34b87f9620515e7c01fdc0aecb3602883f2d` to `2f53a7b2d7f6a1b4170d33f7d7bf30752fbc453b` onto the pinned base: the dropdown hook and its public exports/catalog, `AFDropdown`, shared scroll styles/tokens, consumer guidance, and regression tests. Carry the three-line scroll-position correction from PR 304 as well. Keep the pinned package version, host controls, SDK peer contract, and all other package dependencies unchanged. The new React hook is also consumed directly by Bug Spray's native tag filters. Generated bundle chunk filenames change with content hashes. Run the older base's checks with `TZ=UTC`, as its date-table tests assume UTC.

After the shared UI changes are published and package access is configured, replace both `file:vendor/...` dependencies with the published versions, regenerate the lockfile, and remove these archives. Make shared component changes in agentflow-ui and rebuild; do not modify these distributions directly.
