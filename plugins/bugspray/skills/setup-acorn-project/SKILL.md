---
name: setup-acorn-project
description: Connect a new or existing Acorn app to Bugspray. Use when starting an Acorn project or setting up shared Acorn rules and project-specific extensions.
---

# Set up an Acorn project

Use the shared workspace rule set for Acorn and a separate set for this app. A single project link connects the repo to both. Keep live policy in Bugspray.

1. Read the repository instructions, package manifest and existing `.bugspray/ui-review.json`. Call `get_reporting_guide` then `list_ui_review_projects` in the intended workspace. Use the existing link when verified, or the exact project requested by the user. Never replace a conflicting link or attach to a project based on a similar name. If the workspace uses environment projects, resolve the migration with its administrator before creating the first database project, which disables that fallback.
2. For a requested new project, derive a lowercase hyphenated key from its name. When the key is unused, call `create_acorn_project` with `name`, `key` and a fresh `requestId`. Reuse the same request for retries. This admin operation links the live `acorn-ui` set first, creates an empty extension set and enables Acorn detection atomically. An existing set with that name is never adopted automatically. Choose a distinct extension name with the optional `extension` argument if needed. If the shared set is missing or empty, a workspace admin can import the approved Acorn manifest once in Settings → UI review. For a server without this tool, use Settings to link the two sets in that order and select Acorn detection.
3. Verify the result with `list_ui_review_projects`, `list_design_rules({ project })` and `get_ui_change_detection`. Check the exact key, first set, extension, detection and visible rules. An empty extension is normal. For an existing project preserve its other settings and report any discrepancy. Do not change its configuration without authorization.
4. Write the verified link to `.bugspray/ui-review.json` at the repository root. It contains only `{"version":1,"project":"<verified key>"}`. Use the returned link content for new projects. Keep the existing matching file. Add the instruction below to the consuming repo's AGENTS.md if missing. Check that Acorn lint presets are enabled per the installed package. For a new app, include them in normal setup.
5. Report the project key, shared and extension set names, effective counts, any hidden duplicates and any gaps. When there is a UI change, follow the [review workflow](../review-ui-before-push/SKILL.md) to verify selection. Never claim a hosted review passed from setup alone.

## Instruction for the app

Before designing or reviewing a page, use Bugspray’s build-with-blueprints skill. Read the linked project's effective rules, cite the returned numbered references and use create-ui-consistency for recurring issues. Keep product-specific decisions in the project's extension set. Propose reusable changes to Acorn. Before handoff, use review-ui-before-push and report both results.
