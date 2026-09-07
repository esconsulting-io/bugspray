# Shared UI package builds

These are distributions of the shared AgentFlow packages, not app-local component forks. Bug Spray imports their public React primitives and CSS tokens. This preview uses the unmodified AgentFlow UI 1.4.10 release. It contains no companion draft changes or new shared components. GitHub Packages currently denies package reads for the available token.

| Archive | Source |
| --- | --- |
| `useagentflow-ui-1.4.10.tgz` | `esconsulting-io/agentflow-ui`, commit `6b841b0572181f14b458066e7a5d422e1d4ccdcd` |
| `useagentflow-sdk-2.2.11.tgz` | `esconsulting-io/agentflow-typescript-sdk`, tag `v2.2.11`, commit `d3719b3ffa64158f797944c5db012bc707417364` |

Build the SDK with Node 24.15.0 and pnpm 10.32.1: `pnpm install --frozen-lockfile`, `pnpm build`, then `pnpm pack --out <archive>`. Build the UI with the same tool versions: `pnpm install --frozen-lockfile`, `pnpm run ci`, then `pnpm pack --out <archive>`. Its SDK development dependency can use the identical locally built SDK archive when registry access is unavailable. No source changes are needed for that dependency substitution.

After package access is configured, replace both `file:vendor/...` dependencies with the published versions, regenerate the lockfile, and remove these archives. Missing shared components and capabilities are deferred for human review. Do not add them to agentflow-ui or introduce replacement primitives in Bugspray for this preview. Compose the existing public components; do not modify these distributions.
