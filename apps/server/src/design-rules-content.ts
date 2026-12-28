import type { z } from "zod";
import { designRuleSchema, type DesignRule } from "../../shared/design-rules.js";
import type { RuleFieldChange, RuleSetRepository } from "../../shared/design-rule-sets.js";
import { CatalogError } from "./catalog-common.js";
import type { CatalogRow } from "./catalog-store.js";

export { maxRulesPerSet } from "../../shared/design-rules.js";

/** Like parseCatalog, but field errors are keyed by the full dotted path (`judge.criterion`, `rules.3.id`). */
export function parseDesignRules<T>(schema: z.ZodType<T>, value: unknown, prefix = ""): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const fieldErrors: Record<string, string[]> = {};
  for (const issue of result.error.issues) {
    const key = [prefix, ...issue.path.map(String)].filter(Boolean).join(".") || "rule";
    (fieldErrors[key] ??= []).push(issue.message);
  }
  throw new CatalogError(400, "validation", result.error.issues.map(i => i.message).join(" "), fieldErrors);
}
export const parseRule = (value: unknown) => parseDesignRules(designRuleSchema, value);

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(record).sort().filter(key => record[key] !== undefined).map(key => [key, canonical(record[key])]));
}
/** Sorted keys, undefined dropped: equal rules have equal text. This is what design_rules.rule_json stores. */
export const canonicalJson = (value: unknown) => JSON.stringify(canonical(value));

function leaves(value: unknown, prefix: string, out = new Map<string, unknown>()) {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) leaves(child, prefix ? `${prefix}.${key}` : key, out);
  } else if (value !== undefined && prefix) out.set(prefix, value);
  return out;
}
/** Field-level diff over dotted paths; arrays are compared whole. Absent fields are null. */
export function ruleDiff(before: unknown, after: unknown): RuleFieldChange[] {
  const a = leaves(before, ""), b = leaves(after, "");
  return [...new Set([...a.keys(), ...b.keys()])].sort()
    .filter(path => canonicalJson(a.get(path) ?? null) !== canonicalJson(b.get(path) ?? null))
    .map(path => ({ path, before: a.get(path) ?? null, after: b.get(path) ?? null }));
}

/** Stored canonical JSON back to schema key order. Stored rules were validated on write. */
export const storedRule = (json: unknown): DesignRule => designRuleSchema.parse(JSON.parse(String(json)));
export const storedJson = (json: unknown): DesignRule | null => json === null ? null : storedRule(json);

export async function designRuleHash(value: unknown) {
  return sha256Hex(new TextEncoder().encode(canonicalJson(value)));
}
/** Lowercase hex SHA-256 of bytes. */
export async function sha256Hex(bytes: Uint8Array) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
}

export function ruleSetRepository(row: CatalogRow): RuleSetRepository | null {
  if (row.repository === null || row.repository === undefined) return null;
  return { repository: String(row.repository), repositoryId: Number(row.repository_id), path: String(row.path), ...(row.branch === null ? {} : { branch: String(row.branch) }) };
}
export const repositoryColumns = (repository: RuleSetRepository | null) =>
  [repository?.repository ?? null, repository?.repositoryId ?? null, repository?.path ?? null, repository?.branch ?? null];
export const editStamps = (row: CatalogRow) =>
  ({ version: Number(row.version), author: String(row.author), createdAt: String(row.created_at), updatedAt: String(row.updated_at) });
