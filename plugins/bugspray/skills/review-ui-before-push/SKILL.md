---
name: review-ui-before-push
description: Review a changed user-facing screen against its project's existing UI rules with Bugspray before handoff or push. Use during coding for changes to rendered UI, interactions, accessibility, or visible copy.
---

# Review UI before push

Run the review while the changed app is running in the coding workspace, before the first push or handoff. Rerun it if the affected behavior changes afterward. Use the project's approved guidance as the source of truth.

1. Identify the changed screen, user action, expected result, and relevant states. Find the controlling design-system or project guidance through the repository's instructions. Record each applicable requirement, its exact source section and revision, and the evidence that would establish compliance. If guidance is missing or ambiguous, report the gap and propose wording for owner review. Keep proposals outside the scored checks until the owner adopts them.
2. Map requirements to the project's Bugspray configuration. Use browser probes for observable outcomes such as opening the correct record or restoring focus. Use Clef for interpretation of specified visible text against a written criterion. Use unsupported with a reason when the integration cannot assess a rule. Where a mapping is absent, prepare the proposed rule, scope, expected outcome, and evidence IDs for the workspace operator. Use the [Bugspray MCP reference](https://github.com/esconsulting-io/bugspray/blob/main/docs-site/reference/mcp.mdx#review-an-uncommitted-ui-change) for the supported contract.
3. Start the local app and collect evidence in the local browser. Discover `review_ui` on the authenticated hosted Bugspray server for the project. Use the configured project and scope; an empty evidence bundle lists configured rules and required observations. Reuse project Playwright coverage where it proves the real interaction. Measure a valid baseline and the settled outcome. Use synthetic or approved shareable data; send only the observations and visible text needed for the checks.
4. Submit `review_ui` with the project, collected evidence, and optional focus. For actionable rows, click a noninteractive cell and verify the specific record opens, then independently test the name link or keyboard path. A working name link does not establish that clicking the row works. Mark missing observations, unsupported checks, and unavailable Clef decisions as unverified.
5. Fix verified failures within the requested scope and rerun affected checks. Before pushing or handing off, report the screen, applicable rules, verdicts, and evidence. If the server, project mapping, or browser is unavailable, report the blocker and any independent verification. Do not report an unavailable review as a pass or file a finding as a side effect.

For teams adopting this skill, add this instruction to the consuming repository's `AGENTS.md`: **Before pushing or handing off a user-facing UI change, run Bugspray's `review-ui-before-push` skill on the affected screen and report the result.** This routes agents to the skill; a repository check is needed to enforce execution independently of the agent.
