import assert from "node:assert/strict";
import type { McpActivity } from "@shared/types";
import { hasMatchingPriorValidation, mcpActivityFindingPath } from "./App.js";

const event = (toolName: string, status: McpActivity["status"], createdAt: string) => ({
  toolName,
  status,
  createdAt,
  scriptSha256: "a".repeat(64)
}) as McpActivity;
const priorValidation = event("validate_repro_script", "success", "2026-07-20T10:00:00.000Z");
const submission = event("submit_finding", "success", "2026-07-20T10:01:00.000Z");
const laterValidation = event("validate_repro_script", "success", "2026-07-20T10:02:00.000Z");
const failedValidation = event("validate_repro_script", "error", "2026-07-20T09:59:00.000Z");

assert.equal(hasMatchingPriorValidation([priorValidation], submission), true);
assert.equal(hasMatchingPriorValidation([laterValidation], submission), false);
assert.equal(hasMatchingPriorValidation([failedValidation], submission), false);
assert.equal(hasMatchingPriorValidation([priorValidation], { ...submission, scriptSha256: "b".repeat(64) }), false);
assert.equal(mcpActivityFindingPath({ findingId: "finding_ee403", findingPublicNumber: 247 }), "/findings/247");
assert.equal(mcpActivityFindingPath({ findingId: "finding_ee403", findingPublicNumber: null }), "/findings/finding_ee403");

console.log("MCP activity self-check passed");
