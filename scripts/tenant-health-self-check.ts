import assert from "node:assert/strict";
import { verifyTenantHealth } from "./tenant-health.js";

const expected = "a".repeat(40);
const prior = "b".repeat(40);
const health = (releaseSha: string, tenantId = "test", header = "test") =>
  Response.json({ ok: true, tenantId, releaseSha }, { headers: { "x-bugspray-tenant": header } });

const waits: number[] = [];
const pause = async (ms: number) => { waits.push(ms); };
await verifyTenantHealth("test", expected, async () => health(waits.length ? expected : prior), pause);
assert.deepEqual(waits, [2000]);

waits.length = 0;
await assert.rejects(verifyTenantHealth("test", expected, async () => health(prior), pause), /did not converge/);
assert.deepEqual(waits, [2000, 4000, 8000, 16000]);

for (const response of [health(prior, "other"), health(prior, "test", "other"), health("invalid"),
  new Response(null, { status: 403 }), new Response("invalid")]) {
  waits.length = 0;
  await assert.rejects(verifyTenantHealth("test", expected, async () => response, pause), /verification failed/);
  assert.deepEqual(waits, []);
}
