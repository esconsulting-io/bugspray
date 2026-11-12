import { z } from "zod";
import { HttpError } from "./validation.js";
import { validateClaudeRoutineUrl } from "./slack-fix-settings.js";

/** Routine fire has no idempotency key. Never automatically retry a response with an uncertain outcome. */
export async function launchClaudeFix(url: string, token: string, prompt: string) {
  if (Array.from(prompt).length > 65_536) throw new HttpError(422, "This finding exceeds Claude's routine prompt limit. Use a local handoff or shorten the report before retrying.");
  const response = await fetch(new Request(validateClaudeRoutineUrl(url), {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(20_000),
    headers: { Authorization: `Bearer ${token}`, "anthropic-version": "2026-10-21", "Content-Type": "application/json" },
    body: JSON.stringify({ text: prompt })
  }));
  if (!response.ok) throw new HttpError(response.status >= 400 && response.status < 500 ? 422 : 502, `Claude returned HTTP ${response.status}.`);
  const result = z.object({ claude_code_session_id: z.string().min(1), claude_code_session_url: z.string().url() }).parse(await response.json());
  const sessionUrl = new URL(result.claude_code_session_url);
  if (sessionUrl.origin !== "https://claude.ai" || sessionUrl.username || sessionUrl.password || sessionUrl.search || sessionUrl.hash ||
    sessionUrl.pathname !== `/code/${result.claude_code_session_id}`) throw new Error("Claude returned an invalid session URL.");
  return { agentId: result.claude_code_session_id, runId: result.claude_code_session_id, agentUrl: sessionUrl.href };
}
