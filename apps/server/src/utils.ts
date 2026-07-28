export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

export function findingSearchPattern(value: string): string | null {
  const pattern = `%${escapeLikePattern(value)}%`;
  return new TextEncoder().encode(pattern).byteLength <= 50 ? pattern : null;
}
