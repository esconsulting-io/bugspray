import { api } from "./api";
import type { CatalogMutation, Product, ProductList, ProductArea, ProductAreaList } from "@shared/catalog";
export const catalogApi = {
  listAreas: (productId: string, cursor: string | null, signal?: AbortSignal) => api<ProductAreaList>(`/api/products/${encodeURIComponent(productId)}/areas${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`, { signal }),
  getArea: (id: string, productId?: string, signal?: AbortSignal) => api<ProductArea>(`/api/product-areas/${encodeURIComponent(id)}${productId ? `?productId=${encodeURIComponent(productId)}` : ""}`, { signal }),
  saveArea: (productId: string, id: string | undefined, body: unknown) => api<CatalogMutation>(id ? `/api/product-areas/${encodeURIComponent(id)}` : `/api/products/${encodeURIComponent(productId)}/areas`, { method: id ? "PATCH" : "POST", body: JSON.stringify(body) }),
  list: (cursor: string | null, signal?: AbortSignal) => api<ProductList>(`/api/products${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`, { signal }),
  get: (id: string, signal?: AbortSignal) => api<Product>(`/api/products/${encodeURIComponent(id)}`, { signal }),
  save: (id: string | undefined, body: unknown) => api<CatalogMutation>(id ? `/api/products/${encodeURIComponent(id)}` : "/api/products", { method: id ? "PATCH" : "POST", body: JSON.stringify(body) })
};
