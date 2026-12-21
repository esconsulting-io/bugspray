# Bugspray plugin

One install for Claude Code and Codex gives your agent six UI skills and connects the hosted Bugspray MCP server (`https://mcp.bugspray.io/mcp`).

For a new app, ask **“Set up Checkout with Acorn and its own design rules.”** The [setup-acorn-project skill](skills/setup-acorn-project/SKILL.md) connects the shared rules, a separate set for the app and Acorn change detection. It verifies and writes the project link. The workspace needs a populated `acorn-ui` set and an admin to create projects.

- `build-with-blueprints`: find the published blueprint for a page and check the rendered page against it.
- `review-ui-before-push`: review a UI change against your project's design rules before pushing.
- [`generate-domain-map`](skills/generate-domain-map/SKILL.md): build or update the app-owned domain map that ranks each object's fields and decides table columns, badges and panel Details.
- `create-ui-consistency` helps turn a UI issue into a shared pattern or a reliable check that catches it next time.
- [`preflight-before-push`](skills/preflight-before-push/SKILL.md) requires an explicit pilot request per push plus `enabled: true` in the default branch’s `.bugspray/preflight.json`. Only full runs submit receipts through Bugspray MCP. The bundled Node.js mapper supports AgentFlow v1 results and requires Git with `merge-tree --write-tree`.

## Install

The marketplace lives in this repository, so installing needs read access to `esconsulting-io/bugspray` through your usual GitHub sign-in (`gh auth login` or an SSH key).

Claude Code:

```text
/plugin marketplace add esconsulting-io/bugspray
/plugin install bugspray@bugspray
```

Codex:

```bash
codex plugin marketplace add esconsulting-io/bugspray --sparse .agents --sparse plugins/bugspray
codex plugin add bugspray@bugspray
```

Then sign in to the MCP server when your agent asks, and commit a project link (`.bugspray/ui-review.json`) in each repository you review; see [Connect your AI agent](../../docs-site/guides/ai-agents.mdx#connect-your-repo-to-ui-review).

## Updates

Claude Code tracks this plugin by commit: `/plugin marketplace update bugspray` picks up the latest `main`, or turn on auto-update for the marketplace in `/plugin`. Codex caches the plugin by version: run `codex plugin marketplace upgrade bugspray`, and Bugspray maintainers bump `version` in `.codex-plugin/plugin.json` whenever the skills change.

## Without the plugin

Copy all six skill directories together into your agent's skills directory (`.agents/skills/` for Codex, `.claude/skills/` for Claude Code). `create-ui-consistency` links to the other two UI skills, and `generate-domain-map` links to `review-ui-before-push` and `create-ui-consistency`. `review-ui-before-push` links to `build-with-blueprints` and loads its probe helpers from its own directory. Recopy the directories when the skills change.

## Maintaining

`pnpm test:ui-review` runs `scripts/plugin-package-self-check.ts`, which fails when the manifests or marketplaces disagree, a skill is not named after its directory, or a skill links to a file that is missing or outside the plugin. `claude plugin validate plugins/bugspray` checks the Claude Code manifest.
