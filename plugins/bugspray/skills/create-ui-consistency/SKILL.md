---
name: create-ui-consistency
description: Turn a problem observed in generated UI into lasting consistency for workflows, layouts, or components. Use when asked to codify a UI or UX expectation, prevent a design mistake from recurring, or strengthen an existing Bugspray rule.
---

# Create UI consistency

Make the intended UI automatic where the owning code can guarantee it. For variations that remain possible, choose the simplest check that can reliably distinguish the broken case from a valid one.

## Establish the expectation

1. Capture the observed and expected result in plain language. Name the user task, the affected component or region, the relevant state, and any legitimate exception. Cite an existing design contract, approved example, or explicit user decision. If intended behavior is still open, draft a proposal for the owner.
2. Find the smallest owner that can guarantee the expectation. Keep one-off defects in the owning component or route with a focused regression check where useful.
3. Check for an existing rule before creating one. Call `get_reporting_guide` before using Bugspray MCP. Resolve the project from `.bugspray/ui-review.json` or `list_ui_review_projects`, then use `list_design_rules` and inspect rule-set precedence and existing scope. Read any applicable blueprint with [build-with-blueprints](../build-with-blueprints/SKILL.md) when the expectation concerns page layout.

Use the returned `reference` and a short title when citing a decision. Resolve a number with `get_design_rule` in its owning set. Check `hiddenBy` before using it in a project. Distinguish list positions from saved references. Use the canonical `rule.id` for edits. Keep new product rules in the verified extension set with distinct IDs. When a principle spans several checks, cite each relevant reference and its scope together. Propose the shared change separately if it applies across apps. Leave proposals unnumbered until saved.

## Trace the surrounding user workflow

Start from the issue and follow the user's task from entry to outcome. Check where users find the action, what the UI asks them to do, what confirms or cancels the change, what gets saved and when, how failures are handled, and where users return. Follow the paths relevant to the issue.

Compare how the same task works for other item types and on other surfaces, including different implementations. Identify which steps and outcomes should be consistent and which differences reflect real product behavior. For example, a rename can save immediately or apply to a larger draft that the user saves later. Keep that distinction explicit in the workflow and app map.

When the task should work the same across the app, suggest an app-owned UX rule that states the observable pattern from entry to outcome. Prefer shared implementation and deterministic browser checks for the workflow. Suggest a component rule when the UI implementation also needs a reusable constraint.

For example, Rename opens from the saved item's detail actions menu and focuses a field filled with the current name. Save requires a nonblank name. A failed save keeps the edit available to retry, and closing without saving preserves the saved name and returns focus. If the name belongs to a larger draft, Apply name updates that draft for the parent Save.

## Check and improve the app map

Every consistency task checks the affected part of the consuming app's `.bugspray/app-map.json`, including work enforced in Acorn UI or the app. Build up the graph as you touch it.

1. **Compare the map with the app.** Check the affected route or tab, the owning regions and their files, parent and child relationships, and the modes and facts that distinguish real behavior. Follow changed shared definitions, such as a column set, to their consuming regions. Record facts supported by the implementation or confirmed product intent. For example, two modes of the same drawer can save an existing record directly or hand edits to a parent draft.
2. **Fill gaps within scope.** When app edits are in scope, update the app's route or region registry and regenerate its app map with the repo's documented command. For a repo without a map, start with the affected routes when map setup is in scope. In draft-only work, record the specific missing or inaccurate entry and the proposed correction. Report open ownership decisions for the affected region.
3. **Verify what Bugspray sees.** When reviewing a diff, use the change descriptor from [review-ui-before-push](../review-ui-before-push/SKILL.md) to check the detected targets, modes and context gaps. Rerun rule selection after a map correction when the rules depend on those facts. Verify the intended region or mode gets the rule and that a relevant neighboring case is outside its scope. Report what the map check found and any remaining gap.

## Compare similar UI across the app

Before drafting or updating a rule, use the app map and source search to find other uses of the component or pattern, sibling routes and modes, consumers of shared code, and different implementations that serve the same user task.

1. **Compare like states.** Inspect representative matches in the same state or mode. Use the rendered UI when the difference depends on appearance or interaction. Record where the issue repeats, where the pattern already works, and which differences are intentional or still unexplained.
2. **Use the comparison to set scope.** Common expectations can become shared rules. Use the task, region, or mode to express valid differences. Keep an isolated issue local when the evidence supports only one workflow. Record any areas you could not verify.
3. **Carry the examples into verification.** Use a working example and a failing example to prove the rule, plus an intentional variant when one exists. Report the comparable places checked and any additional occurrences so remediation can be scoped explicitly.
4. **Show screenshots of representative examples.** When browser evidence is available, capture the comparable screens or regions in the relevant state. Use matching viewports when comparing layouts and include a distinct viewport when it matters. Use approved shareable data or fixtures. Caption each image with the screen, state, and what it demonstrates, and label any simulated failure or proposed change.

## Look for a shared page or region layout

1. **Confirm the layout recurs.** Use the app map and source to find comparable pages or regions. Compare what users need to do, how content and actions are arranged, and how the layout behaves across relevant states and viewport sizes. Name the places that share the same need.
2. **Look for a fit at that scope.** Follow [build-with-blueprints](../build-with-blueprints/SKILL.md) to search published blueprints for a whole-page layout. Check the app and design system for documented layout patterns, templates, and components. For a region, check what the containing page's blueprint already covers and look for reusable region composition. Reuse a matching pattern when one exists. Report any unavailable source as unverified.
3. **Offer to build the missing layout.** When the layout recurs and the search finds no suitable blueprint, pattern, or component at the relevant scope, ask the native question below. If the user chooses to build it, use the blueprint workflow for a recurring whole-page shape. For a region, prefer a shared layout component or template where it can make the arrangement automatic. Document the composition and use a scoped design rule where a review check is needed.

## Ask whether to build a shared pattern

When a user workflow or a page or region layout recurs and the relevant search finds no established pattern, offer to build one. Ask once, after checking the existing guidance and before broadening the work. Use the host's native question control. In Codex, use `request_user_input_async` for ongoing work when available, or `request_user_input` in Plan mode.

Name the workflow or layout and the places where it recurs, then ask what the user wants to do.

- “Since Chat and Evaluations both let people rename items and there's no shared rename pattern yet, do you want to build one?”
- “Since several reports put filters above summary cards and a results table, and I couldn't find a blueprint, pattern, or component for that layout, do you want to build one?”

Present two choices in the native question.

- **Build a shared pattern** or **Build a shared layout**, as appropriate. Define and verify it using the examples found.
- **Keep this fix local.** Address the current issue within its original scope.

Continue work that fits the original scope while the question is pending. Expand the work after the user chooses it. If the user has already made that choice, follow it directly. If the host has no native question control, record the opportunity and continue within the current scope.

## Choose a lasting mechanism in preference order

Use the first option that reliably addresses the issue. When prevention covers only part of the problem, use the strongest applicable check for the remaining risk. **Acorn UI** means the shared design system, or its equivalent in another project. **Core app** means the consuming application.

1. **Make the correct result automatic.** Encode the fix in a shared component, semantic token, or default. Use Acorn UI for shared primitives and the core app for product-specific defaults.
2. **Constrain what can be built.** When consumers need choices, use Acorn UI props, slots, or supported variants. Use typed or validated screen definitions, workflow states, or templates in the core app or its generator.
3. **Add a static check when the violation is visible in source.** Use Acorn UI for portable ESLint or Stylelint rules and the core app for product-specific lint, type checks, or repository validation. Run the check in CI.
4. **Add a deterministic regression test when the violation must be observed at runtime.** Test a shared primitive in Acorn UI or an assembled screen or workflow in the core app. Prefer component or browser assertions for behavior, accessibility, text, or geometry. Use a focused visual baseline with fixed data, viewport, fonts, and motion when pixel comparison is needed.

## Choose the Bugspray record by scope

- **Design rule** when an expectation applies to a component, region, or behavior wherever it appears in matching changes. For example, dismissing a dialog returns focus to its opener. Reference an implemented lint rule or use a canonical `probe` where possible. For a versioned lint package, set `lint.introducedIn` and verify that the consuming app runs it. A custom probe ID alone leaves the check unverified. Put any judgment criteria, evidence requirements, or reviewer instructions inside the rule.
- **Blueprint checklist point** when an expectation comes from a recurring page pattern and serves that pattern's user task. For example, a list-with-detail blueprint keeps the list visible while a record is open. Use a canonical interaction probe when one fits and attach approved do/avoid examples where they clarify the requirement.

## Surface prerequisites for suggested rules

Ask what must exist for the rule to work. For example, putting Rename in the item's actions menu assumes users can reach the item's detail and find its actions menu there. Check whether an existing rule or pattern establishes each prerequisite across the intended scope.

1. **Reuse or suggest the prerequisite.** Link to an existing rule or pattern when its scope fits. Suggest a prerequisite separately when it should hold for more than one workflow, and name which suggestions depend on it. Keep workflow-specific requirements with their own workflow.
2. **Scope checks to the capability.** Select the prerequisite using what the item supports, such as managing a saved record. A check for a required actions menu must reach eligible records whose menu is missing. Use the owning detail or feature in the app map so missing UI can still be found.
3. **Verify in order.** Check the foundation first, then the dependent workflow. Test an eligible item without the prerequisite, one with the prerequisite and a broken workflow, and a working example. Report the missing foundation once and mark the dependent workflow unverified when it cannot be exercised. Record the dependency in the proposed rule's source or handoff.

## Resolve conflicts with existing rules

1. **Check whether the conflict is real.** Compare the intended change with the effective rule or blueprint point for the same component, region, mode, and user outcome. Read the current rule and revision, its source, and any executable check it references. When a rule is selected or skipped unexpectedly, inspect its scope, precedence, and the detected app-map facts. Correct inaccurate scope or missing facts at their source when the intended requirement still holds. If both requirements can be satisfied, keep the existing rule and use the compliant implementation.
2. **Confirm which expectation should govern.** A failing check is evidence of a mismatch. Use an explicit product or design decision to establish that the intended behavior has changed. When that decision is unresolved, show the conflicting expectations and ask the rule owner or user which should govern before proposing a live change.
3. **Update the owning rule when intent changes.** Revise the effective rule or blueprint point in place. Scope a local exception to observable facts about the affected component, region, or mode and preserve the original requirement everywhere else. Account for every overlapping rule that still applies. When a lint rule, probe, shared component, or test enforces the old behavior, include its update and any required package release in the change.
4. **Prove the boundary before publishing.** Test the proposed update locally or with a submitted manifest override. Check that the approved behavior passes in its intended scope, the same behavior still fails where the old requirement applies, and a valid existing case still passes. Report any conflict with the current published rule separately from the candidate result. Apply live changes only when authorized.

## Scope, prove and publish

1. **Scope the requirement.** State what should hold and where. For a Bugspray design rule, give it a stable `<area>/<kebab-slug>` ID, an observable summary, a priority based on user impact, a source link, and an actionable fix. If a rule already covers the expectation, strengthen it in its owning set. Use `appliesTo` to scope by component, surface, path, CSS change, or app-map region and facts. Conditions match any listed kind by default. Use `match: "all"` when the rule requires several kinds together, such as a Drawer in a region that saves independently. Check that the app map declares the relevant region and mode when scope depends on them.
2. **Prove the mechanism.** Exercise a representative violation and a supported good case, plus an exception or out-of-scope case when relevant. For prevention, verify the normal entry point makes the correct result automatic or rejects the invalid configuration. For a check, show the bad case fails, the good case passes, and missing evidence stays unverified where Bugspray requires it.
3. **Verify selection and review.** For Bugspray rules, follow [review-ui-before-push](../review-ui-before-push/SKILL.md) for real change context, canonical evidence, and verdicts. Try a candidate with a submitted manifest override when available, preserving the other rules in the set it replaces for that request. Verify the rule is selected for the intended scope and skipped where it should not apply. Use `explain_rule_for_trace` when selection is unclear. If a rule needs a new canonical probe, add it to the Bugspray catalog and helper, then regenerate the plugin helpers with `pnpm build:plugin-probes`.
4. **Apply authorized changes.** A request to draft a rule stops at the proposal and available verification. For an authorized rule change, use `create_design_rule` or `update_design_rule` in the owning set. Updates require the last-read `revisionId` as `expectedRevisionId`. Use a new request ID per change and reuse it for retries. These changes take effect immediately. Follow the blueprint owner's workflow for blueprint changes. Never change a rule or blueprint to make the UI under review pass.

## Report the problems found and what to do

Use one numbered list. Lead each entry with the established pattern or rule when one applies. Name the affected screen or region, describe the problem a user can see or experience, and say what to do about it.

- Name and link the established pattern or rule the fix should follow. Describe the expected behavior in plain language and show other screens as examples of that pattern.
- When the search finds no matching pattern or rule, flag **Pattern needed** in the same entry and describe what the team needs to define. For a recurring workflow or layout, use the [native question](#ask-whether-to-build-a-shared-pattern) to offer to build it. Label the search unverified when an authoritative source is unavailable.
- Keep the supporting screenshots, comparable places, and verification result with the problem they explain. Name an app-map gap when it affects the finding or its follow-up. Put technical evidence after the plain-language recommendation.
- Include a **Suggested rule** under the same problem when an ongoing rule or check would help. Say what it should catch and why any existing check missed it. Include an unresolved product choice with the suggestion it affects.
- Close each entry with **Where this belongs**. Name the owner and mechanism for the fix and any suggested rule, such as a native component change, an app template, a lint rule, a browser test, a Bugspray design rule, or a blueprint checklist point. When Bugspray references an executable check, name where that check lives.

### Example

1. **Use Acorn’s standard dialog footer.** In Chat’s Rename conversation dialog, Cancel and Save sit flush left. Move them into the shared footer so they line up on the right with the standard spacing, as shown in Evaluations’ Rename question set.
   - **Suggested rule.** Add an automatic check that catches a form wrapping the dialog’s button area. The current check passed because it only verifies that the area contains buttons.
   - **Where this belongs.** Fix Chat in AgentFlow using Acorn’s existing dialog footer. Put the new check in Acorn UI’s lint package and reference it in the Acorn UI rule set in Bugspray.
2. **Follow the one-dismissal rule.** Chat’s Rename conversation dialog offers two ways to discard the same edit. Remove Cancel and keep the X in the header.
   - **Suggested rule.** Add an automatic check that gives every dialog one Close button, an X in the header, and catches a footer Cancel that does the same thing.
   - **Where this belongs.** Fix the dialog in AgentFlow. Put the header placement check in Acorn UI’s lint package and keep Bugspray’s check for two buttons with the same outcome.
3. **People encounter different steps when they rename saved items.** **Pattern needed.** Define one way to open Rename, edit the current name, and dismiss the dialog. Explain when Save commits immediately and when Apply name updates a larger draft.
   - **Where this belongs.** AgentFlow owns the rename workflow. Verify both save modes with browser tests.

## Bugspray review flow for reference

1. **Resolve the project.** The app's `.bugspray/ui-review.json` links to the project and its Bugspray rule sets. Each design rule records what applies and how to verify it. Executable lint rules live in Acorn UI or the consuming repo.
2. **Describe the change.** The review skill reads the diff and reports changed files, affected components and surfaces, and any relevant region or mode facts from the app map.
3. **Select relevant design rules.** `select_ui_rules` matches the change against each rule's scope and records why rules were selected or skipped.
4. **Run checks and collect evidence.** Bugspray suggests one command per relevant linter over the applicable changed files. ESLint or Stylelint runs **all checks enabled by the repo's configuration for those files**. For the selected browser checks, run canonical probes or collect the rendered evidence the rules request.
5. **Review and rerun.** Submit lint results and browser evidence to `review_ui`. Bugspray uses the lint results for its selected design rules and records what passed, failed, or remains unverified. Fix confirmed failures and rerun affected checks.

For a new page or layout change, select the blueprint before building. Check the rendered page against its checklist before the design-rule review. Follow [review-ui-before-push](../review-ui-before-push/SKILL.md) for the full review procedure.
