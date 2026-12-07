import { z } from "zod";
import { MODEL_LIMITS, estimatedTokens, suiteProposalBodySchema, type SuiteSampler } from "./suite-planning-model.js";
import { planningDigest } from "./suite-planning.js";

// This endpoint's current documented schema supports bounded text generation.
// Do not silently change the model, endpoint or price assumptions.
// 2026-12-07: moved from llama-3.3-70b-instruct-fp8-fast (24k context: the agentflow suite catalog alone did not
// fit, so every plan fell back to all suites) to gpt-oss-120b, which AI review already runs live: 128k context,
// JSON mode, $0.35/M in, $0.75/M out. It answers in the OpenAI-style { choices } envelope.
export const WORKERS_AI_SUITE_MODEL = "@cf/openai/gpt-oss-120b";
const contextTokens = 128_000;
export type WorkersAiSuiteRequest = {
  messages: { role: "system" | "user"; content: string }[];
  max_tokens: number; temperature: 0; stream: false;
  response_format: { type: "json_object" };
};
export type WorkersAiSuiteInvoker = (model: typeof WORKERS_AI_SUITE_MODEL, body: WorkersAiSuiteRequest, signal: AbortSignal) => Promise<unknown>;
export type WorkersAiResponseObserver = (response: unknown, provenance: { requestDigest: string; requestedModel: string; elapsedMs: number }) => Promise<void>;
const samplingRequestSchema = z.object({ systemPrompt: z.string().min(1), includeContext: z.literal("none"),
  messages: z.tuple([z.object({ role: z.literal("user"), content: z.object({ type: z.literal("text"), text: z.string() }).strict() }).strict()]),
  maxTokens: z.number().int().min(1).max(MODEL_LIMITS.outputTokens), temperature: z.literal(0).optional(),
  modelPreferences: z.object({ costPriority: z.number(), speedPriority: z.number() }).strict().optional() }).strict();
// The real endpoint also returns cache/neuron accounting. Whitelist just the
// required numeric counters; unknown accounting never becomes public metadata.
export const workersAiUsageSchema = z.object({ prompt_tokens: z.number().int().nonnegative(), completion_tokens: z.number().int().positive(), total_tokens: z.number().int().positive().optional() });
const usageSchema = workersAiUsageSchema;
/** One OpenAI-style choice; a tool call is rejected outright (nothing here can execute one). Shared with AI review. */
export const workersAiChoicesSchema = z.array(z.object({ finish_reason: z.string().nullable().optional(),
  message: z.object({ content: z.string().nullable().optional(), tool_calls: z.array(z.unknown()).max(0).nullable().optional() }).optional() })).min(1).max(1);
// The supported JSON Mode endpoint includes an OpenAI-style envelope in
// addition to response/usage. Whitelist metering/provenance; keep the proposal
// itself strict rather than rejecting legitimate transport metadata.
const resultSchema = z.object({ response: z.union([z.string(), suiteProposalBodySchema]).optional(), usage: usageSchema,
  model: z.string().trim().min(1).max(200).optional(), id: z.string().min(1).max(200).optional(),
  choices: workersAiChoicesSchema.optional(),
  tool_calls: z.array(z.unknown()).max(0).optional() });

// The answer is `response` (legacy envelope) or the single choice's message content (OpenAI-style envelope).
const answerOf = (record: { response?: unknown; choices?: unknown }): unknown => record.response
  ?? (Array.isArray(record.choices) ? (record.choices[0] as { message?: { content?: unknown } } | undefined)?.message?.content : undefined);
// JSON mode answers are bare JSON; exactly one surrounding code fence is tolerated, nothing else.
const decodeAnswer = (text: string) => JSON.parse(/^\s*```(?:json)?\s*\n([\s\S]*?)\n\s*```\s*$/.exec(text)?.[1] ?? text);

// The caller supplies an authorized binding/transport, never credentials in model
// input. This is direct text generation, not an agent harness: no tools/functions
// are registered, transmitted, fetched or executed, even for adversarial evidence.
export function createWorkersAiSuiteSampler(options: { invoke: WorkersAiSuiteInvoker; maxCalls?: number; onResponse?: WorkersAiResponseObserver }) {
  const maxCalls = z.number().int().min(1).max(10).parse(options.maxCalls ?? 1);
  const evidence: { provider: string; requestedModel: string; reportedModel: string | null; calls: number; providerCalls: number; completions: number;
    attempts: { requestDigest: string; maxTokens: number; requestBytes: number; elapsedMs: number; status: string; failureStage?: string; providerFailureKind?: string;
      responseShape?: { keys: string[]; responseType: string; usageType: string; usageKeys: string[]; numericUsage: Record<string, number>; responseBytes?: number; proposalSchemaValid: boolean };
      usage?: z.infer<typeof usageSchema>; responseDigest?: string; reportedModel?: string; providerResponseId?: string }[] } = {
    provider: "cloudflare-workers-ai", requestedModel: WORKERS_AI_SUITE_MODEL, reportedModel: null, calls: 0, providerCalls: 0, completions: 0, attempts: []
  };
  const sampler = { createMessage: async (raw: unknown, extra?: { signal?: AbortSignal }) => {
    const request = samplingRequestSchema.parse(raw);
    if (evidence.calls >= maxCalls) throw new Error("workers_ai_call_budget_exhausted");
    // The shipped system instruction already supplies the exact JSON schema.
    // This endpoint is on the provider's documented JSON Mode supported list.
    // Request an object; the full strict proposal schema is enforced locally.
    const body: WorkersAiSuiteRequest = { messages: [{ role: "system", content: request.systemPrompt }, { role: "user", content: request.messages[0].content.text }],
      max_tokens: request.maxTokens, temperature: 0, stream: false, response_format: { type: "json_object" } };
    const requestBytes = new TextEncoder().encode(JSON.stringify(body)).length;
    // Estimate input tokens from UTF-8 bytes (including JSON schema/transport
    // overhead). Reject oversized input, never truncate evidence.
    if (requestBytes > MODEL_LIMITS.requestBytes || estimatedTokens(requestBytes) + request.maxTokens > contextTokens) throw new Error("workers_ai_input_budget_exhausted");
    const signal = extra?.signal ? AbortSignal.any([extra.signal, AbortSignal.timeout(MODEL_LIMITS.timeoutMs)]) : AbortSignal.timeout(MODEL_LIMITS.timeoutMs);
    signal.throwIfAborted();
    // Reserve synchronously before hashing: concurrent requests cannot both
    // observe the same remaining call slot and exceed the provider budget.
    evidence.calls++;
    const attempt: (typeof evidence.attempts)[number] = { requestDigest: await planningDigest(body), maxTokens: request.maxTokens, requestBytes, elapsedMs: 0, status: "started" };
    evidence.attempts.push(attempt);
    const started = Date.now();
    let onAbort: () => void = () => {};
    let stage = "provider";
    try {
      signal.throwIfAborted();
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error("workers_ai_aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
      // Hashing above yields; an abort during that yield must prevent disclosure,
      // not merely race the result after a new provider call has already started.
      signal.throwIfAborted();
      evidence.providerCalls++;
      const upstream = await Promise.race([options.invoke(WORKERS_AI_SUITE_MODEL, body, signal), aborted]);
      signal.throwIfAborted();
      stage = "response_shape";
      const serialized = JSON.stringify(upstream);
      if (new TextEncoder().encode(serialized).length > MODEL_LIMITS.responseBytes + 4096) throw new Error("workers_ai_response_budget_exhausted");
      // Normalize binding proxies to inert JSON before inspecting/parsing them.
      const decoded = JSON.parse(serialized);
      const knownFields = ["response", "usage", "model", "id", "choices", "tool_calls"];
      const value: unknown = decoded && typeof decoded === "object"
        ? Object.fromEntries(knownFields.filter(key => key in decoded).map(key => [key, decoded[key]])) : decoded;
      // Trusted opt-in diagnostics receive only bounded provider response data,
      // never credentials, requests or exceptions. A separate copy cannot mutate
      // the response subsequently admitted by this host.
      if (options.onResponse) await Promise.race([options.onResponse(structuredClone(value), { requestDigest: attempt.requestDigest, requestedModel: WORKERS_AI_SUITE_MODEL, elapsedMs: Date.now() - started }), aborted]);
      if (value && typeof value === "object") {
        const record = value as Record<string, unknown>;
        const usage = record.usage && typeof record.usage === "object" ? record.usage as Record<string, unknown> : {};
        let proposalSchemaValid = false;
        const answer = answerOf(record);
        try { proposalSchemaValid = suiteProposalBodySchema.safeParse(typeof answer === "string" ? decodeAnswer(answer) : answer).success; } catch { /* Syntax failures are diagnostic data only. */ }
        attempt.responseShape = { keys: Object.keys(record).filter(key => /^[a-z_]{1,30}$/.test(key)).slice(0,20), responseType: typeof answer, usageType: typeof record.usage,
          usageKeys: Object.keys(usage).filter(key => /^[a-z_]{1,30}$/.test(key)).slice(0,20),
          numericUsage: Object.fromEntries(["prompt_tokens", "completion_tokens", "total_tokens"].flatMap(key => typeof usage[key] === "number" && Number.isFinite(usage[key]) ? [[key, usage[key] as number]] : [])),
          ...(typeof answer === "string" ? { responseBytes: new TextEncoder().encode(answer).length } : {}), proposalSchemaValid };
      }
      const result = resultSchema.parse(value);
      attempt.usage = result.usage;
      if (result.model) { attempt.reportedModel = result.model; evidence.reportedModel = result.model; }
      if (result.id) attempt.providerResponseId = result.id;
      stage = "usage";
      // Check the envelope's terminal reason when supplied; legacy binding
      // responses expose only text/usage. Complete JSON below the cap is always
      // required, and generation-limit hits fail closed.
      if (result.choices?.some(choice => choice.finish_reason !== "stop") || result.usage.completion_tokens >= request.maxTokens || result.usage.prompt_tokens > requestBytes || (result.usage.total_tokens !== undefined && result.usage.total_tokens !== result.usage.prompt_tokens + result.usage.completion_tokens)) throw new Error("workers_ai_usage_or_completion_invalid");
      stage = "proposal";
      const answer = answerOf(result);
      if (answer === undefined || answer === null) throw new Error("workers_ai_response_missing");
      const proposal = suiteProposalBodySchema.parse(typeof answer === "string" ? decodeAnswer(answer) : answer);
      const text = JSON.stringify(proposal);
      if (new TextEncoder().encode(text).length > Math.min(MODEL_LIMITS.responseBytes, request.maxTokens)) throw new Error("workers_ai_response_budget_exhausted");
      attempt.responseDigest = await planningDigest(proposal);
      signal.throwIfAborted();
      attempt.status = "accepted"; evidence.completions++;
      // Preserve a provider-reported model label when present. This is still an
      // alias, not a claim about an immutable weight/version identifier.
      return { model: result.model ?? WORKERS_AI_SUITE_MODEL, role: "assistant", stopReason: "endTurn", content: { type: "text", text } };
    } catch (error) {
      attempt.failureStage = stage;
      if (stage === "provider") {
        const message = error instanceof Error ? error.message : "";
        attempt.providerFailureKind = /json.?mode|json.?schema|response_format/i.test(message) ? "structured_output" : /permission|unauthorized|forbidden|authentication/i.test(message) ? "authorization" : /quota|rate.?limit/i.test(message) ? "quota" : "unavailable";
      }
      attempt.status = signal.aborted ? "aborted" : "unavailable_or_invalid";
      // Never propagate private provider exceptions, tokens or source payloads.
      throw new Error("workers_ai_sampling_unavailable_or_invalid");
    } finally { attempt.elapsedMs = Date.now() - started; signal.removeEventListener("abort", onAbort); }
  } } as SuiteSampler;
  return { sampler, evidence };
}
