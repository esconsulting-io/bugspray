# Shared UI package builds

These are distributions of the shared AgentFlow packages, not app-local component forks. Bug Spray imports their public React primitives and CSS tokens. The UI archive includes the companion draft changes so this app can restore server-backed table sorting before a registry release. GitHub Packages currently denies package reads for the available token.

| Archive | Source |
| --- | --- |
| `useagentflow-ui-1.4.10-host-controls-visible-scrollbars.tgz` | `esconsulting-io/agentflow-ui`, base commit `f08097e04d38999172652a15570456897d37acb3` plus the shared visible-scrollbar implementation in `bc18e91fe0e661b14ea1ad6019f31c16a1b0caf1` |
| `useagentflow-sdk-2.2.11.tgz` | `esconsulting-io/agentflow-typescript-sdk`, tag `v2.2.11`, commit `d3719b3ffa64158f797944c5db012bc707417364` |

Build the SDK with Node 24.15.0 and pnpm 10.32.1: `pnpm install --frozen-lockfile`, `pnpm build`, then `pnpm pack --out <archive>`. Build the UI with the same tool versions: `pnpm install --frozen-lockfile`, `pnpm run ci`, then `pnpm pack --out <archive>`. Its SDK development dependency can use the identical locally built SDK archive when registry access is unavailable. No source changes are needed for that dependency substitution.

For the scrollbar build, backport the net changes between `ccfad23` and `bc18e91` in `src/styles/modules/foundation.css`, `src/styles/modules/tokens.css`, `scripts/design-token-audit.mjs`, `src/react/chat/shared/styles/chat-shell.css`, and `src/react/designPrimitives/AFDropdown/AFDropdown.tsx`, plus the consumer styling guidance and dropdown tests. The scrollbar variant owns its tokens and styling centrally; dropdowns use it by default. This preserves the existing host-controls behavior, declarations, and SDK dependency. The only JavaScript behavior change is the dropdown's visible-scrollbar class; generated chunk filenames change with their content hashes. Run the older base's checks with `TZ=UTC`, as its date-table tests assume UTC.

## Acorn AI UI

The new view under `/next` uses the framework-neutral Acorn AI UI elements. Its three coordinated archives are unmodified builds of `esconsulting-io/agentflow-ui-neutral` at commit `99be189b9d97a323785cf5e9b290195355348856`, where every package is version 0.84.0.

| Archive | Package |
| --- | --- |
| `esconsulting-io-acorn-ui-core-0.84.0.tgz` | `@esconsulting-io/acorn-ui-core` |
| `esconsulting-io-acorn-ui-tokens-0.84.0.tgz` | `@esconsulting-io/acorn-ui-tokens` |
| `esconsulting-io-acorn-ui-elements-0.84.0.tgz` | `@esconsulting-io/acorn-ui-elements` |

Build them with Node 22.19.0 and pnpm 10.32.1: `pnpm install --frozen-lockfile`, `pnpm build` at the repository root, then `pnpm pack` in each of `packages/core`, `packages/tokens` and `packages/elements`. The Elements archive pins Core and Tokens by version, so `pnpm-workspace.yaml` overrides those two names to the archives above. When GitHub Packages access is available, install the published `0.84.0` set with exact pins, remove the overrides and these archives, and regenerate the lockfile.

After the shared UI changes are published and package access is configured, replace both `file:vendor/...` dependencies with the published versions, regenerate the lockfile, and remove these archives. Make shared component changes in agentflow-ui and rebuild; do not modify these distributions directly.
