import type {
  BlueprintCheck, BlueprintCheckSummary, BlueprintDetail, BlueprintKind, BlueprintList, BlueprintRevision, BlueprintScreen,
  archiveBlueprintSchema, createBlueprintSchema, discardDraftSchema, publishBlueprintSchema, recheckBlueprintCheckSchema, restoreBlueprintSchema,
  returnBlueprintCheckSchema, saveDraftSchema
} from "@shared/blueprints";
import { useEffect, useState } from "react";
import type { z } from "zod";
import { api, ApiError } from "../api";

export type CreateBlueprint = z.infer<typeof createBlueprintSchema>;
export type SaveDraft = z.infer<typeof saveDraftSchema>;
export type DiscardDraft = z.infer<typeof discardDraftSchema>;
export type PublishBlueprint = z.infer<typeof publishBlueprintSchema>;
export type ArchiveBlueprint = z.infer<typeof archiveBlueprintSchema>;
export type RestoreBlueprint = z.infer<typeof restoreBlueprintSchema>;
export type ReturnCheck = z.infer<typeof returnBlueprintCheckSchema>;
export type RecheckCheck = z.infer<typeof recheckBlueprintCheckSchema>;
export type BlueprintStatusFilter = "active" | "archived" | "suggested";
export type CheckPage = { items: BlueprintCheckSummary[]; nextCursor: string | null };

/** Every Blueprints read and write the web app makes; the HTTP client and the development fixtures both implement it. */
export type BlueprintClient = {
  list(filter: { status?: BlueprintStatusFilter; kind?: BlueprintKind }, signal?: AbortSignal): Promise<BlueprintList>;
  get(id: string, signal?: AbortSignal): Promise<BlueprintDetail>;
  create(body: CreateBlueprint): Promise<BlueprintDetail>;
  saveDraft(id: string, body: SaveDraft): Promise<BlueprintDetail>;
  discardDraft(id: string, body: DiscardDraft): Promise<BlueprintDetail>;
  publish(id: string, body: PublishBlueprint): Promise<BlueprintDetail>;
  archive(id: string, body: ArchiveBlueprint): Promise<BlueprintDetail>;
  restore(id: string, body: RestoreBlueprint): Promise<BlueprintDetail>;
  revisions(id: string, signal?: AbortSignal): Promise<BlueprintRevision[]>;
  screens(id: string, signal?: AbortSignal): Promise<BlueprintScreen[]>;
  checks(id: string, query: { route?: string; limit?: number; cursor?: string | null }, signal?: AbortSignal): Promise<CheckPage>;
  failedChecks(id: string, days: number, signal?: AbortSignal): Promise<BlueprintCheckSummary[]>;
  check(checkId: string, signal?: AbortSignal): Promise<BlueprintCheck>;
  /** Sends a check back to the agent with a note (replacing an earlier one); answers with the check. */
  returnCheck(checkId: string, body: ReturnCheck): Promise<BlueprintCheck>;
  /** Re-checks the screen against another blueprint; answers with the new check. */
  recheck(checkId: string, body: RecheckCheck): Promise<BlueprintCheck>;
  /** Uploads a png, jpeg or webp image of at most 2 MiB as a new example asset. */
  uploadAsset(image: Blob): Promise<{ assetId: string }>;
  assetUrl(assetId: string): string;
};

const path = (id: string, rest = "") => `/api/blueprints/${encodeURIComponent(id)}${rest}`;
const json = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body) });

export const httpBlueprintClient: BlueprintClient = {
  list: (filter, signal) => {
    const query = new URLSearchParams();
    if (filter.status) query.set("status", filter.status);
    if (filter.kind) query.set("kind", filter.kind);
    return api(`/api/blueprints${query.size ? `?${query}` : ""}`, { signal });
  },
  get: (id, signal) => api(path(id), { signal }),
  create: (body) => api("/api/blueprints", json("POST", body)),
  saveDraft: (id, body) => api(path(id, "/draft"), json("PUT", body)),
  discardDraft: (id, body) => api(path(id, "/draft"), json("DELETE", body)),
  publish: (id, body) => api(path(id, "/publish"), json("POST", body)),
  archive: (id, body) => api(path(id, "/archive"), json("POST", body)),
  restore: (id, body) => api(path(id, "/restore"), json("POST", body)),
  revisions: (id, signal) => api(path(id, "/revisions"), { signal }),
  screens: (id, signal) => api(path(id, "/screens"), { signal }),
  checks: (id, query, signal) => {
    const params = new URLSearchParams();
    if (query.route) params.set("route", query.route);
    if (query.limit) params.set("limit", String(query.limit));
    if (query.cursor) params.set("cursor", query.cursor);
    return api(path(id, `/checks${params.size ? `?${params}` : ""}`), { signal });
  },
  failedChecks: (id, days, signal) => api(path(id, `/failed-checks?days=${days}`), { signal }),
  check: (checkId, signal) => api(`/api/blueprint-checks/${encodeURIComponent(checkId)}`, { signal }),
  returnCheck: (checkId, body) => api(`/api/blueprint-checks/${encodeURIComponent(checkId)}/return`, json("POST", body)),
  recheck: (checkId, body) => api(`/api/blueprint-checks/${encodeURIComponent(checkId)}/recheck`, json("POST", body)),
  // The asset route takes the raw image bytes; api() would otherwise label the body as JSON.
  uploadAsset: (image) => api("/api/blueprint-assets", { method: "POST", body: image, headers: { "Content-Type": image.type } }),
  assetUrl: (assetId) => `/api/blueprint-assets/${encodeURIComponent(assetId)}`
};

/* ----------------------------------------------------------------------------------------------
 * Source selection
 * -------------------------------------------------------------------------------------------- */

export type BlueprintSource = "server" | "fixtures";
const FIXTURE_FLAG = "bugspray:blueprint-fixtures";

/** The server's catch-all answer for an /api path nothing handles, i.e. a build without the Blueprints routes. */
export const isMissingRoute = (error: unknown) => error instanceof ApiError && error.status === 404 && error.message === "API route not found.";

function fixturesForced() {
  try {
    return window.localStorage.getItem(FIXTURE_FLAG) === "on";
  } catch {
    return false;
  }
}

let chosen: Promise<{ source: BlueprintSource; client: BlueprintClient }> | null = null;
let resolved: BlueprintClient | null = null;

/** An example asset's image URL; data read through blueprintApi has already settled which source to ask. */
export const blueprintAssetUrl = (assetId: string) => (resolved ?? httpBlueprintClient).assetUrl(assetId);

/**
 * Decides once per page load where Blueprints data comes from, so one screen never mixes server and sample data.
 * Development builds fall back to the synthetic fixtures while the server has no Blueprints routes (or when
 * localStorage `bugspray:blueprint-fixtures` is "on"); production builds always use the server.
 */
function resolveClient() {
  chosen ??= (async () => {
    if (!import.meta.env.DEV) return { source: "server" as const, client: httpBlueprintClient };
    const useFixtures = fixturesForced() || await httpBlueprintClient.list({}).then(() => false, (error) => {
      if (isMissingRoute(error)) return true;
      // Any other failure belongs to the server; let the page report it on its own read.
      return false;
    });
    if (!useFixtures) return { source: "server" as const, client: httpBlueprintClient };
    const { fixtureBlueprintClient } = await import("./blueprint-fixtures");
    return { source: "fixtures" as const, client: fixtureBlueprintClient };
  })();
  return chosen;
}

const call = <K extends keyof BlueprintClient>(name: K) =>
  (async (...args: unknown[]) => {
    const { client } = await resolveClient();
    resolved = client;
    return (client[name] as (...rest: unknown[]) => unknown)(...args);
  }) as unknown as BlueprintClient[K];

/** The Blueprints client for the current source; see resolveClient. */
export const blueprintApi: Omit<BlueprintClient, "assetUrl"> = {
  list: call("list"),
  get: call("get"),
  create: call("create"),
  saveDraft: call("saveDraft"),
  discardDraft: call("discardDraft"),
  publish: call("publish"),
  archive: call("archive"),
  restore: call("restore"),
  revisions: call("revisions"),
  screens: call("screens"),
  checks: call("checks"),
  failedChecks: call("failedChecks"),
  check: call("check"),
  returnCheck: call("returnCheck"),
  recheck: call("recheck"),
  uploadAsset: call("uploadAsset")
};

/** Which source Blueprints pages read from, once known; pages show a "Sample data" tag for fixtures. */
export function useBlueprintSource() {
  const [source, setSource] = useState<BlueprintSource | null>(null);
  useEffect(() => {
    let live = true;
    void resolveClient().then((resolved) => { if (live) setSource(resolved.source); });
    return () => { live = false; };
  }, []);
  return source;
}
