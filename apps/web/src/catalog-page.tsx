import { WorkflowBrowser } from "./catalog-workflow-browser";
import { ArchiveBanner, EntityActions } from "./catalog-entity-actions";
import { AreaWorkflows } from "./catalog-workflow-page";
import { AFField, AFFieldError, AFFieldLabel, AFModal } from "@useagentflow/ui/react/primitives";
import { ArrowRight, Pencil, Plus } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { createProductSchema, type Product, type ProductList, type ProductArea, type ProductAreaList } from "@shared/catalog";
import { ApiError, errorMessage } from "./api";
import { catalogApi } from "./catalog-api";
import { Button, Card, CardContent, CardHeader, CardTitle, EmptyState, Input, Skeleton, TextArea } from "./components/ui";

export function ProductsView({ data, onChanged, canAuthor = false }: { data: ProductList; onChanged?: () => void; canAuthor?: boolean }) {
  return !data.items.length ? <EmptyState>No products yet. Create a product to start your application catalog.</EmptyState> : <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
    {data.items.map(product => <Card key={product.id} className="min-w-0"><CardHeader><CardTitle><Link className="break-words hover:underline focus-visible:underline" to={`/products/${encodeURIComponent(product.id)}`}>{product.name}</Link></CardTitle></CardHeader><CardContent><p className="whitespace-pre-wrap break-words text-sm text-slate-600">{product.description || "No description added."}</p><ArchiveBanner record={product} />{canAuthor && onChanged && <EntityActions record={product} onSaved={onChanged} />}<p className="mt-3 text-sm">{product.areaCount} active areas · {product.workflowCount} active workflows</p><Link className="mt-5 inline-flex items-center gap-2 text-sm font-semibold hover:underline" to={`/products/${encodeURIComponent(product.id)}`}>View product <ArrowRight size={14} aria-hidden="true" /></Link></CardContent></Card>)}
  </div>;
}

export function CatalogPage({ canAuthor = true }: { canAuthor?: boolean }) {
  const { productId, areaId } = useParams();
  const [areas, setAreas] = useState<ProductAreaList | null>(null), [area, setArea] = useState<ProductArea | null>(null), [creatingArea, setCreatingArea] = useState(false);
  const [params, setParams] = useSearchParams();
  const cursor = params.get("cursor"), includeArchived = params.get("includeArchived") === "true";
  const listCursor = productId ? params.get("areaCursor") : cursor;
  const pageParams = (cursor?: string) => { const next = new URLSearchParams(params); const key = productId ? "areaCursor" : "cursor"; next.delete(key); if (cursor) next.set(key, cursor); return next; };
  const [data, setData] = useState<ProductList | null>(null), [product, setProduct] = useState<Product | null>(null);
  const [loading, setLoading] = useState(true), [error, setError] = useState(""), [revision, refresh] = useState(0), [editing, setEditing] = useState(false);
  const navigate = useNavigate();
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError(""); setData(null); setProduct(null); setAreas(null); setArea(null); setEditing(false); setCreatingArea(false);
    void (productId ? Promise.all([catalogApi.get(productId, controller.signal).then(setProduct), areaId ? catalogApi.getArea(areaId, productId, controller.signal).then(setArea) : catalogApi.listAreas(productId, listCursor, controller.signal, includeArchived).then(setAreas)]) : catalogApi.list(listCursor, controller.signal, includeArchived).then(setData))
      .catch(e => { if (!controller.signal.aborted) setError(errorMessage(e)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [productId, areaId, listCursor, includeArchived, revision]);
  const editable = canAuthor && (areaId ? area?.capabilities.canUpdateArea : productId ? product?.capabilities.canUpdateProduct : data?.capabilities.canCreateProduct);
  return <div className="mx-auto max-w-6xl space-y-6">
    {productId && <nav aria-label="Catalog breadcrumb" className="flex flex-wrap gap-2 text-sm"><Link className="hover:underline" to="/products">Products</Link><span aria-hidden="true">/</span>{areaId ? <><Link className="hover:underline" to={`/products/${encodeURIComponent(productId)}`}>{product?.name || "Product"}</Link><span aria-hidden="true">/</span><span aria-current="page">{area?.name || "Area"}</span></> : <span aria-current="page">{product?.name || "Product"}</span>}</nav>}

    <div className="flex flex-wrap items-start justify-between gap-4"><div className="min-w-0"><p className="text-xs font-semibold uppercase tracking-wider text-slate-500">Product catalog</p><h1 className="mt-1 break-words text-2xl font-semibold">{areaId ? area?.name || "Area" : productId ? product?.name || "Product" : "Products"}</h1>{!productId && <p className="mt-2 text-sm text-slate-600">The applications your team builds and tests.</p>}</div>{editable && <Button onClick={() => setEditing(true)}>{productId ? <Pencil size={14} aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />}{areaId ? "Edit area" : productId ? "Edit product" : "New product"}</Button>}</div>
    {!productId && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={includeArchived} onChange={e => setParams(e.target.checked ? { includeArchived: "true" } : {})} />Include archived records</label>}
    {(area || product) && <><ArchiveBanner record={(area || product)!} />{canAuthor && <EntityActions key={`${(area || product)!.id}:${(area || product)!.version}`} record={(area || product)!} area={Boolean(area)} onSaved={() => refresh(n => n + 1)} />}</>}
    {loading ? <div role="status" aria-label="Loading products" className="space-y-3"><Skeleton className="h-24 w-full" /><Skeleton className="h-24 w-full" /></div> : error ? <Card><CardContent className="space-y-4 pt-6"><p role="alert">{error}</p><Button variant="secondary" onClick={() => refresh(n => n + 1)}>Retry</Button>{listCursor && <Button variant="ghost" onClick={() => setParams(pageParams())}>First page</Button>}</CardContent></Card> : area ? <><Card><CardHeader><CardTitle>About this area</CardTitle></CardHeader><CardContent><p className="whitespace-pre-wrap break-words text-slate-600">{area.description || "No description added."}</p><p className="mt-5 text-sm">{area.workflowCount} active workflows</p><p className="mt-3 text-xs text-slate-500">Updated {new Date(area.updatedAt).toLocaleDateString()} · Version {area.version}</p></CardContent></Card><AreaWorkflows product={product!} area={area} canAuthor={canAuthor} onChanged={() => refresh(n => n + 1)} /></> : product ? <>
      <Card><CardHeader><CardTitle>About this product</CardTitle></CardHeader><CardContent><p className="whitespace-pre-wrap break-words text-slate-600">{product.description || "No description added."}</p><p className="mt-5 text-xs text-slate-500">Updated {new Date(product.updatedAt).toLocaleDateString()} · Version {product.version}</p></CardContent></Card>
      <WorkflowBrowser product={product} canAuthor={canAuthor} onChanged={() => refresh(n => n + 1)} />
      <section className="space-y-4" aria-label="Product areas"><div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-lg font-semibold">Areas · {product.areaCount}</h2>{canAuthor && product.capabilities.canCreateArea && <Button onClick={() => setCreatingArea(true)}><Plus size={14} aria-hidden="true" />New area</Button>}</div><p className="text-sm text-slate-500">{product.workflowCount} active workflows in this product</p>{areas && <AreasView data={areas} canAuthor={canAuthor} onChanged={() => refresh(n => n + 1)} />}<div className="flex gap-3">{listCursor && <Button variant="secondary" onClick={() => setParams(pageParams())}>First page</Button>}{areas?.nextCursor && <Button variant="secondary" onClick={() => setParams(pageParams(areas.nextCursor!))}>Next page</Button>}</div></section>
      <p className="text-sm text-slate-500">Use this product’s link or stable ID to retrieve the same record through MCP.</p>
    </> : data ? <><ProductsView data={data} canAuthor={canAuthor} onChanged={() => refresh(n => n + 1)} /><div className="flex gap-3">{listCursor && <Button variant="secondary" onClick={() => setParams(pageParams())}>First page</Button>}{data.nextCursor && <Button variant="secondary" onClick={() => setParams(pageParams(data.nextCursor!))}>Next page</Button>}</div></> : null}
    {!loading && !error && !editable && !((area || product)?.effectiveArchived) && <p className="text-sm text-slate-500">You can browse products. Your current access does not allow editing.</p>}
    {(editing || creatingArea) && <ProductForm product={creatingArea ? undefined : area || product || undefined} areaProductId={areaId || creatingArea ? productId : undefined} onClose={() => { setEditing(false); setCreatingArea(false); }} onSaved={id => { setEditing(false); setCreatingArea(false); if (areaId === id) refresh(n => n + 1); else if (areaId || creatingArea) navigate(`/products/${encodeURIComponent(productId!)}/areas/${encodeURIComponent(id)}`); else if (productId === id) refresh(n => n + 1); else navigate(`/products/${encodeURIComponent(id)}`); }} />}
  </div>;
}

export function ProductForm({ product, areaProductId, onClose, onSaved }: { areaProductId?: string; product?: Product; onClose: () => void; onSaved: (id: string) => void }) {
  const label = areaProductId ? "area" : "product";
  const uid = useId(), nameRef = useRef<HTMLInputElement>(null), busyRef = useRef(false);
  const [name, setName] = useState(product?.name || ""), [description, setDescription] = useState(product?.description || "");
  const [base, setBase] = useState(product), [busy, setBusy] = useState(false), [error, setError] = useState(""), [fields, setFields] = useState<Record<string, string[]>>({}), [stale, setStale] = useState(false), [latest, setLatest] = useState(false);
  const request = useRef<{ key: string; id: string } | null>(null);
  async function save() {
    if (busyRef.current || stale) return;
    const parsed = createProductSchema.safeParse({ requestId: "validation", name, description: description || null });
    if (!parsed.success) {
      setFields(Object.fromEntries(parsed.error.issues.map(issue => [String(issue.path[0]), [issue.message]])));
      document.getElementById(`${uid}-${String(parsed.error.issues[0].path[0])}`)?.focus();
      return;
    }
    const content = { name: parsed.data.name, description: parsed.data.description, ...(base ? { expectedVersion: base.version } : {}) };
    const key = JSON.stringify(content);
    if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() };
    busyRef.current = true; setBusy(true); setError(""); setFields({});
    try { const saved = await (areaProductId ? catalogApi.saveArea(areaProductId, base?.id, { ...content, requestId: request.current.id }) : catalogApi.save(base?.id, { ...content, requestId: request.current.id })); onSaved(saved.result.id); }
    catch (e) {
      setError(e instanceof ApiError && e.status < 500 ? e.message : `Could not save this ${label}. Your draft is preserved. Try saving again.`);
      if (e instanceof ApiError) { setFields(e.response.fieldErrors || {}); setStale(e.response.code === "version_conflict"); if (e.response.fieldErrors?.name) nameRef.current?.focus(); }
    } finally { busyRef.current = false; setBusy(false); }
  }
  async function reload() {
    if (!base || busyRef.current) return;
    busyRef.current = true; setBusy(true);
    try { const saved = await (areaProductId ? catalogApi.getArea(base.id, areaProductId) : catalogApi.get(base.id)); setBase(saved); setLatest(true); setStale(saved.effectiveArchived); setError(saved.effectiveArchived ? `This ${label} is archived and cannot be edited.` : ""); }
    catch (e) { setError(errorMessage(e)); }
    finally { busyRef.current = false; setBusy(false); }
  }
  return <AFModal open onClose={() => !busy && onClose()} closeOnOverlayClick={false} title={`${product ? "Edit" : "New"} ${label}`} description={`Give this ${label} a clear name. The description is optional.`} footer={<><Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button><Button type="submit" form={uid} disabled={busy || stale}>{busy ? "Saving…" : `Save ${label}`}</Button></>}>
    <form id={uid} noValidate onSubmit={e => { e.preventDefault(); void save(); }} className="space-y-4">
      {error && <div role="alert" className="space-y-3 text-sm text-red-700"><p>{error}</p>{stale && <Button type="button" variant="secondary" disabled={busy} onClick={() => void reload()}>Refresh saved {label}</Button>}</div>}
      {latest && base && <div className="rounded-md border p-3 text-sm"><p className="font-semibold">Latest saved {label}</p><p className="break-words">{base.name}</p><p className="whitespace-pre-wrap break-words">{base.description || "No description added."}</p><p className="mt-2 text-slate-500">Your draft is preserved below. Review it before saving again.</p></div>}
      <AFField invalid={Boolean(fields.name?.length)}><AFFieldLabel htmlFor={`${uid}-name`}>Name</AFFieldLabel><Input ref={nameRef} id={`${uid}-name`} required maxLength={200} value={name} aria-invalid={Boolean(fields.name?.length)} aria-describedby={fields.name?.length ? `${uid}-name-error` : undefined} onChange={e => { setName(e.target.value); setFields(f => ({ ...f, name: [] })); }} />{Boolean(fields.name?.length) && <AFFieldError id={`${uid}-name-error`}>{fields.name.join(" ")}</AFFieldError>}</AFField>
      <AFField invalid={Boolean(fields.description?.length)}><AFFieldLabel htmlFor={`${uid}-description`}>Description (optional)</AFFieldLabel><TextArea id={`${uid}-description`} rows={4} maxLength={4000} value={description} aria-invalid={Boolean(fields.description?.length)} aria-describedby={fields.description?.length ? `${uid}-description-error` : undefined} onChange={e => setDescription(e.target.value)} />{Boolean(fields.description?.length) && <AFFieldError id={`${uid}-description-error`}>{fields.description.join(" ")}</AFFieldError>}</AFField>
    </form>
  </AFModal>;
}

export function AreasView({ data, onChanged, canAuthor = false }: { data: ProductAreaList; onChanged?: () => void; canAuthor?: boolean }) {
  return !data.items.length ? <EmptyState>No areas yet. Organize this product into sections.</EmptyState> : <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">{data.items.map(area => <Card key={area.id} className="min-w-0"><CardHeader><CardTitle><Link className="break-words hover:underline" to={`/products/${encodeURIComponent(area.productId)}/areas/${encodeURIComponent(area.id)}`}>{area.name}</Link></CardTitle></CardHeader><CardContent><p className="whitespace-pre-wrap break-words text-sm text-slate-600">{area.description || "No description added."}</p><ArchiveBanner record={area} />{canAuthor && onChanged && <EntityActions record={area} area onSaved={onChanged} />}<p className="mt-4 text-sm text-slate-500">{area.workflowCount} active workflows</p></CardContent></Card>)}</div>;
}
