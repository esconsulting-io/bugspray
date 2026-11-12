import type { Product, ProductList, ProductWorkflow, WorkflowList } from "@shared/catalog";
import type { WorkflowSuiteLinks } from "@shared/workflow-suite-links";
import { ChevronRight, Plus } from "lucide-react";
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, errorMessage } from "../api";
import { catalogApi } from "../catalog-api";
import { catalogDate, ProductForm } from "../catalog-page";
import { formatRelativeTime, PageHeading, SearchField, ShellHeader } from "./shared";

/** Product pages are fetched until exhausted (bounded) so client-side search covers the whole catalog. */
const MAX_PRODUCT_PAGES = 10;
const RECENT_WINDOW_MS = 7 * 86_400_000;
const RECENT_CARD_COUNT = 3;
const avatarColors = { background: "#f4f4f5", foreground: "#171717" };
async function loadAllProducts(includeArchived: boolean, signal: AbortSignal) {
  let cursor: string | null = null;
  const items: Product[] = [];
  let first: ProductList | null = null;
  for (let page = 0; page < MAX_PRODUCT_PAGES; page++) {
    const data: ProductList = await catalogApi.list(cursor, signal, includeArchived);
    first ??= data;
    items.push(...data.items);
    cursor = data.nextCursor;
    if (!cursor) break;
  }
  return { items, capabilities: first!.capabilities, truncated: Boolean(cursor) };
}

/** No cross-product "recent" endpoint exists: list each active product's workflows (name-ordered) and sort by updatedAt here. */
async function loadRecentWorkflows(products: Product[], signal: AbortSignal) {
  const since = Date.now() - RECENT_WINDOW_MS;
  const lists = await Promise.all(products.filter((product) => !product.effectiveArchived && product.workflowCount > 0).map((product) =>
    api<WorkflowList>(`/api/product-workflows?${new URLSearchParams({ productId: product.id, limit: "100" })}`, { signal }).then((list) => list.items).catch(() => [] as ProductWorkflow[])
  ));
  return lists.flat()
    .filter((workflow) => new Date(workflow.updatedAt).getTime() >= since)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, RECENT_CARD_COUNT);
}

function matches(product: Product, query: string) {
  const needle = query.trim().toLowerCase();
  return !needle || product.name.toLowerCase().includes(needle) || (product.description ?? "").toLowerCase().includes(needle);
}

function ProductRow({ product }: { product: Product }) {
  const navigate = useNavigate();
  const to = `/next/products/${encodeURIComponent(product.id)}`;
  return (
    <tr className="cursor-pointer" onClick={() => navigate(to)}>
      <th scope="row">
        <div className="flex min-w-0 items-center gap-3">
          <acorn-avatar name={product.name} initials={product.name.slice(0, 1).toUpperCase()} size={32} shape="rounded" colors={avatarColors}></acorn-avatar>
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="flex items-center gap-2">
              <Link to={to} className="text-sm font-medium leading-5 text-[#171717] hover:underline" onClick={(event) => event.stopPropagation()}>{product.name}</Link>
              {product.effectiveArchived && <acorn-badge tone="neutral"><span data-acorn-badge-label>Archived</span></acorn-badge>}
            </span>
            <span className="truncate text-[13px] font-normal leading-[18px] text-[#6b6b6b]" title={product.description || undefined}>{product.description || "No description added."}</span>
          </div>
        </div>
      </th>
      <td className="text-right">{product.areaCount}</td>
      <td className="text-right">{product.workflowCount}</td>
      <td className="whitespace-nowrap text-right text-[13px] text-[#6b6b6b]">{catalogDate(product.updatedAt)}</td>
      <td className="text-right"><ChevronRight aria-hidden="true" className="ml-auto h-4 w-4 text-[#6b6b6b]" /></td>
    </tr>
  );
}

function ProductsTable({ products }: { products: Product[] }) {
  return (
    // The design frames the management table in an 8px bordered card with 36px header and 64px body rows.
    <div className="overflow-hidden rounded-lg border border-[#e5e5e5]">
    <acorn-table variant="management">
      <table className="w-full table-fixed [&_thead_th]:whitespace-nowrap [&_:is(th,td)]:px-4 [&_tbody_tr:last-child>*]:border-b-0 [&_tbody_tr]:h-16 [&_thead_th]:h-9 [&_thead_th]:py-0 [&_thead_th]:text-[13px] [&_thead_th]:font-medium [&_thead_th]:leading-4 [&_thead_th]:text-[#6b6b6b]">
        <caption className="sr-only">Products</caption>
        <colgroup><col /><col className="w-[90px]" /><col className="w-[110px]" /><col className="w-[130px]" /><col className="w-[40px]" /></colgroup>
        <thead>
          <tr>
            <th scope="col">Product</th>
            <th scope="col" className="text-right">Areas</th>
            <th scope="col" className="text-right">Workflows</th>
            <th scope="col" className="text-right">Updated</th>
            <th scope="col"><span className="sr-only">Open</span></th>
          </tr>
        </thead>
        <tbody>{products.map((product) => <ProductRow key={product.id} product={product} />)}</tbody>
      </table>
    </acorn-table>
    </div>
  );
}

function SuiteBadge({ workflow }: { workflow: ProductWorkflow }) {
  const [links, setLinks] = useState<WorkflowSuiteLinks | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void api<WorkflowSuiteLinks>(`/api/suite-inventories/workflow-links?${new URLSearchParams({ productId: workflow.productId, workflowId: workflow.id })}`, { signal: controller.signal })
      .then(setLinks)
      .catch(() => setLinks(null));
    return () => controller.abort();
  }, [workflow.productId, workflow.id]);
  // "unavailable" means no inventory is configured, which is not the same as "no suite" — show nothing.
  if (!links || links.status !== "available") return null;
  return links.items.length
    ? <acorn-badge tone="success"><span data-acorn-badge-label>Suite linked</span></acorn-badge>
    : <acorn-badge tone="neutral"><span data-acorn-badge-label>No suite</span></acorn-badge>;
}

function RecentWorkflows({ workflows }: { workflows: ProductWorkflow[] }) {
  return (
    <section aria-labelledby="recent-workflows-heading" className="flex flex-col gap-3 pt-4">
      <div className="flex flex-col gap-0.5">
        <h2 id="recent-workflows-heading" className="text-base font-medium leading-6">Recently changed workflows</h2>
        <p className="text-[13px] leading-4 text-[#6b6b6b]">Workflows edited across all products in the last 7 days.</p>
      </div>
      <ul className="grid grid-cols-3 gap-3">
        {workflows.map((workflow) => (
          <li key={workflow.id}>
            <Link to={`/next/products/${encodeURIComponent(workflow.productId)}/workflows/${encodeURIComponent(workflow.id)}`} className="flex h-full flex-col gap-2 rounded-lg border border-[#e5e5e5] p-4 hover:bg-[#fafafa]">
              <span className="text-xs leading-4 text-[#6b6b6b]">{workflow.productName} · {workflow.areaName}</span>
              <span className="text-sm font-medium leading-5">{workflow.name}</span>
              <span className="flex items-center gap-2">
                <SuiteBadge workflow={workflow} />
                <span className="text-xs leading-4 text-[#6b6b6b]">v{workflow.sequence} · {formatRelativeTime(workflow.updatedAt)}</span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function ProductsPage({ canAuthor }: { canAuthor: boolean }) {
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [includeArchived, setIncludeArchived] = useState(false);
  const [data, setData] = useState<Awaited<ReturnType<typeof loadAllProducts>> | null>(null);
  const [recent, setRecent] = useState<ProductWorkflow[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    void loadAllProducts(includeArchived, controller.signal)
      .then((result) => {
        setData(result);
        return loadRecentWorkflows(result.items, controller.signal).then(setRecent);
      })
      .catch((e) => { if (!controller.signal.aborted) setError(errorMessage(e)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [includeArchived, revision]);

  const visible = useMemo(() => (data?.items ?? []).filter((product) => matches(product, query)), [data, query]);
  const canCreate = canAuthor && Boolean(data?.capabilities.canCreateProduct);
  const newProductButton = canCreate && (
    <acorn-button variant="primary" size="sm">
      <button type="button" onClick={() => setCreating(true)}><Plus aria-hidden="true" className="h-3.5 w-3.5" />New product</button>
    </acorn-button>
  );

  return (
    <div className="flex flex-col gap-6 px-8 pb-6 pt-8">
      <ShellHeader crumbs={[{ label: "Catalog" }, { label: "Products" }]} actions={newProductButton || undefined} />
      <PageHeading title="Products" description="What your products do and how they should behave. Products contain areas; areas contain workflows." />

      {/* Both controls sit in the default (filters) region so they keep the design's order: search, then the archive toggle. */}
      <acorn-filter-bar style={{ gap: 8 }}>
        <SearchField className="w-[280px] shrink-0" aria-label="Search products" placeholder="Search products" value={query} onChange={(event) => setQuery(event.target.value)} />
        <acorn-checkbox size="sm" style={{ "--acorn-checkbox-row-background": "transparent" } as CSSProperties}>
          <label className="text-[13px] leading-4"><input type="checkbox" checked={includeArchived} onChange={(event) => setIncludeArchived(event.target.checked)} />Include archived</label>
        </acorn-checkbox>
      </acorn-filter-bar>

      <div aria-busy={loading || undefined}>
        {loading && !data ? (
          <div role="status" className="flex items-center gap-2 py-10 text-sm text-[#6b6b6b]"><acorn-loading-indicator></acorn-loading-indicator>Loading products…</div>
        ) : error ? (
          <acorn-inline-alert tone="critical">
            <div data-acorn-inline-alert-message>Products could not be loaded. {error}</div>
            <div data-acorn-inline-alert-actions>
              <acorn-button variant="secondary" size="sm"><button type="button" onClick={() => setRevision((n) => n + 1)}>Retry</button></acorn-button>
            </div>
          </acorn-inline-alert>
        ) : !data?.items.length ? (
          <acorn-empty-state variant="panel">
            <h2 slot="heading" className="text-sm font-medium">{includeArchived ? "No products yet" : "No active products"}</h2>
            <p slot="description" className="text-sm text-[#6b6b6b]">Create a product to start your application catalog. Products contain areas; areas contain workflows.</p>
            {canCreate && (
              <acorn-button slot="actions" variant="secondary" size="sm"><button type="button" onClick={() => setCreating(true)}><Plus aria-hidden="true" className="h-3.5 w-3.5" />Create a product</button></acorn-button>
            )}
          </acorn-empty-state>
        ) : !visible.length ? (
          <acorn-empty-state variant="panel">
            <h2 slot="heading" className="text-sm font-medium">No products match “{query.trim()}”</h2>
            <p slot="description" className="text-sm text-[#6b6b6b]">Search checks product names and descriptions.</p>
            <acorn-button slot="actions" variant="secondary" size="sm"><button type="button" onClick={() => setQuery("")}>Clear search</button></acorn-button>
          </acorn-empty-state>
        ) : (
          <ProductsTable products={visible} />
        )}
        {data?.truncated && <p className="pt-2 text-xs text-[#6b6b6b]">Showing the first {data.items.length} products.</p>}
      </div>

      {!error && recent.length > 0 && <RecentWorkflows workflows={recent} />}

      {creating && (
        <ProductForm onClose={() => setCreating(false)} onSaved={(id) => { setCreating(false); navigate(`/next/products/${encodeURIComponent(id)}`); }} />
      )}
    </div>
  );
}
