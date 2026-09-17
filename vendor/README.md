# Shared UI package builds

These are distributions of the shared AgentFlow packages, not app-local component forks. Bug Spray imports their public React primitives and CSS tokens. The UI archive includes the companion draft changes so this app can restore server-backed table sorting before a registry release. GitHub Packages currently denies package reads for the available token.

| Archive | Source |
| --- | --- |
| `useagentflow-ui-1.4.10-host-controls.tgz` | `esconsulting-io/agentflow-ui`, commit `659b7d7d0639bc1897c737540bec84d3630bf663` |
| `useagentflow-sdk-2.2.11.tgz` | `esconsulting-io/agentflow-typescript-sdk`, tag `v2.2.11`, commit `d3719b3ffa64158f797944c5db012bc707417364` |

Build the SDK with Node 24.15.0 and pnpm 10.32.1: `pnpm install --frozen-lockfile`, `pnpm build`, then `pnpm pack --out <archive>`. Build the UI with the same tool versions: `pnpm install --frozen-lockfile`, `pnpm run ci`, then `pnpm pack --out <archive>`. Its SDK development dependency can use the identical locally built SDK archive when registry access is unavailable. No source changes are needed for that dependency substitution.

After the shared UI changes are published and package access is configured, replace both `file:vendor/...` dependencies with the published versions, regenerate the lockfile, and remove these archives. Make shared component changes in agentflow-ui and rebuild; do not modify these distributions directly.
