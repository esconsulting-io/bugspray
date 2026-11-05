# Local Workers AI sampling host

`pnpm planning:ai` advertises MCP sampling to the shipped Bugspray server and
calls registered `plan_pr_suites` (or `plan_and_save_pr_suites` with `--save`).
Preparation, freshness checks, semantic validation and strict server-side plan
persistence stay on the existing path. Nothing approves or dispatches tests.

Verify normal `pnpm exec wrangler whoami` access to the intended account, with
existing Workers AI permission. The local host uses Wrangler's supported
`getPlatformProxy` AI binding with an explicit account, temporary AI-only config,
`persist:false` and `envFiles:[]`. It does not read/export tokens, load production
bindings or user databases, create credentials, expand scopes, or deploy a
persistent Worker. Initialize the host before invoking the planner; dispose it
afterward. Inference runs remotely on Cloudflare, including during local use.

```sh
BUGSPRAY_URL=https://your-bugspray.example pnpm planning:ai \
  --repository example/application --pr 123 --candidate <full-head-sha> \
  --account <existing-cloudflare-account-id> --save
```

Use the normal MCP API connection environment (`QA_SUITE_TOKEN` and existing
Cloudflare Access client configuration when required). Do not put tokens in
arguments or committed files. A caller using another existing authorized API
adapter can register the same planning tool and attach the same sampling host.

The fixed endpoint is `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, verified with
Cloudflare's model catalog/schema. It accepts bounded text generation with `max_tokens`, has a
24,000-token context, and lists $0.293/M input and $2.253/M output tokens. Every
serialized request byte, including the schema in the system instruction, is conservatively charged as
one input-token unit; input plus requested output must fit that context. At the
maximum 2,048 output tokens, the resulting list-price bound is under $0.012 per
attempt. Default one-call budget; trusted integrations can explicitly set up to
ten calls (under $0.12 at these rates). No retries, billing changes, or quota
guarantees. Published prices/free allocation can change; verify before expanding
the budget. Actual usage is retained separately from these conservative bounds.

This is direct text generation, not an agent harness. The adapter constructs
only system/user messages, `max_tokens`, temperature, stream and documented
`response_format: {type:"json_object"}` fields. The exact proposal schema is
supplied in the system instruction and strictly validated locally.
It omits tools/functions and has no tool executor or model filesystem
access. Even tool-shaped model output is rejected data, never executed. The
45-second inference deadline, strict schema, completion/usage checks, response
byte limit and pre/post freshness checks fail closed into conservative fallback.
The AI binding does not expose provider cancellation; cancellation stops waiting
and discards late output, but the one already-capped inference may still consume
quota. Hitting the generation limit is treated as incomplete, with no retry. The original
15-second inference deadline rejected a real complete-input attempt; the finite
45-second bound accommodates remote inference without changing source-provider,
authentication, approval or preview-readiness deadlines.

Reusable interfaces:

```ts
const host = await createLocalSuiteSamplingHost(accountId, 1);
try {
  const result = await runPreparedSuitePlanner(prepare, host.sampler, persistence);
} finally {
  await host.dispose();
}
```

`createWorkersAiSuiteSampler({invoke,maxCalls})` also accepts a trusted existing
AI binding/transport. The invocation receives only the fixed model and constructed
request, plus a cancellation signal. It must not register/execute tools or retry.
Historical evaluation can supply frozen schema-validated preparation and omit
persistence. Label that reconstruction explicitly; never represent it as a current
server plan. Never include outcomes or known-bug labels in model evidence.

The CLI prints `{result,host,isError}`. Host evidence records requested endpoint
model, a separately recorded provider model label when returned (`null` otherwise),
reserved-call/provider-invocation/completion counts, safe request/response digests, latency and actual usage.
The plan uses the provider's model label when available, otherwise the requested
endpoint identifier. Neither label claims an immutable weight version.
No private provider error or authentication is returned.

Trusted diagnostic callers can optionally supply a response observer to capture
a bounded, inert copy of actual provider text and metering before validation.
Keep such evidence private (mode `0600`) and label it untrusted/unadmitted until
validation succeeds. Observers receive no request credentials or provider
exceptions; mutating their copy cannot change the admitted response. Replaying
that captured response can debug parsing without another inference call, but is
not a new model invocation or fresh live-plan result.

| Result field | Meaning |
| --- | --- |
| `proposal` | Raw schema-validated recommendation, or null after model/freshness failure. Semantic rejection can still appear in `plan.plannerIssues`. |
| `plan.selectedSuites` | Effective deterministic result, including mandatory smoke and conservative broadening, with reason sources. |
| `plan.observationSuiteIds` | Full inventory that must run during evaluation. |
| `diagnostics` | Safe planner failure codes. |
| `persistence` | Server-revalidated store result when saving; no execution authority. |

Prompt version `registered-suites-v3` distinguishes a proposal instance from its
validation schema. Its model-only input projection removes duplicate provider
patch/acceptance arrays only when every entry has an exact collector evidence ID
and byte-identical full summary already present in `input.evidence`. All source
texts, paths, IDs, digests, gaps and completeness remain available; unmatched
content stays in full. The original prepared input, identity, policy and
persistence submission are unchanged. This lossless projection fits the
supported 24,000-context JSON Mode model without truncating evidence.

The collector always adds `unknown_impact`; pilot inputs can also carry
`missing_service`. These broaden selection. A narrower raw proposal therefore
does not imply savings in effective suites. Full-suite evaluation stays required.
`pnpm test:planning` checks host failures and boundaries without network/model calls.
Keep live completion/persistence evidence separate from deterministic tests.

Codex CLI authentication was investigated, but its documented interface did not
establish both a zero-tool surface and a generation token cap. It is not used by
this host; post-hoc tool/token rejection alone is insufficient.

Sources: [Wrangler platform proxy](https://developers.cloudflare.com/workers/wrangler/api/#getplatformproxy),
[model schema and pricing](https://developers.cloudflare.com/workers-ai/models/llama-3.3-70b-instruct-fp8-fast/),
[AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/).
