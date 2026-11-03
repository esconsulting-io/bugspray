import { z } from "zod";
import { base64Url } from "../../shared/crypto.js";
import { CatalogError } from "./catalog-common.js";
import type { CatalogRow } from "./catalog-store.js";

const cursorSchema = z.tuple([z.string(), z.string(), z.string()]);
export function catalogCursor(cursor: string | undefined, scope: string) {
  if (!cursor) return undefined;
  try {
    const bytes = Uint8Array.from(atob(cursor.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
    const after = cursorSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)));
    if (after[0] !== scope) throw new Error("Wrong catalog scope");
    return after;
  } catch { throw new CatalogError(400, "invalid_cursor", "This catalog page link is invalid. Return to the first page."); }
}
export function catalogPage<T>(rows: CatalogRow[], limit: number, scope: string, item: (row: CatalogRow) => T) {
  const page = rows.slice(0, limit), last = page.at(-1);
  return { items: page.map(item), nextCursor: rows.length > limit && last ? base64Url(new TextEncoder().encode(JSON.stringify([scope, last.name_key, last.id]))) : null };
}
