# Bugspray plugin

One install for Claude Code and Codex. It gives your agent Bugspray's two skills and connects the hosted Bugspray MCP server (`https://mcp.bugspray.io/mcp`):

- `build-with-blueprints`: find the published blueprint for a page and check the rendered page against it.
- `review-ui-before-push`: review a UI change against your project's design rules before pushing.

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

Copy both skill directories together into your agent's skills directory (`.agents/skills/` for Codex, `.claude/skills/` for Claude Code). `review-ui-before-push` links to `build-with-blueprints` and loads its probe helpers from its own directory, so a copy of one without the other breaks. A copy does not update itself; recopy both when they change.

## Maintaining

`pnpm test:ui-review` runs `scripts/plugin-package-self-check.ts`, which fails when the manifests or marketplaces disagree, a skill is not named after its directory, or a skill links to a file that is missing or outside the plugin. `claude plugin validate plugins/bugspray` checks the Claude Code manifest.
