# Design context for rule selection: pilot build plan

Source: "Bugspray design context for UI reviews" (project overview, 2026-11-25) and its slide deck. Explainer
sketches: Paper file `01M6GCR348J80MVS050BGNSC82`, page **07 — Design context (exploration)**. The sketches'
sidebar entries ("App map", "UI reviews") are not part of this plan: nothing here adds navigation.

## What changes

Only how `select_ui_rules` picks rules. Today a rule's `appliesTo` matches components, surfaces, paths and CSS
that describe-ui-change found in the changed lines. That cannot tell apart two uses of the same component, for
example the Question editor drawer that saves on its own and the same drawer handing edits to the question-set
draft. The pilot adds one more kind of input and one more kind of condition:

- **App map** (repository-owned): `.bugspray/app-map.json` names the app's regions, the files that render each,
  a few facts about each (`saves: "itself"`), modes when the same region behaves differently, and shared
  definitions (a column set) with the regions that consume them. It is a generated or hand-written JSON file, never
  code comments. agentflow-standalone-app generates it from its route registry (`src/lib/routed-views.ts`).
- **Targets** (computed by describe-ui-change): the regions, and region modes, that a change's files touch,
  plus regions reached through a changed shared definition. Sent to Bugspray in `change.targets`.
- **Region conditions** (rule data): `appliesTo.regions: [{ kind?, facts? }]` match a target whose kind and facts
  agree. "Floating save bar" becomes `regions: [{ kind: "drawer", facts: { saves: "itself" } }]`.
- **Context gaps**: a significant component (table, tabs, drawer, filter bar…) on a changed line in a file no
  region covers. Reported, never guessed.

## Decisions

- No app map → region conditions are ignored, so every rule keeps today's selection (recall floor). The trace says
  the context was missing.
- With an app map, region conditions take part in `match: "any" | "all"` like every other condition kind.
- A rule matched through targets lists those targets in its instructions, so the agent knows where to look.
- File-level granularity for the pilot: a changed file touches every region that lists it. Line ranges later.
- `change_json` already stores the whole change, so targets and gaps need no migration.
- Rule data edits (adding `regions` to Andy's rules) are Andy's call; the pilot ships the engine, a self-check
  fixture for the Question drawer and a proposed rule diff.

## Steps

1. Shared contract: app map schema, `change.appMap/targets/contextGaps`, `appliesTo.regions`, `region` condition kind.
2. Engine: region matching and target-aware instructions in `design-rule-selection.ts`; self-check with the
   Question drawer case (both modes, map present and absent).
3. describe-ui-change: read the map, compute targets and gaps; self-check.
4. Surface targets and gaps in select_ui_rules output and the rule trace page.
5. agentflow-standalone-app: regions in the route registry, generated `.bugspray/app-map.json`, vendored skill update.
