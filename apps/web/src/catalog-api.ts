import { api } from "./api";
import type { CatalogMutation, Product, ProductList } from "@shared/catalog";
export const catalogApi = {
  list: (cursor: string | null, signal?: AbortSignal) => api<ProductList>(`/api/products${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`, { signal }),
  get: (id: string, signal?: AbortSignal) => api<Product>(`/api/products/${encodeURIComponent(id)}`, { signal }),
  save: (id: string | undefined, body: unknown) => api<CatalogMutation>(id ? `/api/products/${encodeURIComponent(id)}` : "/api/products", { method: id ? "PATCH" : "POST", body: JSON.stringify(body) })
};
