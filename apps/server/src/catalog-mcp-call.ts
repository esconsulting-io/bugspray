export async function catalogMcpCall(operation: () => Promise<unknown>) {
  try { const result = await operation() as Record<string, unknown>; return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result }; }
  catch (error) {
    const e = error as Error & { status?: number; code?: string; fieldErrors?: unknown; conflict?: unknown };
    const result = { error: e.message, ...(e.status ? { status: e.status } : {}), ...(e.code ? { code: e.code } : {}), ...(e.fieldErrors ? { fieldErrors: e.fieldErrors } : {}), ...(e.conflict ? { conflict: e.conflict } : {}) };
    return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result };
  }
}
