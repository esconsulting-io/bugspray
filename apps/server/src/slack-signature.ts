import { createHmac, timingSafeEqual } from "node:crypto";

/** Authenticates the exact bytes Slack signed and rejects requests older than five minutes. */
export function verifySlackSignature(secret: string | undefined, timestamp: string | null | undefined,
  signature: string | null | undefined, rawBody: Uint8Array, now = Date.now()) {
  if (!secret || !/^\d{10}$/.test(timestamp || "") || !/^v0=[a-f0-9]{64}$/.test(signature || "") ||
    Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
  const expected = "v0=" + createHmac("sha256", secret).update(`v0:${timestamp}:`).update(rawBody).digest("hex");
  return timingSafeEqual(Buffer.from(expected), Buffer.from(signature!));
}
