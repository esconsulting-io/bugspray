# QA Suite Agent Instructions

## Scope

- These instructions apply to the entire repository, including task worktrees outside `/home/pi/sn`.
- bugspray is a local-first TypeScript application: React/Vite in `apps/web`, Express/SQLite in `apps/server`, and shared contracts in `apps/shared`.
- Executable source, tests, and live API behavior are authoritative when documentation differs.
- This repository currently has no remote. Do not invent push, pull request, CI, deployment, or remote-review steps. Add those only after a remote workflow exists.

## Working Lifecycle

- Before editing, run `git rev-parse --show-toplevel`, `git status --short --branch`, and `git worktree list`.
- Keep the primary checkout `/home/pi/sn/qa-suite` clean on local `main`. Make implementation changes in a new task worktree and task branch based on current local `main`.
- Because there is no remote, do not fetch or assume `origin/main` exists. Recheck local `main` immediately before integrating in case another agent advanced it.
- Preserve all changes you did not make. Never use destructive reset, checkout, or restore commands to discard work.
- Keep one concern per commit. Commit messages need an imperative title and a body describing what changed, why, and validation performed.
- After validation and a clean review, commit on the task branch. Rebase on current local `main` if needed, then fast-forward local `main` from the clean primary checkout.
- Report the task commit and integrated `main` head separately. "Committed" does not mean "integrated into main."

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

## Validation and Review

- For source changes, run `pnpm test`, `pnpm build`, and `git diff --check` before committing.
- Run `jscpd-scoped-v2 <edited-source-files...>` before integrating source changes; resolve new duplication unless keeping it is clearly safer.
- For documentation-only changes, inspect the rendered content and run `git diff --check`; application tests are unnecessary unless executable behavior changed.
- Review the final diff for correctness, regressions, accessibility, data safety, and missing meaningful tests. Commit only after the review has no unresolved issues.
- For UI changes, start the affected worktree and verify the real route in a browser at desktop and mobile widths.
- For ingestion/API changes, exercise the relevant endpoint and verify both a successful request and a descriptive rejected request.

## Local Servers

- Port `3737` is the default, not a reservation. Check listeners first and use the next available port rather than stopping or replacing another process.
- Start alternate instances with `PORT=<free-port> pnpm dev`.
- Never stop a listener unless you started it in the current task or the user explicitly asks.
- Before reporting a preview, verify the HTTP response and report the full URL, listener PID, and process cwd.
- Leave a requested QA server running after validation.
