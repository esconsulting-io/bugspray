import { api } from "./api";
import type { CatalogMutation, Product, ProductList, ProductArea, ProductAreaList, WorkflowDetail, WorkflowList } from "@shared/catalog";
export const catalogApi = {
  createWorkflow: (areaId: string, body: unknown) => api<CatalogMutation>(`/api/product-areas/${encodeURIComponent(areaId)}/workflows`, { method: "POST", body: JSON.stringify(body) }),
  getWorkflow: (id: string, productId: string, signal?: AbortSignal) => api<WorkflowDetail>(`/api/product-workflows/${encodeURIComponent(id)}?productId=${encodeURIComponent(productId)}`, { signal }),
  listWorkflows: (productId: string, areaId: string, cursor: string | null, signal?: AbortSignal) => api<WorkflowList>(`/api/product-workflows?${new URLSearchParams({ productId, areaId, ...(cursor ? { cursor } : {}) })}`, { signal }),
  listAreas: (productId: string, cursor: string | null, signal?: AbortSignal) => api<ProductAreaList>(`/api/products/${encodeURIComponent(productId)}/areas${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`, { signal }),
  getArea: (id: string, productId?: string, signal?: AbortSignal) => api<ProductArea>(`/api/product-areas/${encodeURIComponent(id)}${productId ? `?productId=${encodeURIComponent(productId)}` : ""}`, { signal }),
  saveArea: (productId: string, id: string | undefined, body: unknown) => api<CatalogMutation>(id ? `/api/product-areas/${encodeURIComponent(id)}` : `/api/products/${encodeURIComponent(productId)}/areas`, { method: id ? "PATCH" : "POST", body: JSON.stringify(body) }),
  list: (cursor: string | null, signal?: AbortSignal) => api<ProductList>(`/api/products${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`, { signal }),
  get: (id: string, signal?: AbortSignal) => api<Product>(`/api/products/${encodeURIComponent(id)}`, { signal }),
  save: (id: string | undefined, body: unknown) => api<CatalogMutation>(id ? `/api/products/${encodeURIComponent(id)}` : "/api/products", { method: id ? "PATCH" : "POST", body: JSON.stringify(body) })
};
