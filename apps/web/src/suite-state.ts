// Non-visual suite inventory and discovery logic shared by the classic catalog and the new view.
import { useEffect, useRef, useState } from "react";
import type { Product } from "@shared/catalog";
import type { CandidateInventoryList, CandidateInventoryView } from "@shared/suite-inventory-import";
import type { RegisteredSuite } from "@shared/suite-registry";
import type { SuiteDiscoverySettings } from "@shared/suite-discovery";
import { api, errorMessage } from "./api";
import { catalogApi } from "./catalog-api";

export const inventoryLabels: Record<string, string> = {
  ready: "Inventory imported", missing: "Manifest missing", invalid: "Manifest rejected", provider_unavailable: "Repository provider unavailable",
  superseded: "Candidate superseded", not_imported: "Pending inventory", disabled: "Automatic import disabled",
  configuration_error: "Inventory configuration needs attention", scope_mismatch: "Repository binding differs"
};
export function inventoryLabel(status: string) { return inventoryLabels[status] || status; }

/** Heading and guidance for each non-ready inventory status. */
export const inventoryMessages: Record<string, [string, string]> = {
  missing: ["No manifest at this commit.", "Check the configured path in the repository. Add the file there and update the PR."],
  invalid: ["Declarations couldn’t be imported.", "Review the validation details and update the PR."],
  not_imported: ["No import for this exact candidate.", "Wait for its PR delivery, or retry that delivery after configuration is enabled."],
  disabled: ["Automatic discovery is disabled.", "Open discovery settings to connect a repository to a product. Workspace administrators can enable discovery."],
  configuration_error: ["Configuration needs attention.", "Open discovery settings to check the repository-to-product binding and manifest path."],
  scope_mismatch: ["Repository binding differs.", "This snapshot is not available through the currently configured repository and product scope."],
  provider_unavailable: ["Repository provider unavailable.", "Refresh status to retry the repository lookup."]
};
export const freshnessLabels: Record<string, string> = { current: "Current when checked", superseded: "Historical candidate", unverified: "Freshness unknown" };
export const freshnessNotes = {
  superseded: "This is no longer the PR head. Keep this snapshot readable. It cannot represent the newer candidate.",
  unverified: "Current PR head couldn’t be verified. The inventory is readable, but its relationship to the latest PR commit is unknown.",
  current: "Exact candidate matched the PR head when checked. Refresh to verify freshness again."
};
export const suiteCopy = {
  overview: "Named groups of automated checks, declared in your repository.",
  snapshotsIntro: "Open a candidate to inspect its suites and check whether it is still the PR head.",
  footnote: "An imported inventory describes available suites. Execution results stay with the existing PR experience.",
  notExecution: "Registration does not establish that tests ran or passed.",
  emptyManifest: "This manifest declares no suites. An empty inventory is not evidence of adequate validation.",
  currentIntent: "Current intent: stable workflow references resolve to today’s saved expectations. A validation run must record the exact definition IDs it used; this view is not historical execution evidence."
};

export const suiteHelp = {
  title: "How test suites connect",
  description: "From product behavior to repository-owned checks.",
  definition: "A test suite is a named group of automated checks, such as “Records and saved views”. The tests stay in your repository.",
  hierarchy: "Product → Area → Workflow",
  hierarchyDescription: "Products describe applications. Areas group parts of a product. Workflows describe the behavior expected in an area.",
  caution: ["Workflow links connect declarations to expected behavior.", "An import does not mean the tests ran or passed."],
  steps: [
    ["Connect the repository to a product", "An administrator configures which repository and suite manifest belong to the product."],
    ["Declare suites in the repository", "The manifest lists suites and the workflow IDs they reference. A suite can reference workflows across the product’s areas."],
    ["Import a snapshot for each PR commit", "When a PR is opened or updated, Bugspray reads the manifest for that exact commit and displays its suite inventory."]
  ] as const
};

export function checkedLabel(value?: string) {
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.valueOf()) ? date.toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : "Not checked";
}

/** The repository manifest exactly as it was at the candidate commit. */
export function manifestUrl(data: CandidateInventoryView) {
  if (!data.scope || !data.candidateCommit || !data.manifestPath) return null;
  return `https://github.com/${data.scope.repository}/blob/${encodeURIComponent(data.candidateCommit)}/${data.manifestPath.split("/").map(encodeURIComponent).join("/")}`;
}

/** Query string that opens one candidate snapshot. */
export function snapshotQuery(row: { candidateCommit: string; pullRequestNumber: number }, scope?: { repository: string }) {
  return new URLSearchParams({ candidate: row.candidateCommit, pr: String(row.pullRequestNumber), ...(scope ? { repository: scope.repository } : {}) }).toString();
}

export async function copyToClipboard(value: string, label: string) {
  try { await navigator.clipboard.writeText(value); return `${label} copied`; }
  catch { return `Copy unavailable. ${label}: ${value}`; }
}

/** The list of candidate snapshots, or one exact candidate when `candidate` and a positive `pr` are supplied. */
export function useSuiteInventory(params: URLSearchParams) {
  const candidate = params.get("candidate"), pr = Number(params.get("pr")), repository = params.get("repository");
  const exact = !!candidate && Number.isSafeInteger(pr) && pr > 0;
  const [product, setProduct] = useState<{ id: string; name: string } | null>(null);
  const [list, setList] = useState<CandidateInventoryList | null>(null);
  const [data, setData] = useState<CandidateInventoryView | null>(null);
  const [error, setError] = useState(""); const [revision, setRevision] = useState(0);
  useEffect(() => { let active = true; setError(""); setList(null); setData(null);
    const request = exact ? `/api/suite-inventories/${encodeURIComponent(candidate)}?${new URLSearchParams({pr:String(pr),...(repository ? {repository} : {})})}` : "/api/suite-inventories";
    api<CandidateInventoryList | CandidateInventoryView>(request).then(value => { if (active) { if (exact) setData(value as CandidateInventoryView); else setList(value as CandidateInventoryList); } }).catch(reason => { if (active) setError(errorMessage(reason)); }); return () => { active = false; };
  }, [candidate, pr, repository, exact, revision]);
  const productId = (data || list)?.scope?.productId;
  useEffect(() => { const controller = new AbortController(); setProduct(null); if (productId) catalogApi.get(productId, controller.signal).then(value => { if (!controller.signal.aborted) setProduct({id:productId,name:value.name}); }).catch(() => { if (!controller.signal.aborted) setProduct({id:productId,name:"Product unavailable"}); }); return () => controller.abort(); }, [productId]);
  const productName = product && product.id === productId ? product.name : productId ? "Loading product…" : "Product unavailable";
  return { candidate: candidate || "", pr, exact, list, data, error, productName, refresh: () => setRevision(value => value + 1) };
}

/** Inventory plus the page's overlay state: the selected suite (cleared on every reload), help and discovery dialogs. */
export function useSuiteInventoryPage(params: URLSearchParams) {
  const inventory = useSuiteInventory(params);
  const [selected, setSelected] = useState<RegisteredSuite | null>(null);
  const [help, setHelp] = useState(false);
  const [discovery, setDiscovery] = useState(false);
  useEffect(() => setSelected(null), [inventory.data]);
  return { ...inventory, selected, setSelected, help, setHelp, discovery, setDiscovery };
}

/** Loads a value for the current inputs, discarding stale results; `reload` repeats the request. */
export function useAbortableLoad<T>(load: ((signal: AbortSignal) => Promise<T>) | null, key: string) {
  const [state, setState] = useState<{ key: string; value?: T; error?: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!load) return;
    const controller = new AbortController();
    setState(null);
    load(controller.signal).then(
      value => { if (!controller.signal.aborted) setState({ key, value }); },
      reason => { if (!controller.signal.aborted) setState({ key, error: errorMessage(reason) }); }
    );
    return () => controller.abort();
    // `key` identifies the inputs that `load` closes over.
  }, [key, attempt]);
  const current = state?.key === key ? state : null;
  return { value: current?.value, error: current?.error || "", reload: () => setAttempt(value => value + 1) };
}

/** Discovery settings form: loads settings and products when opened, pages products and saves with optimistic versioning. */
export function useSuiteDiscoveryForm(open: boolean, onSaved: () => void) {
  const [settings, setSettings] = useState<SuiteDiscoverySettings | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [productId, setProductId] = useState("");
  const [manifestPath, setManifestPath] = useState(".bugspray/suites.json");
  const [enabled, setEnabled] = useState(true);
  const [loadingProducts, setLoadingProducts] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!open) return;
    let active = true;
    generation.current += 1; setLoadingProducts(false);
    setSettings(null); setError(""); setProducts([]); setCursor(null);
    Promise.all([api<SuiteDiscoverySettings>("/api/suite-discovery"), catalogApi.list(null)]).then(([value, list]) => {
      if (!active) return;
      setSettings(value); setProducts(list.items); setCursor(list.nextCursor);
      setProductId(value.productId || ""); setManifestPath(value.manifestPath);
      setEnabled(value.source === "default" && value.canManage ? true : value.enabled);
    }).catch(reason => { if (active) setError(errorMessage(reason)); });
    return () => { active = false; generation.current += 1; };
  }, [open, retry]);
  async function moreProducts() {
    if (!cursor || loadingProducts) return;
    const requestGeneration = generation.current;
    setLoadingProducts(true); setError("");
    try { const list = await catalogApi.list(cursor); if (generation.current !== requestGeneration) return; setProducts(current => [...current, ...list.items]); setCursor(list.nextCursor); }
    catch (reason) { if (generation.current === requestGeneration) setError(errorMessage(reason)); }
    finally { if (generation.current === requestGeneration) setLoadingProducts(false); }
  }
  async function save() {
    if (!settings || busy) return;
    setBusy(true); setError("");
    try {
      await api<SuiteDiscoverySettings>("/api/suite-discovery", { method: "PATCH", body: JSON.stringify({ expectedVersion: settings.version, enabled, ...(enabled ? { productId, manifestPath: manifestPath.trim(), repositoryId: settings.repository?.id } : {}) }) });
      onSaved();
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  }
  const editable = !!settings?.canManage && !busy;
  const canSave = editable && (!enabled || !!(settings?.connectionReady && productId && manifestPath.trim()));
  /** The saved product when it is not in the loaded product pages. */
  const unlistedProductId = productId && !products.some(product => product.id === productId) ? productId : null;
  return {
    settings, products, cursor, productId, setProductId, manifestPath, setManifestPath, enabled, setEnabled,
    loadingProducts, busy, error, editable, canSave, unlistedProductId,
    moreProducts: () => void moreProducts(), save: () => void save(), reload: () => setRetry(value => value + 1)
  };
}

/** Readiness copy shown under the discovery form. */
export function discoveryReadinessMessage(settings: SuiteDiscoverySettings) {
  if (settings.providerReady && settings.webhookReady) return null;
  return `${!settings.providerReady ? "Repository access is not available. " : ""}${!settings.webhookReady ? "The GitHub webhook is not configured. " : ""}A deployment administrator needs to finish this connection before imports can arrive.`;
}
export const discoveryCopy = {
  title: "Set up discovery",
  description: "Connect repository-owned checks to a product.",
  viewOnly: "You can view this connection. A workspace administrator can change discovery settings.",
  connected: "Uses your workspace’s GitHub connection.",
  notConnected: "Connect GitHub and select a repository before enabling discovery.",
  productHint: "Suite declarations belong to this product. Their workflow IDs can reference any of its areas.",
  manifestHint: "A file in the connected repository, relative to its root.",
  automaticHint: "Import a snapshot when a pull request is opened or updated.",
  nextSteps: ["Add the suite manifest to your repository. It declares the product, suites, and stable workflow IDs. Bugspray reads it at each PR’s exact commit.", "Discovery imports declarations. It does not run tests."],
  deployment: "Saving replaces the deployment’s discovery settings for this workspace."
};
