import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { preflightKeySchema, preflightSubmissionSchema } from "../../shared/preflight.js";
import { catalogMcpCall } from "./catalog-mcp-call.js";
import type { McpOAuthIdentity } from "./mcp-oauth.js";
import type { createPreflightReceipts } from "./preflight-receipts.js";

export type PreflightMcp = {
  actor: McpOAuthIdentity;
  receipts: ReturnType<typeof createPreflightReceipts>;
};

const refusals = new Map([
  ["preflight_fork", "Forks cannot submit receipts. Run normal CI."],
  ["preflight_unlinked_user", "No linked GitHub account for this workspace member. Ask the workspace owner to link it."],
  ["preflight_not_writer", "The linked GitHub account lacks repository write access. Tell the user and do not retry."],
  ["preflight_repository_not_installed", "Repository not installed in this workspace. Ask the owner to check the GitHub App installation."],
  ["preflight_disabled", "Receipts are disabled on the default branch. Run normal CI."],
  ["preflight_wrong_manifest", "The manifest path differs from repository policy. Rerun preflight with the configured manifest."],
  ["preflight_check_failed", "A check failed. Fix it and rerun preflight."],
  ["preflight_metadata_too_large", "Receipt metadata is too large (256 KiB maximum). Report it without dropping checks."]
]);

function httpStatus(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

type PreflightStage = "submit" | "inspect";

export function preflightDiagnostic(error: unknown, stage: PreflightStage) {
  const failure = error as { status?: unknown; httpStatus?: unknown } | null;
  const name = error instanceof Error ? error.name : "unknown";
  return {
    stage,
    name: ["Error", "TypeError", "RangeError", "AbortError", "TimeoutError"].includes(name) ? name : "unknown",
    status: httpStatus(failure?.httpStatus) ?? httpStatus(failure?.status)
  };
}

function preflightCall(stage: PreflightStage, operation: () => Promise<unknown>) {
  return catalogMcpCall(async () => {
    try {
      return await operation();
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      const missing = message.match(/^preflight_missing_check: (.+)$/);
      if (missing) throw new Error(`Required check missing: ${missing[1]}. Rerun the full preflight.`);
      const refusal = refusals.get(message);
      if (refusal) throw new Error(refusal);
      if (error instanceof z.ZodError || error instanceof SyntaxError) {
        throw new Error("Invalid preflight data or repository configuration. Ask the workspace owner to investigate.");
      }
      // Provider and database exceptions can include private details.
      console.error("Preflight MCP operation failed", preflightDiagnostic(error, stage));
      throw new Error("Bugspray could not verify the receipt. Check receipt status before retrying and rely on normal CI.");
    }
  });
}

export function registerPreflightTools(server: McpServer, { actor, receipts }: PreflightMcp) {
  server.registerTool("submit_preflight_receipt", {
    title: "Submit a passing preflight receipt",
    description: "After a successful local preflight on the merged tree, submit its results before pushing. Use full Git SHAs and lowercase SHA-256 digests. Include optional UTF-8 LCOV inline (16 MiB maximum, 256 KiB metadata, 40 MiB total request). If too large, report it without truncating. For forks or disabled receipts use normal CI. For an unlinked member, missing write access or missing installation, tell the user and do not retry. For failed or missing checks or a wrong manifest, fix the cause and rerun the full preflight.",
    inputSchema: preflightSubmissionSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
  }, input => preflightCall("submit", async () => {
    const { receipt, coveredChecks } = await receipts.recordWithChecks(actor, input);
    return { id: receipt.id, coveredChecks };
  }));

  server.registerTool("get_preflight_receipt", {
    title: "Check a preflight receipt before pushing",
    description: "Before pushing, confirm the latest receipt for owner/repo and the exact merged tree. Pass manifestDigest to require that digest too. Returns receipt details without raw coverage or private identity fields. On a miss, read the reasons and rerun preflight against the current base and manifest. If disabled, use normal CI. If not installed, tell the user and do not retry.",
    inputSchema: preflightKeySchema.partial({ manifestDigest: true }).extend({
      repository: preflightSubmissionSchema.shape.repository
    }),
    annotations: { readOnlyHint: true }
  }, input => preflightCall("inspect", () => receipts.inspect(input.repository, input.mergedTreeSha, input.manifestDigest)));
}
