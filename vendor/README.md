# Shared UI package builds

These are distributions of the shared AgentFlow packages, not app-local component forks. Bug Spray imports their public React primitives and CSS tokens. The UI archive includes the companion draft changes so this app can restore server-backed table sorting before a registry release. GitHub Packages currently denies package reads for the available token.

| Archive | Source |
| --- | --- |
| `useagentflow-ui-1.4.10-host-controls-scroll-shadows-flush.tgz` | `esconsulting-io/agentflow-ui`, base commit `f08097e04d38999172652a15570456897d37acb3` plus the shared scroll-shadow changes from commits `eb1ba07bc8f259b1396d1db9758cf0d927cf61e9` and `38a1dec5e14bb350f665230844b0aa5e88a043c6` |
| `useagentflow-sdk-2.2.11.tgz` | `esconsulting-io/agentflow-typescript-sdk`, tag `v2.2.11`, commit `d3719b3ffa64158f797944c5db012bc707417364` |

Build the SDK with Node 24.15.0 and pnpm 10.32.1: `pnpm install --frozen-lockfile`, `pnpm build`, then `pnpm pack --out <archive>`. Build the UI with the same tool versions: `pnpm install --frozen-lockfile`, `pnpm run ci`, then `pnpm pack --out <archive>`. Its SDK development dependency can use the identical locally built SDK archive when registry access is unavailable. No source changes are needed for that dependency substitution.

For the scroll-shadow build, apply only `src/styles/modules/foundation.css`, `src/styles/modules/tokens.css`, and `scripts/design-token-audit.mjs` from `eb1ba07bc8f259b1396d1db9758cf0d927cf61e9`, then `src/react/chat/shared/styles/chat-shell.css` from `38a1dec5e14bb350f665230844b0aa5e88a043c6`, to the recorded base before building. The follow-up moves the vertical inset inside the scroll area so shadows meet the menu border. This keeps the existing host-controls behavior and SDK dependency while adopting the shared fix. The base corrects the previous provenance entry, which omitted the existing single sort-arrow fix in `f08097e`. Run the older base's checks with `TZ=UTC`, as its date-table tests assume UTC.

After the shared UI changes are published and package access is configured, replace both `file:vendor/...` dependencies with the published versions, regenerate the lockfile, and remove these archives. Make shared component changes in agentflow-ui and rebuild; do not modify these distributions directly.
