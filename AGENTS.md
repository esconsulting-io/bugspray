# QA Suite Agent Instructions

## Scope

- These instructions apply to the entire repository, including task worktrees outside `/home/pi/sn`.
- bugspray is a local-first TypeScript application: React/Vite in `apps/web`, Express/SQLite in `apps/server`, and shared contracts in `apps/shared`.
- Executable source, tests, and live API behavior are authoritative when documentation differs.
- This repository uses `origin` for its remote workflow. Push task branches and open pull requests against `main`; never push implementation commits directly to `main`.
- `CONCEPTS.md` defines shared domain vocabulary; `docs/solutions/` stores searchable past solutions and practices by category with YAML frontmatter such as `module`, `tags`, and `problem_type`.

## UI Review Before Push

- Before designing a new page, changing its layout, or grading an existing page, follow the [Bugspray blueprint skill](plugins/bugspray/skills/build-with-blueprints/SKILL.md) and report the selection decision and check result.
- Before pushing or handing off a user-facing UI change, follow the [Bugspray UI review skill](plugins/bugspray/skills/review-ui-before-push/SKILL.md) on the affected screen and report the result.

## Cloud QA Automation Instructions

- `docs/cloud-agent-instructions.md` is the canonical paste-ready prompt for the scheduled Cursor cloud QA automation against Syncly Next.
- `docs/pr-sweep-agent-instructions.md` is the canonical paste-ready prompt for the pull request quality gate's advisory exploratory sweep. It is a sibling of the scheduled prompt, not a replacement for it.
- Update the file that owns the automation you are changing. Scheduled-sweep guidance belongs in `cloud-agent-instructions.md`; PR-gate guidance belongs in `pr-sweep-agent-instructions.md`. Never edit one to serve the other, and never let PR-gate concerns narrow the scheduled prompt.
- Keep evidence, verification, and state-restoration discipline consistent across both prompts. When that discipline changes, apply it to both.
- Keep README linked to these files rather than copying the full prompt text elsewhere.

## Bugspray Feedback Audience

- This repository contains Bugspray itself. Do not submit Bugspray MCP feedback from work performed here; diagnose and fix Bugspray issues through the repository workflow. The feedback channel is for Bugspray end users and external consumers.

## Primary Checkout vs Task Worktrees (Required)

- **Primary checkout** means `/home/pi/sn/qa-suite`. Keep it clean on `main`; opening it in an IDE does not authorize implementation work there.
- **Task worktree** means any additional git worktree whose root is not `/home/pi/sn/qa-suite`, commonly under `/home/pi/sn-worktrees/`.
- **Default for implementation:** Make all feature, fix, and refactor edits only in a task worktree on a task branch. Do not modify implementation files in the primary checkout unless the user explicitly directs you to work there.
- **Required preflight:** Before the first implementation edit, run `git rev-parse --show-toplevel`, `git status --short --branch`, `git worktree list`, and `git branch --show-current`. If the repository root is `/home/pi/sn/qa-suite` and the user did not explicitly allow primary-checkout work, stop and create or enter a task worktree before editing.
- Read-only inspection in the primary checkout is allowed.

## Working Lifecycle

- BugSpray skips the pre-implementation Technical Plan comprehension quiz. The final PR comprehension gate remains applicable unless the user explicitly waives it.
- Fetch `origin` before creating a task branch, and base the task worktree on up-to-date `origin/main`.
- Preserve all changes you did not make. Never use destructive reset, checkout, or restore commands to discard work.
- Keep one concern per commit. Commit messages need an imperative title and a body describing what changed, why, and validation performed.
- After validation and a clean review, commit on the task branch, rebase on current `origin/main` if needed, push the branch, and open a ready-for-review pull request against `main` unless the user explicitly requests a draft.
- Report the task commit and full pull-request URL separately. “Committed” does not mean “pushed” or “opened as a pull request.”

## Dependencies and Commands

- Use pnpm; `pnpm-lock.yaml` is authoritative. Do not use npm or Yarn.
- In every new worktree, run `pnpm install --frozen-lockfile` before any run, build, or test command.
- Standard commands are `pnpm dev`, `pnpm test`, `pnpm build`, and `pnpm qa-submit`.
- Do not add dependencies when the platform, standard library, or an installed package already covers the need.
- If dependencies change, update the lockfile intentionally and run `pnpm audit` before integration.

## Implementation

- Follow existing TypeScript, React, Express, SQLite, Tailwind, and shared-component patterns. Prefer clear, focused functions and the smallest complete change.
- Keep presentation in `apps/web`, persistence and HTTP behavior in `apps/server`, and cross-layer types in `apps/shared`.
- Reuse components from `apps/web/src/components` and Lucide icons before creating new UI primitives.
- Keep ingestion strict and agent-friendly. Schema failures must remain descriptive and logged; never weaken validation or observability to accept malformed agent data.
- Validate external input at API and upload boundaries. Return explicit errors and do not silently swallow failures.
- Preserve accessibility basics: semantic controls, keyboard operation, accessible names for icon-only buttons, and stable selectors for important automated flows.
- Do not add compatibility paths unless a concrete local migration requires them. Prefer a clear replacement and remove obsolete behavior.

## Local Data

- Treat `data/qa.sqlite` and `data/artifacts/` as user data. Never delete, reset, replace, or commit them.
- Do not point multiple running worktrees at the same writable SQLite database or artifact directory.
- Changes to schema, ingestion, artifacts, or repro execution must preserve existing findings unless the task explicitly includes a migration or backfill.

## Local Servers

- Port `3737` is the default, not a reservation. Check listeners first and use the next available port rather than stopping or replacing another process.
- Start alternate instances with `PORT=<free-port> pnpm dev`.
- When a change needs the hosted OAuth setup controls, use the password-free local preview mode: `BUGSPRAY_ENABLE_HOSTED_MCP_SETUP=1 PORT=<free-port> pnpm dev`. Do not switch to a credential-gated Worker preview merely to expose that UI.
- Never stop a listener unless you started it in the current task or the user explicitly asks.
- Human-review previews must open in a fresh browser without Bugspray-specific credentials. For ordinary product QA, run `pnpm dev` without `BUGSPRAY_ADMIN_PASSWORD` or other local access-control configuration. Never invent a password, magic phrase, token, or other credential that the reviewer must request and paste merely to reach localhost.
- Before handing off any implementation pull request as ready to merge, start its exact task-worktree head on a free local QA port and leave it running for user review. Documentation-only pull requests do not require a runtime preview.
- Seed the preview's isolated database with enough task-relevant representative data to exercise the changed UI or behavior. An empty database is acceptable only for an empty-state change. Use public APIs or focused fixtures; never copy user data.
- Before handoff, make an unauthenticated request to `/api/settings` with no cookie or authorization header and require a `200` response, then verify the preview page and `/api/findings`. An agent-authenticated browser tab alone does not prove that the URL is review-ready.
- The only credential-gated localhost exception is a pull request whose changed behavior is the login or access-control flow itself. State that exception in the handoff, provide any local-only test credential proactively, and leave the review browser at the exact sign-in state being tested. A Worker-only or hosted-auth feature is not by itself a reason to password-protect an otherwise ordinary visual preview; expose the changed state through a safe local preview path or report the preview blocker.
- Report the most relevant review URL, what was seeded, listener PID, process cwd, branch, and head commit. An instance from another checkout does not count as preview proof.
- Keep each preview on that worktree's own SQLite database and artifact directory. If a preview cannot run, report the blocker instead of calling the pull request merge-ready.
- Leave a requested QA server running after validation.
