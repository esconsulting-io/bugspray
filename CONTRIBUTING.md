# Contributing

Read [AGENTS.md](AGENTS.md) for repository workflow and [CONCEPTS.md](CONCEPTS.md) for terminology. Discuss substantial changes with the repository maintainers through an existing private project channel or the [organization contact](https://github.com/esconsulting-io). GitHub Issues are currently disabled. Do not send credentials or customer evidence with a proposal. Bugspray's feedback MCP is for consumers, not work on this repository.

Use a task branch in a separate worktree and preserve unrelated work. Before editing, run:

```sh
git rev-parse --show-toplevel
git status --short --branch
git worktree list
git branch --show-current
pnpm install --frozen-lockfile
```

Use the [quickstart](README.md#local-quickstart) for runtime requirements. Keep each worktree's database and artifacts separate with `QA_SUITE_DATA_DIR`; never copy customer data into fixtures. Keep shared contracts in `apps/shared`, HTTP/persistence in `apps/server`, UI in `apps/web`, and use the existing AgentFlow components. Do not modify vendored package distributions.

## Checks and review

```sh
pnpm exec playwright install chromium
pnpm build
pnpm test
pnpm duplicate:check
```

The full test command includes browser and local D1 checks; Chromium and platform dependencies must be available. Some recording paths also require `ffmpeg` and Xvfb. Focused commands such as `pnpm test:catalog`, `pnpm test:registry` and `pnpm test:ci-contract` are useful during development; explain any unrun required checks. For documentation-only changes, verify relative links and exercise changed local instructions against isolated data; no runtime review preview is required.

A PR should explain the resulting behavior, relevant checks and limitations. Include synthetic evidence for UI changes. AGENTS.md requires an exact-head, credential-free local review preview for implementation changes, with its URL, process and isolated-data details. Do not deploy, migrate live data or change provider settings as part of routine contribution validation. Keep commits focused, with an imperative title and a body explaining the change and validation.

## Publication and rights

Project licensing and AgentFlow package redistribution require separate owner decisions. Do not assume permission to redistribute this checkout, contribute code you cannot authorize, or add a license on a maintainer's behalf. Do not commit secrets, local data, provider exports, customer manifests or screenshots containing private information. Follow the [publication checklist](docs/releases.md) for a proposed public export.
