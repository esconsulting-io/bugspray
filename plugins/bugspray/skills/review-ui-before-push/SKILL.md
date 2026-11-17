---
name: review-ui-before-push
description: Review a changed user-facing screen against its project's design rules with Bugspray before handoff or push. Use during coding for changes to rendered UI, interactions, accessibility, or visible copy.
---

# Review UI before push

Run the review while the changed app is running in the coding workspace, before the first push or handoff. Rerun it if the affected behavior changes afterward. The project's repository-owned design rule manifest (`rules.json`) is the source of truth. Do not copy rules into prompts or configuration.

1. **Describe the change.** List the changed files and the design-system components and surfaces (`table`, `dialog`, `form`, `settings`, `collection`, `detail`) they render. Set `styleChanged` if a component's `<style>` block changed. Find the manifest commit to review against. For the repository you are changing, use a commit already on GitHub, usually `git merge-base HEAD origin/<default>`. If your change edits the manifest itself, send its content instead. Bugspray will label those results as submitted, not verified.
2. **Select rules.** Discover `select_ui_rules` on the authenticated hosted Bugspray server. Call it with the project, `change` and `manifests`. Follow each tier's instructions:
   - `lint`: run the given command locally and confirm the named rule reports nothing.
   - `probe`: run the Bugspray canonical helper (`createUiReviewProbes(capture).run(probeId, targets)`), supplying only the listed locators. Do not hand-write observations for canonical probes. They are reported as unverified. Start from a verified baseline. For actionable rows, the row cell, the keyboard path and an in-cell control are separate measurements. A working name link does not prove that clicking the row works.
   - `judge`: collect each `requiredText` ID with `capture.readText`, and each `requiredImages` ID with `capture.readImage` on the smallest element that shows it. Use synthetic or approved shareable data only.
   - `agent`: inspect the rendered flow yourself and note the evidence for your judgment.
   A probe with `canonical: false` has no Bugspray helper yet. Exercise its steps manually and report the outcome as your own observation, not as a Bugspray verdict.
3. **Review.** Call `review_ui` with the same project, `change` and `manifests`, plus the evidence bundle. Use [the MCP reference](https://github.com/esconsulting-io/bugspray/blob/main/docs-site/reference/mcp.mdx#review-an-uncommitted-ui-change) for the contract. Results are `pass`, `fail`, `unverified` (missing or hand-rolled evidence, no helper, Clef unavailable or below the confidence threshold) or `not_applicable` (a staged judge rule whose condition does not hold). For a project still configured with hand-written `rules`, an empty evidence bundle lists its expected observations and text.
4. **Fix and report.** Fix verified failures within the requested scope and rerun the affected checks. Before pushing or handing off, report the screen, the manifest commit and provenance, every selected rule by tier with its verdict or your lint/agent result, and the evidence. Treat unverified rules as open, not as passes. If the server, manifest, project mapping or browser is unavailable, report the blocker and any independent verification. Do not file a finding as a side effect. If guidance is missing or ambiguous, propose manifest wording for owner review and keep the proposal out of the scored checks.

For teams adopting this skill, add this instruction to the consuming repository's `AGENTS.md`: **Before pushing or handing off a user-facing UI change, run Bugspray's `review-ui-before-push` skill on the affected screen and report the result.** This routes agents to the skill; a repository check is needed to enforce execution independently of the agent.
