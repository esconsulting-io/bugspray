import type { ReactNode } from "react";

/**
 * AFTable is data-driven: rows are opaque records and cell renderers receive
 * them untyped. These adapters keep the call sites typed without repeating a
 * cast in every column.
 */
export function tableRows<T>(rows: readonly T[]): Record<string, unknown>[] {
  return rows as unknown as Record<string, unknown>[];
}

export function tableCell<T>(render: (row: T) => ReactNode) {
  return (_value: unknown, row: Record<string, unknown>) => render(row as unknown as T);
}

export function tableRowId<T>(select: (row: T) => string) {
  return (row: Record<string, unknown>) => select(row as unknown as T);
}
