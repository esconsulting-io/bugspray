import { setTimeout as delay } from "node:timers/promises";

// A newly published Worker can briefly serve the prior version. Only retry
// an authenticated, healthy response for the right tenant with a different SHA.
export async function verifyTenantHealth(
  id: string, expectedRelease: string, request: () => Promise<Response>,
  pause: (ms: number) => Promise<void> = delay
) {
  for (const wait of [0, 2000, 4000, 8000, 16000]) {
    if (wait) await pause(wait);
    const response = await request();
    const body = await response.json().catch(() => null) as { ok?: unknown; releaseSha?: unknown; tenantId?: unknown } | null;
    if (!response.ok || body?.ok !== true || body.tenantId !== id || response.headers.get("x-bugspray-tenant") !== id ||
        typeof body.releaseSha !== "string" || !/^[a-f0-9]{40}$/.test(body.releaseSha)) {
      throw new Error(`Tenant verification failed for ${id} (HTTP ${response.status}).`);
    }
    if (body.releaseSha === expectedRelease) return;
    console.warn(`${id} served ${body.releaseSha}, expected ${expectedRelease}.`);
  }
  throw new Error(`Tenant verification failed for ${id}: release did not converge to ${expectedRelease}.`);
}
