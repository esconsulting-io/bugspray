import assert from "node:assert/strict";
export async function checkAreaAdapter(api: (path: string, init?: RequestInit) => Promise<unknown>) {
  const save = (path: string, method: string, body: unknown) => api(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) as Promise<{ result: { id: string }; replayed: boolean }>;
  const product = await save("/products", "POST", { requestId: "adapter-parent", name: "Adapter parent" });
  const parent = product.result.id;
  const input = { requestId: "adapter-area", name: "Navigation" };
  const created = await save(`/products/${parent}/areas`, "POST", input);
  assert.equal((await save(`/products/${parent}/areas`, "POST", input)).replayed, true);
  const id = created.result.id;
  const read = await api(`/product-areas/${id}?productId=${parent}`) as { productId: string; author: string; version: number };
  assert.equal(read.productId, parent); assert.ok(read.author); assert.equal(read.version, 1);
  await save(`/product-areas/${id}`, "PATCH", { requestId: "adapter-edit", expectedVersion: 1, name: "Renamed navigation" });
  assert.equal((await api(`/products/${parent}/areas`) as { items: { name: string }[] }).items[0].name, "Renamed navigation");
  assert.equal((await api(`/products/${parent}`) as { areaCount: number }).areaCount, 1);
  await assert.rejects(api(`/product-areas/${id}?productId=wrong`));
  await assert.rejects(save(`/product-areas/${id}`, "PATCH", { requestId: "adapter-stale", expectedVersion: 1, name: "Stale" }));
  return { parent, id };
}
