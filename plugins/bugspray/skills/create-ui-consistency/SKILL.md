---
name: create-ui-consistency
description: Start with an overview of a page's regions, app-map graph, and pattern coverage, then investigate UI concerns and return proposals.
---

# Create UI consistency

**Every invocation is proposal-only.** Inspect the app, compare examples, and return recommendations with evidence and an owner. Leave application and design-system code, tests, app maps, live Bugspray rules and blueprints, and shared data unchanged. Use read-only inspection and disposable browser fixtures or local prototypes outside tracked files for evidence. Keep findings, grades, and proposed tickets in the response. Using the skill or agreeing with a proposal during review does not authorize implementation or publication. Handle an explicit request to implement or publish as separate work after delivering the proposal.

## Start with the region graph

Do this first for every named page or region, even when the user already reports a problem or asks for a scan. Identify the route and inspect its app-map graph, usually `.bugspray/app-map.json`, the owning registry and source, and an available render. Follow region ownership, parent and child relationships, modes, and links to shared definitions. Check what is implemented against what the graph declares. Match each region against the app's shared patterns, design-system guidance, and relevant published Bugspray blueprints or rules. Call `get_reporting_guide` before using Bugspray MCP.

Show the initial map before asking a scope question or starting a deeper review. Begin with **Routed surface**, the page or view name, its route or route template, and its page type when established. Include any routed tab or section that limits the scope. In a diagram, use the routed surface as the root. Count regions separately from the route. For example, **Routed surface** · Model Access · `/configuration/model-access` · stacked settings page.

Group by task or parent and list every region in scope. Use **Region**, **Kind**, **Containing surface and mode**, and **Pattern coverage and behavior** columns, or label each region with those same details in a diagram. Show the region's exact declared `kind` and identify its containing surface, such as the page body, a drawer, a companion panel, or a dialog. Label inferred kinds and identify implemented regions missing from the graph. If the app map is absent, show the inventory you can verify from the app and flag the missing map.

Use the same pattern name across its supported variations. For each surface and mode, state what differs in layout, action placement, or workflow when it affects the user task or rule selection. For settings, identify where Save lives, which fields it commits, when it runs, and where validation or recovery appears. Show modes separately when their behavior or coverage differs, even when they share one region. For example, **Settings sections** might use a page footer for several forms, a floating save bar for a drawer-owned draft, and inline pending feedback for a drawer mode that saves on change.

Name each applicable pattern and its status at the relevant region or mode.

- **Mapped.** Cite the declared shared definition, published association, or rule scope that links the pattern to this region or mode.
- **Mapping missing.** Name the established pattern and the link or fact needed to map it.
- **Pattern needed.** Use when the relevant guidance contains no suitable pattern.
- **Unverified.** Say what evidence is unavailable.

Show multiple patterns separately when their statuses differ. Keep blueprint coverage at the surface checked and identify any mode-specific rule whose mapping is missing. A shared component can establish that a pattern is used in code, and the graph or a review rule establishes its mapping. Include missing parent links and behavior modes alongside the affected region.

## Choose the deeper review scope

After sharing the overview, follow a specific concern or scan request the user already provided. Otherwise ask “What feels off about this page, or would you like me to scan it for inconsistencies?” Use the host's question control when available. Offer **Describe what feels off** (accept a free-text description) and **Scan the page**. Otherwise, ask in chat. Wait for the answer before starting the deeper review.

A focused review follows the reported concern. A scan checks the named page's principal workflows against published guidance and comparable screens, then proposes changes for evidence-backed inconsistencies.

## Establish the expectation

1. Name the user task, region, state, observed result, expected result, and legitimate exceptions. Cite an approved example, a design contract, or a product decision. If intent is unresolved, show the options and identify the decision owner in the proposal.
2. Trace the task from entry to outcome. Inspect how users find an action, edit or cancel, save or recover, and return. Identify which fields are saved together and whether a change commits immediately or updates a draft for a later save.
3. Check for an existing rule before suggesting a new one. Call `get_reporting_guide` before using Bugspray MCP. Resolve the project from `.bugspray/ui-review.json` or `list_ui_review_projects`. Use `list_design_rules` to read the effective rule, its scope, revision, precedence, and any executable check. For layout, use the published blueprint discovery steps in [build-with-blueprints](../build-with-blueprints/SKILL.md). Keep the review advisory.

## Compare similar UI and explain map gaps

- Compare representative screens, regions, and modes at the same workflow state. Use the app map and source to find siblings, shared-component consumers, and different implementations of the same task. Use rendered comparisons when appearance or interaction matters. Capture comparable viewports with shareable fixture data and label any simulated change.
- For relevant gaps from the initial overview, propose the specific change in the app's owning registry and describe how the regenerated map should affect rule selection. Include neighboring modes that must stay outside the rule. Report gaps in evidence or ownership.
- Reuse an established layout or component where it fits. If a workflow or layout recurs and guidance is missing, flag **Pattern needed**. Propose the recurring user task, shared behavior or composition, examples, intentional exceptions, and the owner. Keep one-off defects with the owning route or component.

## Propose the smallest lasting mechanism

Prefer the first mechanism that reliably prevents or detects the issue. Pair mechanisms when prevention covers only part of the risk.

1. **Shared implementation or defaults.** Propose a component, semantic token, or default that makes the intended behavior automatic. Use the design system for portable primitives and the consuming app for product-specific behavior.
2. **Supported variants or definitions.** Propose constrained props, slots, or typed or validated workflow definitions when legitimate choices remain.
3. **Static check.** If the violation is visible in source, propose lint, type checking, or repository validation and name where it should run.
4. **Deterministic regression check.** If the violation must be observed at runtime, propose specific behavioral, accessibility, or geometry assertions. Use a visual baseline only where pixel comparison is necessary.
5. **Bugspray check.** Use a design rule for a matching component, region, or behavior and a blueprint checklist point for a requirement of a recurring page layout. Prefer an existing canonical probe or lint rule. If an executable check is missing, propose its implementation and report that automated verification is open.

For a proposed design rule, give the stable rule ID, owning set, priority, source, observable requirement, actionable fix, and `appliesTo` scope. Conditions match any listed kind by default. Use `match: "all"` when several kinds must hold together. Scope a prerequisite by an underlying capability so the review still reaches eligible screens when the prerequisite UI is missing. For example, scope a required actions menu to saved records that support removal. List dependencies and check the prerequisite first.

When a current rule conflicts with the proposal, distinguish inaccurate detection or scope from a product decision. Propose revising the effective rule in place when its intent changed. Include affected probes, lint, tests, and packages, and account for overlapping rules. Describe any unresolved decision with the proposal it affects.

## Verify the proposal where feasible

Use an existing working example, a violation, and an intentional variant to check the proposed boundary. Run existing focused checks where they apply. A local simulation may illustrate a proposed change when clearly labeled. Report what was observed and what still needs validation during implementation.

For a Bugspray rule, use the evidence and change-description guidance in [review-ui-before-push](../review-ui-before-push/SKILL.md). When there is real diff context, check detected regions, modes, and context gaps. Use a non-publishing submitted manifest override to test a candidate's selection when available. Preserve the other rules in the overridden set. Show selection in the intended scope and exclusion in the neighboring scope. Use `explain_rule_for_trace` when the reason is unclear. Distinguish the published rule from the draft result.

## Return the proposals

Use one numbered list with one entry per problem. Lead with the established pattern or flag **Pattern needed**. For each entry, describe the user-visible problem, proposed change, and expected behavior. Keep links to evidence, comparable examples, app-map gaps, verification limits, and open decisions with the problem they explain. Include a **Suggested rule** only when an ongoing check would help, with what it catches and why the existing checks miss it. End each entry with **Where this belongs**, naming the owner and mechanism.

### Example

1. **Use the shared detail action menu for saved-record removal.** The provider drawer displays Remove above the credential fields, while other saved-record drawers offer it under More actions. Propose using the existing menu and keeping the confirmation focused on the selected provider and any draft changes removal discards.
   - **Suggested rule.** Update the existing removal rule to select eligible detail regions even if the menu is missing. Check a saved provider, an unsaved provider setup, and a field-level removal action.
   - **Where this belongs.** The app owns the drawer, confirmation, map, and browser regression. Its Bugspray rule set owns the review scope.
