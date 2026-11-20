# Blueprints — build plan

Source: Andy's "Page and section pattern guide". Designs: Paper file `01M6GCR348J80MVS050BGNSC82`
("Bugspray — Product Catalog / Editorial"), page **06 — Blueprints**:

| Artboard | Screen |
| --- | --- |
| B1 — Blueprints library | `/blueprints` |
| B2 — Blueprint: List with side panel | `/blueprints/:id` (published view) |
| B3 — An agent's screen checked against its blueprint | `/blueprints/:id/checks/:checkId` |
| E0 — How blueprints get used + where editing starts | explainer ("How agents use these") |
| E1 — New blueprint: how do you want to start? | dialog on the library |
| E2 — Editing a blueprint (draft + point editor) | `/blueprints/:id/draft` |
| E3 — Add an example | dialog in the editor |
| E4 — Publish and archive | dialogs in the editor |

## What it is

A blueprint is an approved page shape. Agents pick one before building a screen (`select_blueprint`),
follow it (`get_blueprint`), and send screenshots to be checked (`check_blueprint`). Product people author
blueprints in plain language with good/bad examples and a checklist. Separate from design rule sets
(component usage) and from the catalog (product behaviour): checks are keyed by the agent's screen route
and repository, like rule traces.

## Decisions

- Every edit is a draft; agents only see the published revision; checks record their revision and become
  "outdated" when a newer one is published.
- Specific versions inherit the parent's published content and add their own.
- Agent suggestions are blueprints in status `suggested` with an agent-origin draft.
- Check screenshots are stored (user approved). Example images from a failed check are redacted in the
  browser (canvas) and uploaded as a new asset; the server never edits images.
- Evaluation: screenshot/phone/wording points are judged by Clef; interaction points need probe-stamped
  observations. Missing evidence is `unverified`, never a pass. An agent's own booleans never pass a point.
- Everything in the designs ships (user chose full scope over a core-loop cut).

## Contract

`apps/shared/blueprints.ts` and `migrations/0067_blueprints.sql`, on branch `feat/blueprints-foundation`.
Change the contract only by agreement; report needed changes to the coordinator instead of editing it.

## Work split and file ownership

| Session | Owns | Must not edit |
| --- | --- | --- |
| Server | `apps/server/src/blueprint*.ts` (except `blueprint-check*.ts`, `blueprint-starter*.ts`), routes in `index.ts` and `worker-app.ts`, MCP in `mcp.ts` / worker MCP adapter, `cloudflare-schema-self-check.ts`, the `package.json` test chain, `migrations/` | `apps/web`, plugin skill, docs |
| Web | `apps/web/src/next/blueprint*.tsx`, `next-app.tsx`, `paths.ts`, web self-checks | `apps/server`, `apps/shared`, `package.json` |
| Engine + content | `apps/server/src/blueprint-check.ts` (implements `EvaluateBlueprintCheck`), `apps/server/src/blueprint-starter.ts` (starter library + per-kind scratch templates from Andy's guide), their self-checks, `plugins/bugspray/skills/` blueprint skill, `docs-site` pages, `CONCEPTS.md` | routes, MCP wiring, `package.json`, `apps/web` |

Sessions that need a self-check wired into `package.json` report the file to the Server session's owner
(via the coordinator). Merge order: foundation → server → engine → web, then `pnpm build`, `pnpm test`, and a
seeded preview.
