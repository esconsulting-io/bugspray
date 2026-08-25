export function nowIso() {
  return new Date().toISOString();
}

export function makeId(prefix: string) {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

export function findingSearchPattern(value: string): string | null {
  const pattern = `%${escapeLikePattern(value)}%`;
  return new TextEncoder().encode(pattern).byteLength <= 50 ? pattern : null;
}

export function findingSearchPatterns(value: string): { exact: string; tokens: string[] } | null {
  const query = value.trim().replace(/\s+/gu, " ");
  const exact = findingSearchPattern(query);
  if (!exact) return null;
  const tokens = [...new Map(query.split(" ").map((token) => [
    /^[\x00-\x7f]+$/.test(token) ? token.toLowerCase() : token,
    token
  ])).values()];
  // Preserve the former exact-phrase search when token expansion would exceed its bounded ceiling.
  if (tokens.length > 8) return { exact, tokens: [] };
  return { exact, tokens: tokens.map((token) => `%${escapeLikePattern(token)}%`) };
}

export const FINDING_SEARCH_MATCH_SQL = `NOT EXISTS (
  SELECT 1 FROM json_each(?) AS search
  WHERE NOT COALESCE(f.title LIKE search.value ESCAPE '\\'
    OR f.description LIKE search.value ESCAPE '\\'
    OR f.url LIKE search.value ESCAPE '\\'
    OR EXISTS (SELECT 1 FROM json_each(f.tags) AS tag WHERE tag.value LIKE search.value ESCAPE '\\'), 0)
)`;
export const FINDING_SEARCH_EXACT_MATCH_SQL = `(f.title LIKE ? ESCAPE '\\'
  OR f.description LIKE ? ESCAPE '\\'
  OR f.url LIKE ? ESCAPE '\\'
  OR EXISTS (SELECT 1 FROM json_each(f.tags) AS tag
    WHERE tag.value LIKE ? ESCAPE '\\'))`;
