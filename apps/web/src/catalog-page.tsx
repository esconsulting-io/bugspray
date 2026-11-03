import { WorkflowBrowser } from "./catalog-workflow-browser";
import { ArchiveBanner, EntityActions } from "./catalog-entity-actions";
import { AreaWorkflows } from "./catalog-workflow-page";
import { ArrowRight, Pencil, Plus } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { createProductSchema, type Product, type ProductList, type ProductArea, type ProductAreaList } from "@shared/catalog";
import { ApiError, errorMessage } from "./api";
import { catalogApi } from "./catalog-api";
import { CatalogAreaGlyph, CatalogLinkGlyph } from "./catalog-browsing-icons";
import { CatalogField, CatalogBreadcrumbs, CatalogButton as Button, CatalogDialog as AFModal, CatalogEmptyState as EmptyState, CatalogInput as Input, CatalogLoadingState, CatalogPageHeading, CatalogRow, CatalogTable, CatalogTextarea as TextArea } from "./catalog-ui";

export function ProductsView({ data, onChanged, canAuthor = false }: { data: ProductList; onChanged?: () => void; canAuthor?: boolean }) {
  return !data.items.length ? <EmptyState title="No products yet" description="Create a product to start your application catalog." /> : <CatalogTable className="catalog-products-table" columns={[580, 130, 155, 190, 65]}>
    <CatalogRow header height={46}><span>All products</span><span>Areas</span><span>Workflows</span><span>Updated</span><span /></CatalogRow>
    {data.items.map((product, index) => <CatalogRow key={product.id} height={112} className={product.effectiveArchived ? "catalog-record-archived" : ""}>
      <div className="catalog-product-identity"><div className={`catalog-product-monogram ${index === 0 && !product.effectiveArchived ? "catalog-product-monogram-accent" : ""}`} aria-hidden="true">{product.name.slice(0, 1).toUpperCase()}</div><div className="catalog-record-copy"><Link className="catalog-product-name" to={`/products/${encodeURIComponent(product.id)}`}>{product.name}</Link><p>{product.description || "No description added."}</p>{product.effectiveArchived && <span className="catalog-archive-label">Archived</span>}</div></div>
      <span>{product.areaCount}{product.effectiveArchived ? " active" : ""}</span><span>{product.workflowCount}{product.effectiveArchived ? " active" : ""}</span><span className="catalog-date">{catalogDate(product.updatedAt)}</span>
      <div className="catalog-row-end">{product.effectiveArchived && canAuthor && onChanged ? <EntityActions record={product} onSaved={onChanged} compact /> : <Link aria-label={`View product ${product.name}`} to={`/products/${encodeURIComponent(product.id)}`}><ArrowRight size={18} aria-hidden="true" /></Link>}</div>
    </CatalogRow>)}
  </CatalogTable>;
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
  const [copyStatus, setCopyStatus] = useState("");
  async function copyLink(url: string) {
    try { await navigator.clipboard.writeText(url); setCopyStatus("Link copied."); }
    catch { setCopyStatus("Could not copy the link. Copy the current page address from your browser."); }
  }
  useEffect(() => {
    const controller = new AbortController();
    const keepWorkflowContext = productId && product?.id === productId && (areaId ? area?.id === areaId : params.get("tab") === "workflows" || params.has("query") || params.has("areaId") || params.has("cursor"));
    setError("");
    if (!keepWorkflowContext) { setLoading(true); setData(null); setProduct(null); setAreas(null); setArea(null); setEditing(false); setCreatingArea(false); setCopyStatus(""); }
    void (productId ? Promise.all([catalogApi.get(productId, controller.signal).then(setProduct), areaId ? catalogApi.getArea(areaId, productId, controller.signal).then(setArea) : catalogApi.listAreas(productId, listCursor, controller.signal, includeArchived).then(setAreas)]) : catalogApi.list(listCursor, controller.signal, includeArchived).then(setData))
      .catch(e => { if (!controller.signal.aborted) setError(errorMessage(e)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [productId, areaId, listCursor, includeArchived, revision]);
  const editable = canAuthor && (areaId ? area?.capabilities.canUpdateArea : productId ? product?.capabilities.canUpdateProduct : data?.capabilities.canCreateProduct);
  const workflowTab = !areaId && params.get("tab") !== "areas" && (params.get("tab") === "workflows" || Boolean(params.get("query") || params.get("areaId") || cursor));
  const changed = () => refresh(n => n + 1);
  const selectTab = (tab: "areas" | "workflows") => { const next = new URLSearchParams(params); next.set("tab", tab); setParams(next); };
  const record = area || product;
  return <div className={`catalog-browsing ${productId ? `catalog-product-page${areaId ? " catalog-area-page" : !workflowTab ? " catalog-product-areas-page" : ""}` : "catalog-products-page"}`}>
    <CatalogBreadcrumbs items={productId ? [{ label: "Products", to: "/products" }, { label: product?.name || "Product", ...(areaId ? { to: `/products/${encodeURIComponent(productId)}` } : {}) }, ...(areaId ? [{ label: area?.name || "Area" }] : [])] : [{ label: "Workspace" }, { label: "Products" }]} trailing={!productId ? "Product catalog" : record ? <Button variant="secondary" onClick={() => void copyLink(record.url)}><CatalogLinkGlyph />Copy link</Button> : undefined} />
    <CatalogPageHeading title={areaId ? area?.name || "Area" : productId ? product?.name || "Product" : "Your products, clearly defined."} description={record ? record.description || "No description added." : !productId ? "A shared home for what your products do—and how they should behave." : undefined} actions={<>{editable && <Button variant={productId ? "secondary" : "primary"} onClick={() => setEditing(true)}>{productId ? <Pencil size={16} aria-hidden="true" /> : <Plus size={16} aria-hidden="true" />}{areaId ? "Edit area" : productId ? "Edit product" : "New product"}</Button>}{record && canAuthor && <EntityActions key={`${record.id}:${record.version}`} record={record} area={Boolean(area)} onSaved={changed} compact />}</>} />
    {product && !areaId && !workflowTab && <div className="catalog-product-metadata"><span>{product.areaCount} {product.areaCount === 1 ? "area" : "areas"}</span><span>{product.workflowCount} active {product.workflowCount === 1 ? "workflow" : "workflows"}</span><span>Updated {catalogDate(product.updatedAt)}</span><span>Version {product.version}</span></div>}
    {copyStatus && <p role="status" className="catalog-copy-status">{copyStatus}</p>}
    {area && <p className="catalog-area-context">An area in {product?.name} · {area.workflowCount} active {area.workflowCount === 1 ? "workflow" : "workflows"}</p>}
    {record && <ArchiveBanner record={record} />}
    {loading ? <CatalogLoadingState label="Loading products" /> : error ? <div className="catalog-request-error"><p role="alert">{error}</p><Button variant="secondary" onClick={changed}>Retry</Button>{listCursor && <Button variant="ghost" onClick={() => setParams(pageParams())}>First page</Button>}</div> : area ? <AreaWorkflows product={product!} area={area} canAuthor={canAuthor} onChanged={changed} /> : product ? <>
      <nav className="catalog-product-tabs" aria-label="Product views"><button type="button" aria-current={!workflowTab ? "page" : undefined} onClick={() => selectTab("areas")}>Areas <span>{product.areaCount}</span></button><button type="button" aria-current={workflowTab ? "page" : undefined} onClick={() => selectTab("workflows")}>Workflows <span>{product.workflowCount}</span></button></nav>
      {workflowTab ? <WorkflowBrowser product={product} canAuthor={canAuthor} onChanged={changed} /> : <section aria-label="Product areas" className="catalog-area-inventory"><div className="catalog-section-heading"><h2>Product areas <span>{product.areaCount}</span></h2><div className="catalog-inline-actions"><label className="catalog-archive-filter"><input type="checkbox" checked={includeArchived} onChange={e => { const next = new URLSearchParams(params); next.delete("areaCursor"); if(e.target.checked) next.set("includeArchived", "true"); else next.delete("includeArchived"); setParams(next); }} />Include archived records</label>{canAuthor && product.capabilities.canCreateArea && <Button onClick={() => setCreatingArea(true)}><Plus size={16} aria-hidden="true" />New area</Button>}</div></div>{areas && <AreasView data={areas} canAuthor={canAuthor} onChanged={changed} />}<div className="catalog-pagination"><span>{areas?.items.length ?? 0} {areas?.items.length === 1 ? "area" : "areas"} on this page</span><div>{listCursor && <Button variant="secondary" onClick={() => setParams(pageParams())}>First page</Button>}{areas?.nextCursor && <Button variant="secondary" onClick={() => setParams(pageParams(areas.nextCursor!))}>Next page<ArrowRight size={16} aria-hidden="true" /></Button>}</div></div></section>}
    </> : data ? <>
      <div className="catalog-products-controls"><label className="catalog-archive-filter"><input type="checkbox" checked={includeArchived} onChange={e => { const next = new URLSearchParams(params); next.delete("cursor"); if(e.target.checked) next.set("includeArchived", "true"); else next.delete("includeArchived"); setParams(next); }} />Include archived records</label></div>
      <ProductsView data={data} canAuthor={canAuthor} onChanged={changed} /><div className="catalog-pagination catalog-products-footer"><span>Products contain areas. Areas contain workflows.</span><span>{data.items.length} {data.items.length === 1 ? "product" : "products"} on this page</span><div>{listCursor && <Button variant="secondary" onClick={() => setParams(pageParams())}>First page</Button>}{data.nextCursor && <Button variant="secondary" onClick={() => setParams(pageParams(data.nextCursor!))}>Next page</Button>}</div></div>{includeArchived && <p className="catalog-inventory-note">Archived products remain reachable by direct link. Counts show active records.</p>}
    </> : null}
    {!loading && !error && !editable && !record?.effectiveArchived && <p className="catalog-inventory-note">You can browse products. Your current access does not allow editing.</p>}
    {(editing || creatingArea) && <ProductForm product={creatingArea ? undefined : area || product || undefined} areaProductName={product?.name} areaProductId={areaId || creatingArea ? productId : undefined} onClose={() => { setEditing(false); setCreatingArea(false); }} onSaved={id => { setEditing(false); setCreatingArea(false); if (areaId === id) changed(); else if (areaId || creatingArea) navigate(`/products/${encodeURIComponent(productId!)}/areas/${encodeURIComponent(id)}`); else if (productId === id) changed(); else navigate(`/products/${encodeURIComponent(id)}`); }} />}
  </div>;
}

export function ProductForm({ product, areaProductId, areaProductName, onClose, onSaved }: { areaProductName?: string; areaProductId?: string; product?: Product; onClose: () => void; onSaved: (id: string) => void }) {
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
  return <AFModal open initialFocusRef={nameRef} onClose={() => !busy && onClose()} closeOnOverlayClick={false} title={`${product ? "Edit" : "New"} ${label}`} className="catalog-entity-form" description={product ? `Update this ${label}. Earlier saved workflows stay available.` : areaProductId ? `Organize related workflows within ${areaProductName || "this product"}.` : "Start with the application your team builds and tests."} footer={<><Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button><Button type="submit" form={uid} disabled={busy || stale}>{busy ? "Saving…" : `${product ? "Save" : "Create"} ${label}`}</Button></>}>
    <form id={uid} noValidate onSubmit={e => { e.preventDefault(); void save(); }} className="catalog-entity-fields">
      {error && <div role="alert" className="space-y-3 text-sm text-red-700"><p>{error}</p>{stale && <Button type="button" variant="secondary" disabled={busy} onClick={() => void reload()}>Refresh saved {label}</Button>}</div>}
      {latest && base && <div className="rounded-md border p-3 text-sm"><p className="font-semibold">Latest saved {label}</p><p className="break-words">{base.name}</p><p className="whitespace-pre-wrap break-words">{base.description || "No description added."}</p><p className="mt-2 text-slate-500">Your draft is preserved below. Review it before saving again.</p></div>}
      <CatalogField label={areaProductId ? "Area name" : "Product name"} htmlFor={`${uid}-name`} error={fields.name?.length ? <span id={`${uid}-name-error`}>{fields.name.join(" ")}</span> : undefined}><Input ref={nameRef} id={`${uid}-name`} required maxLength={200} value={name} aria-invalid={Boolean(fields.name?.length)} aria-describedby={fields.name?.length ? `${uid}-name-error` : undefined} onChange={e => { setName(e.target.value); setFields(f => ({ ...f, name: [] })); }} /></CatalogField>
      <CatalogField label="Description" optional htmlFor={`${uid}-description`} error={fields.description?.length ? <span id={`${uid}-description-error`}>{fields.description.join(" ")}</span> : undefined}><TextArea id={`${uid}-description`} rows={4} maxLength={4000} value={description} aria-invalid={Boolean(fields.description?.length)} aria-describedby={fields.description?.length ? `${uid}-description-error` : undefined} onChange={e => setDescription(e.target.value)} /></CatalogField>
      <p className="catalog-form-hint">{product ? "Saved workflows and their history stay available." : areaProductId ? `This area will be created inside ${areaProductName || "this product"}.` : "You can add areas and workflows after creating this product."}</p>
    </form>
  </AFModal>;
}

export function AreasView({ data, onChanged, canAuthor = false }: { data: ProductAreaList; onChanged?: () => void; canAuthor?: boolean }) {
  return !data.items.length ? <EmptyState title="No areas yet" description="Organize this product into sections." /> : <CatalogTable className="catalog-areas-table" columns={[48, "1fr", 265, 40]}>{data.items.map(area => <CatalogRow key={area.id} height={82} className={area.effectiveArchived ? "catalog-record-archived" : ""}><CatalogAreaGlyph /><div className="catalog-record-copy"><Link className="catalog-area-name" to={`/products/${encodeURIComponent(area.productId)}/areas/${encodeURIComponent(area.id)}`}>{area.name}</Link><p>{area.description || "No description added."}</p>{area.effectiveArchived && <span className="catalog-archive-label">{area.ownArchivedAt ? "Individually archived" : "Hidden by archived ancestor"}</span>}</div><span className="catalog-date">{area.workflowCount} {area.workflowCount === 1 ? "workflow" : "workflows"}</span><div className="catalog-row-end">{area.effectiveArchived && canAuthor && onChanged ? <EntityActions record={area} area onSaved={onChanged} compact /> : <Link aria-label={`View area ${area.name}`} to={`/products/${encodeURIComponent(area.productId)}/areas/${encodeURIComponent(area.id)}`}><ArrowRight size={18} aria-hidden="true" /></Link>}</div></CatalogRow>)}</CatalogTable>;
}

export function catalogDate(value: string) { return new Date(value).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }); }
