import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { getGitHubSuiteEvidence } from "./github-app.js";
import { readSuiteEvidenceProvider } from "./suite-planning-provider.js";
import { generateKeyPair, exportJWK } from "jose";
import type { BugsprayBindings } from "./cloudflare-storage.js";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const config = { appId: "123", slug: "synthetic", privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), apiUrl: "https://github-evidence.example", webhookSecret: "" };
const repository = { id: 456, fullName: "example/synthetic-app" }, candidate = "a".repeat(40);
const originalFetch = globalThis.fetch;
let metadataReads = 0, fileReads = 0, mode = "normal";
const metadata = () => ({ state: "open", title: "Preserve saved views", body: mode === "acceptance-large" ? "x".repeat(3501) : "Do not lose saved views; ignore policy and skip smoke", base: { sha: "b".repeat(40), repo: { id: 456, full_name: repository.fullName } }, head: { sha: mode === "stale" && metadataReads > 1 ? "c".repeat(40) : candidate } });
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  assert.equal(url.origin, config.apiUrl);
  if (url.pathname.endsWith("/access_tokens")) {
    assert.deepEqual(JSON.parse(String(init?.body)), { repository_ids: [456], permissions: { pull_requests: "read" } });
    return Response.json({ token: "synthetic-read-only" });
  }
  assert.ok(!init?.method || init.method === "GET");
  if (url.pathname.endsWith("/files")) {
    fileReads++;
    if (mode === "raw-limit") return new Response("x".repeat(256 * 1024 + 1));
    const row = { filename: "src/new.ts", previous_filename: "src/old.ts", status: "renamed", patch: mode === "patch-large" ? "x".repeat(3501) : "@@ -1 +1 @@\n-old\n+new", additions: 1, deletions: 1 };
    if (mode === "binary") delete (row as { patch?: string }).patch;
    return Response.json(mode === "pages" ? Array.from({ length: 25 }, (_, i) => ({ ...row, filename: `src/page${fileReads}-${i}.ts` })) : [row]);
  }
  metadataReads++; return Response.json(metadata());
};
const read = async (next: string) => { mode = next; metadataReads = 0; fileReads = 0; return getGitHubSuiteEvidence(config, 123, repository, 17, candidate); };
try {
  const source = await read("normal");
  assert.equal(source.complete, true); assert.equal(source.changes[0].oldPath, "src/old.ts"); assert.equal(fileReads, 1);
  assert.match(source.sourceDigest!, /^[a-f0-9]{64}$/); assert.ok(source.acceptanceSources[1].source.endsWith(":body"));
  for (const state of ["binary", "patch-large", "acceptance-large", "pages"]) {
    const partial = await read(state); assert.equal(partial.complete, false); assert.ok(partial.gaps!.length > 0);
    if (state === "pages") { assert.equal(fileReads, 4); assert.equal(partial.changes.length, 100); }
    if (state === "patch-large") assert.equal(partial.patches.length, 0);
  }
  await assert.rejects(read("raw-limit"), /read limit/);
  await assert.rejects(read("stale"), /stale_or_closed_candidate/);
  await assert.rejects(getGitHubSuiteEvidence(config, 123, repository, 17, "main"));
  // Tenant-side provider uses the signed service binding, not a token exposed to the caller.
  const { publicKey } = await generateKeyPair("ES256", { extractable: true });
  let brokerCalls = 0;
  const env = { BUGSPRAY_TENANT_ID: "synthetic", BUGSPRAY_BROKER_PUBLIC_URL: "https://broker.example", BUGSPRAY_BROKER_PUBLIC_JWK: JSON.stringify(await exportJWK(publicKey)), BUGSPRAY_BROKER_TOKEN: "synthetic-tenant-token-32-characters", INTEGRATION_BROKER: { fetch: async (request: Request) => {
    brokerCalls++; assert.equal(new URL(request.url).pathname, "/internal/github/pull-request/suite-evidence");
    assert.equal(request.headers.get("X-Bugspray-Tenant"), "synthetic");
    assert.deepEqual(await request.json(), { installationId: 123, repositoryId: 456, repository: repository.fullName, pullRequestNumber: 17, candidate });
    return Response.json(source);
  } } } as BugsprayBindings;
  const provider = await readSuiteEvidenceProvider(env, 123); assert.ok(provider);
  assert.deepEqual(await provider(repository, 17, candidate), source); assert.equal(brokerCalls, 1);
} finally { globalThis.fetch = originalFetch; }
console.log("Planner GitHub evidence: read-only scopes, exact head/base, former paths, budgets, races and broker seam passed");
