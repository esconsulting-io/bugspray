import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { createWorkersAiSuiteSampler, type WorkersAiResponseObserver } from "./suite-planning-workers-ai-host.js";

// Official Wrangler API owns its normal OAuth sign-in. A minimal, task-isolated
// AI-only config avoids loading production bindings, user data or .env secrets.
// Initialize before calling the planner so auth/proxy setup is outside inference.
export async function createLocalSuiteSamplingHost(accountId: string, maxCalls = 1, onResponse?: WorkersAiResponseObserver) {
  z.string().regex(/^[a-f0-9]{32}$/).parse(accountId);
  const directory = await mkdtemp(path.join(tmpdir(), "bugspray-local-ai-"));
  let disposeProxy: (() => Promise<void>) | undefined;
  try {
    const configPath = path.join(directory, "wrangler.json");
    await writeFile(configPath, JSON.stringify({ name: "bugspray-selector-local-inference", account_id: accountId,
      compatibility_date: "2026-11-05", ai: { binding: "AI", remote: true } }), { mode: 0o600 });
    const { getPlatformProxy } = await import("wrangler");
    const startup = getPlatformProxy<{ AI: { run(model: string, body: unknown): Promise<unknown> } }>({ configPath, persist: false, envFiles: [] });
    const deadline = AbortSignal.timeout(20_000);
    let onExpiry: () => void = () => {};
    let expired = false;
    let platform: Awaited<typeof startup>;
    try {
      platform = await Promise.race([startup, new Promise<never>((_, reject) => {
        onExpiry = () => { expired = true; reject(new Error("local_ai_startup_timeout")); };
        deadline.addEventListener("abort", onExpiry, { once: true });
      })]);
    } finally {
      deadline.removeEventListener("abort", onExpiry);
      // Wrangler owns startup cancellation; dispose a late-created proxy rather
      // than retaining it after the caller has already failed closed.
      if (expired) void startup.then(value => value.dispose(), () => {}).catch(() => {});
    }
    disposeProxy = platform.dispose;
    const host = createWorkersAiSuiteSampler({ maxCalls, onResponse, invoke: (model, body) => platform.env.AI.run(model, body) });
    return { ...host, dispose: async () => { try { await platform.dispose(); } finally { await rm(directory, { recursive: true, force: true }); } } };
  } catch {
    try { await disposeProxy?.(); } finally { await rm(directory, { recursive: true, force: true }); }
    throw new Error("Local Workers AI host unavailable. Verify normal Wrangler sign-in and existing account AI access.");
  }
}
