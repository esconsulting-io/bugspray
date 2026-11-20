export async function catalogMcpCall(operation: () => Promise<unknown>) {
  try { const result = await operation() as Record<string, unknown>; return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result }; }
  catch (error) {
    const e = error as Error & { status?: number; code?: string; fieldErrors?: unknown; conflict?: unknown };
    const result = { error: e.message, ...(e.status ? { status: e.status } : {}), ...(e.code ? { code: e.code } : {}), ...(e.fieldErrors ? { fieldErrors: e.fieldErrors } : {}), ...(e.conflict ? { conflict: e.conflict } : {}) };
    return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result };
  }
}

/** The in-process HTTP API an MCP tool calls, as hosts hand it to register*Tools. */
export type CatalogMcpApi = (path: string, init?: RequestInit) => Promise<unknown>;

/** One API request; a body is sent as JSON. */
export function sendJson(api: CatalogMcpApi, method: string, path: string, body?: unknown) {
  return api(path, body === undefined ? { method } : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

/** `?key=value&…` for the defined fields of a tool input, or "" when none are set. */
export function searchQuery(input: Record<string, unknown>) {
  const query = new URLSearchParams(Object.entries(input).filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)])).toString();
  return query ? `?${query}` : "";
}
