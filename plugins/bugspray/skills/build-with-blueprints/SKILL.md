---
name: build-with-blueprints
description: Pick the approved page shape (blueprint) before building or reshaping a screen, follow its examples and checklist, then have Bugspray check screenshots against it before handoff. Use when creating a new screen or changing a screen's layout, such as a list with details, a settings page, a workspace or a step-by-step flow.
---

# Build with blueprints

A blueprint is an approved page shape, such as a list with a side panel, a settings page with split sections or a step-by-step flow. Product people write blueprints in plain language in Bugspray, with good and bad examples and a checklist. The published blueprints in Bugspray are the source of truth. Do not copy them into prompts, code comments or configuration. Blueprints judge the shape of a whole screen; design rules (`review-ui-before-push`) judge how components are used. Run both when both apply.

All tools below are on the authenticated hosted Bugspray MCP server.

## Before you build

1. **Select.** Call `select_blueprint` with `screen` and `purpose`.
   - `screen`: `{ route, repository?, file? }`. `route` is the route path, such as `/exceptions`, never a localhost URL. `repository` is `owner/name` from the git `origin`. `file` is the screen's main file, repository-relative.
   - `purpose`: one sentence saying what the screen is for, such as "Ops staff work through delivery exceptions one at a time."
   - It returns `candidates` (each with `useWhen` and `why`) and `noneFit`. Pick the candidate whose "Use this when…" matches the screen's task. Do not pick by the name of a component you plan to use.
2. **If `noneFit` is true**, do not force a near miss. Call `suggest_blueprint` with a new `requestId` (a UUID), the `screen`, a one-sentence `reason` saying why nothing fit, and `content`: a name, kind, a "Use this when…" sentence, a checklist and alternatives, with no examples. A person reviews and publishes it, so build the screen from your proposal and say in your report that its blueprint is waiting for review. Do not call `check_blueprint` against a suggestion; it has no published revision.
3. **Read it.** Call `get_blueprint` with `{ blueprintId }` for the chosen blueprint. It returns the published revision: `content.useWhen`, `examples` (each `do` or `avoid`, with a caption and an `imageUrl` when it is a real screenshot), `checklist` and `alternatives`. Points marked `inheritedFrom` come from a parent blueprint and apply in full. Note `revisionSequence`.
4. **Follow it.** Build the screen so every checklist point would be visibly true. Make it look like the `do` examples, not the `avoid` ones. If an alternative's `when` fits the screen better, switch to that blueprint and read it instead.

## After you build

Run the app in your workspace with representative synthetic data (several items, long names, one selected or open item where the blueprint has one). Then collect the evidence the checklist needs. Points have one of four check methods:

| Method | Bugspray decides from | You send |
| --- | --- | --- |
| `screenshot` | Your desktop screenshots | Screenshots at desktop width (for example 1440×900) showing the state the point describes, such as an item open |
| `phone` | Only screenshots whose viewport is **at most 480 pixels wide** | A screenshot at phone width, for example 390×844 |
| `wording` | The visible text you send, read with your screenshots | `text`: the visible copy the points talk about, such as button labels, headings and messages |
| `interaction` | Observations recorded by Bugspray's canonical probe helpers | `observations` from those helpers, and nothing typed by hand |

1. **Screenshots.** Send 1 to 4: `{ id, label, viewport: { width, height }, contentType, base64 }`. `viewport` is the browser viewport size you used, not the image size. Each decoded image must be 2 MiB or less. With Playwright, `await page.setViewportSize({ width: 1440, height: 900 })` and then `(await page.screenshot()).toString("base64")`, and again at `{ width: 390, height: 844 }`. If points need different states (a list page and an item's page), use separate screenshots with clear labels. Without a phone screenshot, every `phone` point stays unverified.
2. **Wording.** For `wording` points, read the visible text from the rendered page, never from source code, and send it as `text: [{ id, text }]` with short IDs such as `primary-button` or `page-heading` (up to 16 entries).
3. **Interactions.** Use the canonical probe helpers from the `review-ui-before-push` skill: `import { createUiReviewCapture, createUiReviewProbes } from "<review-ui-before-push skill>/probes/bugspray-probes.mjs"`. It is a sibling directory of this skill in the Bugspray plugin. If you copied this skill on its own, copy that skill too. Each interaction point names the probe that proves it in its `probe` field (from `get_blueprint`):

   | Probe | Targets to supply |
   | --- | --- |
   | `keyboard-opens-record` | `keyboardTarget`, `destination` |
   | `dismiss-returns-focus` | `launcher`, `dialog` (the panel), `dismiss` |
   | `dialog-restores-focus` | `launcher`, `dialog`, `dismiss` |
   | `row-opens-record` | `cell`, `destination`, `keyboardTarget`, `cellControl`, `reset` |
   | `destructive-opens-confirmation` | `trigger`, `confirmation`, `targetRecord` |
   | `failed-load-shows-error` | `failRequest`, `load`, `errorState`, `emptyState` |
   | `no-horizontal-overflow` | `workspace`, optional `width` |
   | `disabled-when-unavailable` | `control`, `makeUnavailable` |

   Run `createUiReviewProbes(capture).run(probe, targets)` from a fresh baseline for each interaction point. Convert every observation the helper recorded for that probe, from `(await capture.evidence()).observations`, into one blueprint observation each:

   ```js
   { pointId, probe: { id: observation.id, version: observation.probe.version, facts: observation.probe.facts ?? {} }, before: observation.before, after: observation.after }
   ```

   `probe.id` is the observation's own `id`, such as `dialog-restores-focus.launcher`, not the bare probe name. Send every observation of the probe; a partial run is unverified. Do not hand-write or edit observations. An interaction point with no `probe` cannot be checked automatically. Try it yourself and report it as open.
4. **Check.** Call `check_blueprint` with `blueprintId`, the same `screen`, `source: { agent, sessionId? }`, `screenshots`, and `text` and `observations` when you have them. Bugspray grades each point as `pass`, `fail` or `unverified` ("couldn't tell"):
   - `fail` carries `now` and `shouldBe` in plain words, and `imageId` and `region` when Bugspray can point at the spot.
   - `unverified` carries `reason`, saying which evidence was missing or that Bugspray wasn't sure enough. Collect what it names and check again. Never treat it as a pass.
   - `handoffReady` is true once every required point passed.
5. **Fix and re-check.** Fix the failures, take fresh evidence and call `check_blueprint` again until `handoffReady` is true. Each check is stored, and people see the latest one per screen. Use `list_blueprint_checks` with `{ blueprintId, route, repository }` to find earlier checks of the same screen. A check is `outdated` once a newer revision of the blueprint is published. If that happens, call `get_blueprint` again and re-check.
6. **Before you hand off, look for a returned check.** Call `list_blueprint_checks` with `{ blueprintId, route, repository }` for your screen. If the latest check has `returned`, a reviewer sent it back: do what `returned.note` says, then call `check_blueprint` again. If it has `movedTo`, a reviewer re-checked the screen against another blueprint: call `get_blueprint` for `movedTo.blueprint.id` and follow that one from now on.

## Report

Lead with the blueprint's name and revision, the check ID and `handoffReady`. Then list:

- every failed point, as **now → should be**, and what you changed;
- every `unverified` ("couldn't tell") point as open, with its reason, required ones first. Do not restate it as passed or as a change, and do not guess why Bugspray was unsure;
- interaction points you tried by hand because no probe covers them, marked as your own observation.

If no blueprint fit, say that you suggested one and that it is waiting for review. If the server, the browser or the app is unavailable, report the blocker.

## Rules

- Never edit, publish or archive a blueprint to make your own check pass (the authoring tools `add_blueprint_example`, `archive_blueprint` and `restore_blueprint` are for blueprint owners), and never drop a point from the evidence to avoid it. If a point seems wrong for this screen, say so in your report and let the blueprint's owner decide.
- Never pass a point on your own say-so. Only Bugspray's check decides pass or fail.
- Use synthetic or approved shareable data in screenshots. Screenshots sent to `check_blueprint` are stored with the check and shown to people.

## Install without the plugin

Copy this directory and `review-ui-before-push` (for the probe helpers) to where your agent loads skills, then connect the hosted Bugspray MCP server as described in `review-ui-before-push/SKILL.md`. A copy does not update itself; recopy both directories from Bugspray's `main` when they change.

For teams adopting this skill, add this instruction to the consuming repository's `AGENTS.md`: **Before building a new screen or changing a screen's layout, run Bugspray's `build-with-blueprints` skill, and report its check result with your handoff.**
