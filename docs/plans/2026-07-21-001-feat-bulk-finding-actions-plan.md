---
title: Bulk Finding Actions - Plan
type: feat
date: 2026-07-21
topic: bulk-finding-actions
artifact_contract: ctx-unified-plan/v1
artifact_readiness: requirements-only
product_contract_source: ctx-brainstorm
execution: code
---

# Bulk Finding Actions - Plan

## Goal Capsule

- **Objective:** Let a user act on several findings at once without permanently adding selection controls to the Findings table.
- **Product authority:** Confirmed product decisions from the bulk-actions brainstorm.
- **Open blockers:** None.

---

## Product Contract

### Summary

Add an explicit selection mode to the Findings page and expose bulk triage, issue-creation, and repro actions for findings selected from the current page.

### Problem Frame

Findings can currently be handled one at a time.
Repeating the same status, severity, archive, issue-creation, or repro action across several findings creates avoidable work, while permanently visible checkboxes would add noise to the table's normal browsing state.

### Key Decisions

- **Selection is a temporary mode.** A Select control reveals checkboxes only while the user is selecting findings.
- **Selection is page-scoped.** Select all applies only to the findings visible on the current page, preventing unexpectedly large operations across filtered results.
- **External issues remain finding-specific.** A bulk issue action creates one Linear or GitHub issue per eligible finding rather than combining findings into one issue.
- **Bulk dismiss does not collect feedback.** Users can dismiss selected findings without entering a shared or per-finding explanation.
- **High-impact actions are confirmed.** Dismissal, archive, issue creation, and repro runs show the selected count before they begin.

### Requirements

**Selection mode**

- R1. The Findings page provides a Select control while the table is in its normal browsing state.
- R2. Entering selection mode reveals a checkbox for every visible finding and a header checkbox for selecting or clearing the current page.
- R3. While selection mode is active, clicking a finding row toggles its selection instead of opening its detail page.
- R4. Selection mode shows the selected count and provides a clear way to exit and clear the selection.
- R5. Changing the page or active filters clears the selection so no selected finding is hidden from the user.

**Bulk actions**

- R6. A user can apply any available finding status, including Dismissed, to the selection.
- R7. Bulk dismissal does not require false-positive feedback.
- R8. A user can apply a severity to the selection.
- R9. A user can archive the selection.
- R10. A user can choose Linear or GitHub and create one external issue for each eligible selected finding.
- R11. A user can run repro tests for each eligible selected finding.

**Safety and results**

- R12. The action bar identifies the number of selected findings before an action begins.
- R13. Dismissal, archive, external issue creation, and repro runs require confirmation that includes the affected count.
- R14. An action proceeds for eligible findings even when other selected findings are ineligible.
- R15. When an action finishes, the selection clears and the user sees counts for succeeded, skipped, and failed findings.
- R16. A failed or skipped finding includes enough information for the user to understand why it was not changed.

### Key Flows

```mermaid
flowchart TB
  A[Browse findings] -->|Select| B[Selection mode]
  B --> C[Select visible findings]
  C --> D[Choose bulk action]
  D --> E{Confirmation required?}
  E -->|Yes| F[Confirm affected count]
  E -->|No| G[Run action]
  F --> G
  G --> H[Show succeeded, skipped, and failed counts]
  H --> A
  B -->|Exit| A
```

- F1. **Select findings**
  - **Trigger:** The user activates Select on the Findings page.
  - **Steps:** Checkboxes appear; the user selects individual rows or the current page; the selected count updates.
  - **Outcome:** The selected findings are ready for a bulk action.
  - **Covers:** R1-R5, R12.
- F2. **Apply a bulk action**
  - **Trigger:** The user chooses an action from the selection bar.
  - **Steps:** The product requests confirmation when required, applies the action to eligible findings, and records skipped or failed outcomes.
  - **Outcome:** Selection clears and a result summary explains the outcome.
  - **Covers:** R6-R16.

### Acceptance Examples

- AE1. **Covers R1-R4, R12.** Given the user is browsing findings, when they activate Select and choose three rows, then checkboxes are visible and the action bar reports three selected findings.
- AE2. **Covers R2, R5.** Given findings are selected on one page, when the user changes the page or filters, then the previous selection is cleared.
- AE3. **Covers R6, R7, R13.** Given several findings are selected, when the user chooses Dismissed and confirms the affected count, then the findings are dismissed without a feedback prompt.
- AE4. **Covers R10, R13-R16.** Given selected findings include one that already has an issue and one eligible finding, when the user creates issues, then the eligible finding receives its own issue and the existing-issue finding is reported as skipped.
- AE5. **Covers R11, R13-R16.** Given selected findings include findings with and without runnable repros, when the user confirms Run repro, then eligible repros begin and ineligible findings are reported as skipped.
- AE6. **Covers R9, R13, R15.** Given findings are selected, when the user confirms Archive, then the action reports its outcome and clears the selection.

### Scope Boundaries

- Selecting every finding across multiple pages or every result matching the current filters is deferred.
- A combined Linear or GitHub issue containing several findings is not included.
- Bulk-action history or a separate background-job dashboard is not included; the immediate result summary is the feedback surface.

### Dependencies and Assumptions

- Action availability follows each finding's existing eligibility and the workspace's configured integrations.
- The selection limit is the number of findings visible on the current page.

### Sources and Research

- `apps/web/src/App.tsx` contains the current Findings table, pagination, and per-finding actions.
- `apps/server/src/index.ts` contains the current finding-list and per-finding mutation behavior.
