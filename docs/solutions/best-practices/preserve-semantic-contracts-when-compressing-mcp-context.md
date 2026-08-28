---
title: Preserve semantic contracts when compressing MCP context
date: 2026-08-28
category: best-practices
module: bugspray-mcp
problem_type: best_practice
component: tooling
severity: medium
applies_when:
  - "Compressing agent-facing MCP guidance or tool-schema descriptions"
  - "Replacing detailed prompt requirements with canonical references"
  - "Adding regression checks for agent-facing instructions"
tags:
  - mcp
  - context-optimization
  - semantic-contracts
  - self-checks
  - playwright
---

# Preserve semantic contracts when compressing MCP context

## Context

PR #288 merged as `perf(mcp): remove another 847 fixed context tokens` after consolidating repeated guide and schema prose. A follow-up audit found that most consolidation was sound, but a few shortened sentences kept the topic while losing decision-making detail. The pending restoration preserves the consolidation strategy while adding focused schema-property and guide-section checks for the restored contracts.

The safe optimization was giving each repeated rule one canonical owner. The unsafe part was treating nearby wording as equivalent when a quantifier, evidence boundary, calibration rule, or runtime distinction had disappeared.

## Guidance

Treat each context reduction as a contract transformation. For every shortened rule, preserve its actor, trigger, scope, required action, exceptions, and protected observable. A related phrase elsewhere in the guide is insufficient if it does not carry those semantics where the agent makes the decision.

Keep exact language when it changes agent behavior:

- Recorded evidence requires the winning rendered locator to be scrolled into view and checked with `expect(evidence).toBeInViewport({ ratio: 1 })`; DOM visibility alone does not prove the evidence appears in the video (`apps/server/src/mcp.ts:102`, `apps/server/src/mcp.ts:149`).
- Severity guidance needs one-decimal scores, precise bands, within-band calibration by impact breadth, reliability, and recovery cost, plus an explicit ban on inflation from implementation complexity, noisy logs, or artifact volume (`apps/server/src/mcp.ts:89`, `apps/server/src/mcp.ts:309`).
- Each submitted reproduction step maps to exactly one sequential `Repro N` block. Removing “exactly” weakens a one-to-one contract into a loose association (`apps/server/src/mcp.ts:105`, `apps/server/src/mcp.ts:311`).

Do not restore old prose merely because it was more detailed. First compare it with current runtime behavior. For example, Bugspray may retain unsuccessful-run video for diagnostics, so the accurate contract is that passed-validation video is authoritative—not that video exists only after validation succeeds (`apps/shared/video.ts:65`, `apps/server/src/mcp.ts:152`). Similarly, a repeated run can exercise rerunnability without proving cleanup succeeded in every runtime path; unsupported guarantees should stay removed.

Protect the surviving contracts at their ownership boundary:

- Check field guidance against the serialized schema property that owns it, such as `severity` or `reproSteps`.
- Extract the relevant guide section before checking video or deterministic-repro rules.
- Keep token measurement and semantic completeness as separate acceptance gates.

## Why This Matters

Agent-facing guidance is executable intent. A lossy rewrite changes what agents submit, how they score impact, and whether visual evidence proves a claim even though the server still builds and the guide still contains familiar keywords.

Whole-guide phrase checks provide false confidence because a phrase can survive in the wrong section or without its operative condition. The focused checks in `apps/server/src/mcp-self-check.ts:425` and `apps/server/src/mcp-self-check.ts:490` instead pin field-specific and section-specific meaning while still permitting legitimate consolidation.

## When to Apply

- Shortening MCP resources, tool descriptions, schemas, prompts, or operational playbooks for token cost.
- Moving a detailed rule to one canonical section and replacing other copies with references.
- Reviewing a token-reduction diff that claims no behavioral change.
- Restoring guidance after a compression audit.

## Examples

Safe consolidation: keep the full durable-outcome contract once, then instruct both terminal branches to apply that gate. The reference remains valid because it preserves the same scope and decision boundary.

Lossy compression: replace the viewport assertion with “prove the viewer can read it.” The sentence sounds equivalent but removes the machine-checkable viewport condition and the distinction between DOM visibility and recorded visibility.

Overstated restoration: re-add “video is retained only after validation succeeds.” This restores a historical sentence, not the product's actual contract, because diagnostic video may also be retained.

## Related

- PR #288: `perf(mcp): remove another 847 fixed context tokens`
- `apps/server/src/mcp.ts`
- `apps/server/src/mcp-self-check.ts`
- `apps/shared/video.ts`
