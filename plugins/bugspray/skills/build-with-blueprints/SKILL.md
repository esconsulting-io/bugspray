---
name: build-with-blueprints
description: Use before designing a page, changing its layout, choosing components for a record page, collection or detail panel, or reviewing or grading an existing page. Find the published blueprint, select components by region, then check the rendered page.
---

# Build with blueprints

A blueprint is an approved page shape, such as a list with a side panel, a settings page with split sections or a step-by-step flow. Product people write blueprints in plain language in Bugspray, with good and bad examples and a checklist. The published blueprints in Bugspray are the source of truth. Do not copy them into prompts, code comments or configuration. Blueprints judge the shape of a whole screen; design rules (`review-ui-before-push`) judge how components are used. Run both when both apply.

Blueprint tools use the authenticated hosted Bugspray MCP server. Component lookup runs locally.

## Before designing or grading a page

1. **Look for a published blueprint first.** Call `select_blueprint` before drafting a layout or assigning a grade.
   - `screen`: `{ route, repository?, file? }`. `route` is the route path, such as `/exceptions`, never a localhost URL. `repository` is `owner/name` from the git `origin`. `file` is the screen's main file, repository-relative.
   - `purpose`: one sentence naming what the user is trying to do, what they act on and any layout or interaction their task needs. For example, "Ops staff work through delivery exceptions one at a time while keeping the queue in view."
2. **Decide whether the task and page shape fit.** Use the ranking as a shortlist. Call `get_blueprint` for plausible candidates and compare their published `useWhen`, examples, checklist and alternatives with the task, the role of the page, and the layout and interactions the task requires. A prior check, a matching label, or a component name alone does not establish fit. For example, a page for managing saved files fits a resource management collection even when its current title, search and results are arranged incorrectly. Grade those differences against the blueprint. Points marked `inheritedFrom` apply in full. Record the chosen blueprint, `revisionSequence` and why its shape fits.
3. **Check the wider library before making an exception.** If the shortlist offers no convincing fit, call `select_blueprint` with `includeLibrary: true` and read any plausible published alternatives. On an older server, use the published Blueprints library in the app. Describe what the closest patterns cannot support. Treat `noneFit` as a ranking signal. If the library is unavailable, report the selection as unverified.
4. **Decide the composition before writing UI.** For Acorn Vue, run one [local lookup](scripts/select-components.mjs) from the consuming package directory using the tasks in the brief. This applies even when hosted selection is unverified or no blueprint fits. A blueprint for one activity, such as a comparison, may cover only a section of the page.

   - When one record occupies the page, use `--item-detail` with the whole task, including related work. Resolve the proposed `views` together. Keep facts and explanations read together in sections. Give a set people browse or work through separately its own collection tab. Omit tabs for a single view.
   - When the user keeps a list in view while inspecting a selection, use `--collection` and `--record-detail`. For a change confined to one region, pass only its flag.

   ```sh
   node "<build-with-blueprints skill>/scripts/select-components.mjs" --item-detail "review one record and its related work"
   ```

   ```sh
   node "<build-with-blueprints skill>/scripts/select-components.mjs" --collection "browse and filter records" --record-detail "inspect facts and compare related records"
   ```

   **Read the complete lookup response and every example referenced by each requested region before deciding the composition.** Do not truncate, summarize or sample the output with `head`, `tail` or equivalent commands. If a tool cuts off the output, continue from where it stopped until you have read everything.

   Start with each region's `base` in the catalog's `proposal`. Resolve `whenNeeded` and any `comparison` against the brief and the actual records, including which details must stay visible and which record each action affects. Apply these conditions even when keyword matches are empty.

   Before coding, state the chosen composition in a brief progress update, including which sections or collections belong in each view. Give the deciding behavior for any alternative. No app map or planning file is needed. If a proposal is unavailable, use the catalog matches, installed APIs and project guidance. Never install or upgrade a package for lookup.

5. **Follow the decision.**
   - **Composition:** Build each region with its chosen components, including the component that owns the region. When an installed design system provides a component or composition that supports the required behavior, use it. If it cannot support the behavior, identify the missing capability before implementing a custom alternative.
   - **Published match:** For a new or reshaped page, design to the chosen layout and checklist. For an existing-page review, check the current page against the same standard. Make changes only within the user's requested scope.
   - **No genuine match:** When design is in scope, design the layout around the task using the project's UI guidance. If it solves a recurring problem, call `suggest_blueprint` with the screen, why the closest alternatives do not fit, and the proposed name, kind, usage sentence, checklist and alternatives. Use a new request ID and leave examples empty. A reviewer publishes the suggestion before it can be checked. For a one-off layout, record the no-match reason for reviewer approval. In a review-only task, report the gap and continue applicable design-rule checks.
6. **Declare new regions.** If the repository commits an app map (`.bugspray/app-map.json`), declare each drawer, dialog, tab, table, form or collection you add, with facts for what it does (such as `saves: "itself"`) and one mode per behaviour when one file behaves two ways. Regenerate the map from the route registry where there is one, and commit it with the page. See "Describe your app's regions" in the `review-ui-before-push` skill.

## Check the rendered page

For a build or a review with browser access, run the app with representative synthetic data, including several items, long names and one selected or open item where the blueprint has one. For a screenshot-only review, use the supplied shareable screenshots and leave checks that need more evidence unverified. Points have one of four check methods:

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
5. **Fix and re-check when editing is in scope.** Fix the failures, take fresh evidence and call `check_blueprint` again until `handoffReady` is true. For a review-only task, report the current result. Use `list_blueprint_checks` with `{ blueprintId, route, repository }` to find earlier checks. A check is `outdated` once a newer revision is published. Read the new revision and re-check.
6. **Before you hand off, look for a returned check.** Call `list_blueprint_checks` with `{ blueprintId, route, repository }` for your screen. If the latest check has `returned`, a reviewer sent it back: do what `returned.note` says, then call `check_blueprint` again. If it has `movedTo`, a reviewer re-checked the screen against another blueprint: call `get_blueprint` for `movedTo.blueprint.id` and follow that one from now on.

## Report

### Handoff after a build

Lead with the blueprint decision and why it fits. For a published match, include the name and revision, the check ID and `handoffReady`. Then list:

- every failed point, as **now → should be**, and any changes you made;
- every `unverified` ("couldn't tell") point as open, with its reason, required ones first. Do not restate it as passed or as a change, and do not guess why Bugspray was unsure;
- interaction points you tried by hand because no probe covers them, marked as your own observation.

If no blueprint fit, report which alternatives you considered, the reason they missed, and any proposed layout or exception awaiting review. If the server, browser or app is unavailable, report the blocker.

### When asked for a grade

Grade the requested UI and return a short review organized by what each rule applies to. Use the actual review evidence (the `check_blueprint` result, and `review_ui` when design rules were checked) and the applicable blueprint and design rules. This replaces the handoff report above and `review_ui`'s feedback layout for a grading request. Keep the check ID and `traceId` at the end as technical details.

**Review boundary**

In one or two sentences, name the screen and the part you graded. Explain how it sits inside the larger UI and identify any distinct areas, such as a report tab inside a tabbed page or a settings editor opened from a table row.

**[Blueprint name] — [Bugspray check or Manual review]**

State the overall result and the basis for it. Use a Bugspray blueprint grade when a published blueprint was actually checked with `check_blueprint`. Label a grade against a documented contract (no published match, or no check run) as manual. Mark any material check you could not complete as Unverified and say what evidence is missing; every `unverified` point and its `reason` belongs here or under its section.

Summarize what passed in one or two sentences. Put blueprint-level failures in a numbered list. A failure owned by a section or component belongs under that section or component below.

**[Section name] — [Pass, Fail, or Unverified]**

Use a separate heading for each relevant section. Within it, number the findings and use this format:

```markdown
1. **[Describe the issue a user experiences]** (Applies to [where the rule applies])
   * State what you observed and link to the evidence when available.
   * List each proposed change in its own bullet. Name the owner when useful, such as the app, a shared component, or a blueprint.
   * Explain how to verify the change in one short bullet.
```

Put the issue in bold. Use the parentheses only to say where the rule applies. Use plain labels like (Applies to all reports), (Applies to all charts), (Applies to charts in reports), or (Applies to settings sections in reports). Work the label out from the blueprint and the design rule's scope (its rule set and `appliesTo`), not from the screen you happened to grade. If a rule is proposed, say so in the change bullet.

For a passing section, use a numbered entry with a short bullet describing what was verified. Report each issue once, at the level that owns the fix. Lead with the issues that most affect users.

## Rules

- Never edit, publish or archive a blueprint to make your own check pass (the authoring tools `add_blueprint_example`, `edit_blueprint`, `archive_blueprint` and `restore_blueprint` are for blueprint owners), and never drop a point from the evidence to avoid it. If a point seems wrong for this screen, say so in your report and let the blueprint's owner decide.
- Never pass a point on your own say-so. Only Bugspray's check decides pass or fail.
- Use synthetic or approved shareable data in screenshots. Screenshots sent to `check_blueprint` are stored with the check and shown to people.

## Install without the plugin

Copy this directory and `review-ui-before-push` (for the probe helpers) to where your agent loads skills, then connect the hosted Bugspray MCP server as described in `review-ui-before-push/SKILL.md`. A copy does not update itself; recopy both directories from Bugspray's `main` when they change.

To request the workflow explicitly, ask your agent to use `build-with-blueprints`. The skill includes the local lookup and requires no application instructions.
