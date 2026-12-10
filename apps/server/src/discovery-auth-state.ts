import { encryptJson, first, run, statement, type BugsprayBindings } from "./cloudflare-storage.js";
import { HttpError } from "./validation.js";

const CONTEXT_LEASE_SECONDS = 180;
type StateBindings = Pick<BugsprayBindings, "DB" | "ARTIFACTS" | "BUGSPRAY_DATA_KEY">;

export type DiscoveryContextLease = {
  auth_profile_id: string;
  discovery_session_id: string;
  fence_token: string;
  session_state_version: number;
  expires_at: string;
};

/** Acquire one fenced sign-in lease for a live discovery owner; expired leases can be replaced. */
export async function acquireDiscoveryContextLease(
  db: D1Database,
  profileId: string,
  sessionId: string,
  now = Date.now()
): Promise<DiscoveryContextLease | null> {
  const timestamp = new Date(now).toISOString();
  const fence = crypto.randomUUID();
  const result = await run(db, `INSERT INTO auth_profile_context_leases
    (auth_profile_id, discovery_session_id, fence_token, session_state_version, expires_at)
    SELECT auth_profile_id, id, ?, auth_state_version, ? FROM discovery_sessions
    WHERE id = ? AND auth_profile_id = ? AND status IN ('starting', 'running')
      AND idle_expires_at > ? AND hard_expires_at > ?
    ON CONFLICT(auth_profile_id) DO UPDATE SET
      discovery_session_id = excluded.discovery_session_id, fence_token = excluded.fence_token,
      session_state_version = excluded.session_state_version, expires_at = excluded.expires_at
    WHERE auth_profile_context_leases.expires_at <= ?`,
  [fence, new Date(now + CONTEXT_LEASE_SECONDS * 1000).toISOString(),
    sessionId, profileId, timestamp, timestamp, timestamp]);
  if (!Number(result.meta.changes || 0)) return null;
  return first<DiscoveryContextLease>(db,
    "SELECT * FROM auth_profile_context_leases WHERE auth_profile_id = ? AND fence_token = ?",
    [profileId, fence]);
}

function currentLeaseSql() {
  return `EXISTS (SELECT 1 FROM auth_profile_context_leases AS lease
    JOIN discovery_sessions AS owner ON owner.id = lease.discovery_session_id
    WHERE lease.auth_profile_id = ? AND lease.discovery_session_id = ? AND lease.fence_token = ?
      AND lease.expires_at > ? AND owner.status IN ('starting', 'running')
      AND owner.idle_expires_at > ? AND owner.hard_expires_at > ?)`;
}

function leaseValues(lease: DiscoveryContextLease, now: number) {
  const timestamp = new Date(now).toISOString();
  return [lease.auth_profile_id, lease.discovery_session_id, lease.fence_token,
    timestamp, timestamp, timestamp];
}

/** Renew the exact live owner; a late heartbeat cannot revive an expired or replaced lease. */
export async function renewDiscoveryContextLease(
  db: D1Database,
  lease: DiscoveryContextLease,
  now = Date.now()
) {
  const result = await run(db, `UPDATE auth_profile_context_leases SET expires_at = ?
    WHERE auth_profile_id = ? AND fence_token = ? AND ${currentLeaseSql()}`,
  [new Date(now + CONTEXT_LEASE_SECONDS * 1000).toISOString(),
    lease.auth_profile_id, lease.fence_token, ...leaseValues(lease, now)]);
  return Number(result.meta.changes || 0) > 0;
}

/** Release only the caller's fence, preserving any successor that took over an expired lease. */
export async function releaseDiscoveryContextLease(db: D1Database, lease: DiscoveryContextLease) {
  const result = await run(db, `DELETE FROM auth_profile_context_leases
    WHERE auth_profile_id = ? AND discovery_session_id = ? AND fence_token = ?`,
  [lease.auth_profile_id, lease.discovery_session_id, lease.fence_token]);
  return Number(result.meta.changes || 0) > 0;
}

/** Consume a failure fence and its optional shared sign-in backoff together, exactly once. */
export async function failDiscoveryContextLease(
  db: D1Database,
  lease: DiscoveryContextLease,
  failure?: { error: string; failureLimit: number; blockMs: number }
) {
  const now = Date.now();
  const updates = failure ? [statement(db, `UPDATE auth_profiles
    SET status = 'expired', error = ?, reauth_failure_count = reauth_failure_count + 1,
      reauth_blocked_until = CASE WHEN reauth_failure_count + 1 >= ? THEN ? ELSE NULL END,
      updated_at = ? WHERE id = ? AND ${currentLeaseSql()}`,
  [failure.error, failure.failureLimit, new Date(now + failure.blockMs).toISOString(),
    new Date(now).toISOString(), lease.auth_profile_id, ...leaseValues(lease, now)])] : [];
  updates.push(statement(db, `DELETE FROM auth_profile_context_leases
    WHERE auth_profile_id = ? AND fence_token = ? AND ${currentLeaseSql()}`,
  [lease.auth_profile_id, lease.fence_token, ...leaseValues(lease, now)]));
  const results = await db.batch(updates);
  return Number(results.at(-1)?.meta?.changes || 0) > 0;
}

/**
 * Publish encrypted state only to its live discovery owner. The version and optional initialization
 * fence are checked in the same write, including after the asynchronous object upload.
 */
export async function persistDiscoveryAuthState(
  env: StateBindings,
  sessionId: string,
  expectedVersion: number,
  state: Record<string, unknown>,
  lease?: DiscoveryContextLease
) {
  if (lease && lease.discovery_session_id !== sessionId) throw new HttpError(409, "Authentication context owner differs.");
  const previous = await first<{ auth_state_object_key: string | null }>(env.DB,
    "SELECT auth_state_object_key FROM discovery_sessions WHERE id = ?", [sessionId]);
  const key = `auth/discovery/${sessionId}/${crypto.randomUUID()}.json.enc`;
  await env.ARTIFACTS.put(key, await encryptJson(env.BUGSPRAY_DATA_KEY, state), {
    httpMetadata: { contentType: "application/octet-stream" }
  });
  let published = false;
  try {
    const now = Date.now();
    const timestamp = new Date(now).toISOString();
    const updates = [statement(env.DB, `UPDATE discovery_sessions
      SET auth_state_object_key = ?, auth_state_version = auth_state_version + 1
      WHERE id = ? AND auth_state_version = ? AND status IN ('starting', 'running')
        AND idle_expires_at > ? AND hard_expires_at > ?
        ${lease ? `AND ${currentLeaseSql()}` : ""}`,
    [key, sessionId, expectedVersion, timestamp, timestamp, ...(lease ? leaseValues(lease, now) : [])])];
    if (lease) updates.push(statement(env.DB, `UPDATE auth_profiles
      SET reauth_failure_count = 0, reauth_blocked_until = NULL
      WHERE id = ? AND ${currentLeaseSql()}
        AND EXISTS (SELECT 1 FROM discovery_sessions WHERE id = ? AND auth_state_object_key = ?)`,
    [lease.auth_profile_id, ...leaseValues(lease, now), sessionId, key]));
    const results = await env.DB.batch(updates);
    published = Number(results[0].meta.changes || 0) > 0;
  } finally {
    if (!published) await env.ARTIFACTS.delete(key);
  }
  if (published && previous?.auth_state_object_key) await env.ARTIFACTS.delete(previous.auth_state_object_key);
  return published;
}

/** Keep failed deletions discoverable for retry; never delete a running session's private state. */
export async function cleanupDiscoveryAuthState(env: Pick<StateBindings, "DB" | "ARTIFACTS">, sessionId: string) {
  const row = await first<{ status: string; auth_state_object_key: string | null }>(env.DB,
    "SELECT status, auth_state_object_key FROM discovery_sessions WHERE id = ?", [sessionId]);
  if (!row || row.status !== "finished") return;
  await run(env.DB, "DELETE FROM auth_profile_context_leases WHERE discovery_session_id = ?", [sessionId]);
  if (!row.auth_state_object_key) return;
  await env.ARTIFACTS.delete(row.auth_state_object_key);
  await run(env.DB, `UPDATE discovery_sessions SET auth_state_object_key = NULL
    WHERE id = ? AND status = 'finished' AND auth_state_object_key = ?`, [sessionId, row.auth_state_object_key]);
}

/** Reclaim terminal/deleted owners, including objects left behind by an interrupted cleanup. */
export async function cleanupStaleDiscoveryAuthStates(env: Pick<StateBindings, "DB" | "ARTIFACTS">) {
  const objects = await env.ARTIFACTS.list({ prefix: "auth/discovery/", limit: 100 });
  for (const object of objects.objects) {
    const sessionId = object.key.split("/")[2];
    const owner = await first<{ status: string }>(env.DB,
      "SELECT status FROM discovery_sessions WHERE id = ?", [sessionId]);
    if (owner && owner.status !== "finished") continue;
    await env.ARTIFACTS.delete(object.key);
    await run(env.DB, `UPDATE discovery_sessions SET auth_state_object_key = NULL
      WHERE id = ? AND status = 'finished' AND auth_state_object_key = ?`, [sessionId, object.key]);
  }
}
