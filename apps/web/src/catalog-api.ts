import type { CurrentWorkflowBatch, ExactDefinitionBatch } from "@shared/catalog-retrieval";
import { api } from "./api";
import type { CatalogMutation, Product, ProductList, ProductArea, ProductAreaList, WorkflowDetail, WorkflowList, WorkflowDefinitionDetail, WorkflowDefinitionList } from "@shared/catalog";
export const catalogApi = {
  resolveCurrentWorkflows: (productId: string, workflowIds: string[], signal?: AbortSignal) => api<CurrentWorkflowBatch>("/api/product-workflows/resolve-current", { method: "POST", body: JSON.stringify({ productId, workflowIds }), signal }),
  resolveWorkflowDefinitions: (productId: string, references: { workflowId: string; definitionId: string }[], signal?: AbortSignal) => api<ExactDefinitionBatch>("/api/product-workflows/resolve-definitions", { method: "POST", body: JSON.stringify({ productId, references }), signal }),
  entityLifecycle: (id: string, area: boolean, action: "archive" | "restore", body: unknown) => api<CatalogMutation>(`/api/${area ? "product-areas" : "products"}/${encodeURIComponent(id)}/${action}`, { method: "POST", body: JSON.stringify(body) }),
  lifecycle: (id: string, action: "move" | "archive" | "restore", body: unknown) => api<CatalogMutation>(`/api/product-workflows/${encodeURIComponent(id)}/${action}`, { method: "POST", body: JSON.stringify(body) }),
  updateWorkflow: (id: string, body: unknown) => api<CatalogMutation>(`/api/product-workflows/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) }),
  getDefinition: (id: string, definitionId: string, signal?: AbortSignal) => api<WorkflowDefinitionDetail>(`/api/product-workflows/${encodeURIComponent(id)}/definitions/${encodeURIComponent(definitionId)}`, { signal }),
  listDefinitions: (id: string, cursor: string | null, signal?: AbortSignal) => api<WorkflowDefinitionList>(`/api/product-workflows/${encodeURIComponent(id)}/definitions?${new URLSearchParams({ limit: "20", ...(cursor ? { cursor } : {}) })}`, { signal }),
  createWorkflow: (areaId: string, body: unknown) => api<CatalogMutation>(`/api/product-areas/${encodeURIComponent(areaId)}/workflows`, { method: "POST", body: JSON.stringify(body) }),
  getWorkflow: (id: string, productId: string, signal?: AbortSignal) => api<WorkflowDetail>(`/api/product-workflows/${encodeURIComponent(id)}?productId=${encodeURIComponent(productId)}`, { signal }),
  listWorkflows: (productId: string, areaId: string | undefined, cursor: string | null, signal?: AbortSignal, includeArchived = false, query?: string) => api<WorkflowList>(`/api/product-workflows?${new URLSearchParams({ productId, ...(areaId ? { areaId } : {}), ...(query ? { query } : {}), ...(cursor ? { cursor } : {}), ...(includeArchived ? { includeArchived: "true" } : {}) })}`, { signal }),
  listAreas: (productId: string, cursor: string | null, signal?: AbortSignal, includeArchived = false) => api<ProductAreaList>(`/api/products/${encodeURIComponent(productId)}/areas${cursor || includeArchived ? "?" : ""}${new URLSearchParams({ ...(cursor ? { cursor } : {}), ...(includeArchived ? { includeArchived: "true" } : {}) })}`, { signal }),
  getArea: (id: string, productId?: string, signal?: AbortSignal) => api<ProductArea>(`/api/product-areas/${encodeURIComponent(id)}${productId ? `?productId=${encodeURIComponent(productId)}` : ""}`, { signal }),
  saveArea: (productId: string, id: string | undefined, body: unknown) => api<CatalogMutation>(id ? `/api/product-areas/${encodeURIComponent(id)}` : `/api/products/${encodeURIComponent(productId)}/areas`, { method: id ? "PATCH" : "POST", body: JSON.stringify(body) }),
  list: (cursor: string | null, signal?: AbortSignal, includeArchived = false) => api<ProductList>(`/api/products${cursor || includeArchived ? "?" : ""}${new URLSearchParams({ ...(cursor ? { cursor } : {}), ...(includeArchived ? { includeArchived: "true" } : {}) })}`, { signal }),
  get: (id: string, signal?: AbortSignal) => api<Product>(`/api/products/${encodeURIComponent(id)}`, { signal }),
  save: (id: string | undefined, body: unknown) => api<CatalogMutation>(id ? `/api/products/${encodeURIComponent(id)}` : "/api/products", { method: id ? "PATCH" : "POST", body: JSON.stringify(body) })
};
