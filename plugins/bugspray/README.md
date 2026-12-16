# Bugspray plugin

One install for Claude Code and Codex gives your agent three UI skills and connects the hosted Bugspray MCP server (`https://mcp.bugspray.io/mcp`).

- `build-with-blueprints`: find the published blueprint for a page and check the rendered page against it. For a collection and detail panel, the local lookup shows the installed Acorn Vue catalog's proposed composition for each requested region before examples and task matches. The agent resolves the conditions against the brief and records, then states its choices before coding. No app map is needed.
- `review-ui-before-push`: review a UI change against your project's design rules before pushing.
- `create-ui-consistency` helps turn a UI issue into a shared pattern or a reliable check that catches it next time.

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

Copy the three skill directories together into your agent's skills directory (`.agents/skills/` for Codex, `.claude/skills/` for Claude Code). `create-ui-consistency` links to the other two skills. `review-ui-before-push` links to `build-with-blueprints` and loads its probe helpers from its own directory. Recopy the directories when the skills change.

## Maintaining

`pnpm test:ui-review` runs `scripts/plugin-package-self-check.ts`, which fails when the manifests or marketplaces disagree, a skill is not named after its directory, or a skill links to a file that is missing or outside the plugin. `claude plugin validate plugins/bugspray` checks the Claude Code manifest.
