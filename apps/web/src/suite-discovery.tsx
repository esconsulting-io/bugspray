import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Github, ChevronDown } from "lucide-react";
import type { Product } from "@shared/catalog";
import type { SuiteDiscoverySettings } from "@shared/suite-discovery";
import { api, errorMessage } from "./api";
import { catalogApi } from "./catalog-api";
import { CatalogButton, CatalogDialog, CatalogField, CatalogInput, CatalogStatus } from "./catalog-ui";

export function SuiteDiscoveryDialog({ open, onClose, onSaved }: { open: boolean; onClose: () => void; onSaved: () => void }) {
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
  return <CatalogDialog open={open} onClose={() => { if (!busy) onClose(); }} title="Set up discovery" description="Connect repository-owned checks to a product." width={640} className="suite-discovery-dialog" footer={<><CatalogButton variant="secondary" disabled={busy} onClick={onClose}>{settings?.canManage ? "Cancel" : "Close"}</CatalogButton>{settings?.canManage && <CatalogButton disabled={!canSave} onClick={() => void save()}>{busy ? "Saving…" : "Save discovery"}</CatalogButton>}</>}>
    {!settings ? <div role="status">{error ? <><p role="alert">{error}</p><CatalogButton variant="secondary" onClick={() => setRetry(value => value + 1)}>Try again</CatalogButton></> : "Loading discovery settings…"}</div> : <div className="suite-discovery-form">
      {!settings.canManage && <p className="suite-discovery-message">You can view this connection. A workspace administrator can change discovery settings.</p>}
      <CatalogField label="Repository" htmlFor="discovery-repository">
        <div className="suite-discovery-repository" id="discovery-repository"><Github size={18} aria-hidden="true"/><span>{settings.repository?.fullName || "No repository connected"}</span>{settings.connectionReady && <CatalogStatus tone="success">Connected</CatalogStatus>}</div>
        <div className="suite-discovery-repository-hint"><span>{settings.connectionReady ? "Uses your workspace’s GitHub connection." : "Connect GitHub and select a repository before enabling discovery."}</span>{settings.canManage && <Link to="/settings">{settings.connectionReady ? "Manage GitHub" : "Connect GitHub"} →</Link>}</div>
      </CatalogField>
      <CatalogField label="Product" htmlFor="discovery-product" hint="Suite declarations belong to this product. Their workflow IDs can reference any of its areas.">
        <div className="suite-discovery-select"><select id="discovery-product" disabled={!editable} value={productId} onChange={event => setProductId(event.target.value)}><option value="">Choose a product</option>{productId && !products.some(product => product.id === productId) && <option value={productId}>Current product · {productId}</option>}{products.map(product => <option key={product.id} value={product.id}>{product.name}</option>)}</select><ChevronDown size={14} aria-hidden="true"/></div>
        {cursor && <button className="suite-discovery-text-button" disabled={loadingProducts || !editable} onClick={() => void moreProducts()}>{loadingProducts ? "Loading products…" : "Load more products"}</button>}
        {!products.length && !cursor && settings.canManage && <Link className="suite-discovery-text-button" to="/products">Create a product →</Link>}
      </CatalogField>
      <CatalogField label="Manifest path" htmlFor="discovery-manifest" hint="A file in the connected repository, relative to its root."><CatalogInput id="discovery-manifest" value={manifestPath} maxLength={300} disabled={!editable} onChange={event => setManifestPath(event.target.value)}/></CatalogField>
      <label className="suite-discovery-toggle"><input type="checkbox" checked={enabled} disabled={!editable} onChange={event => setEnabled(event.target.checked)}/><span><strong>Automatic discovery</strong><small>Import a snapshot when a pull request is opened or updated.</small></span></label>
      <section className="suite-discovery-next"><h3>What happens next</h3><p>Add the suite manifest to your repository. It declares the product, suites, and stable workflow IDs. Bugspray reads it at each PR’s exact commit.</p><p>Discovery imports declarations. It does not run tests.</p></section>
      {settings.source === "deployment" && <p className="suite-discovery-message">Saving replaces the deployment’s discovery settings for this workspace.</p>}
      {settings.reason && <p className="suite-discovery-message">{settings.reason}</p>}
      {(!settings.providerReady || !settings.webhookReady) && <p className="suite-discovery-message">{!settings.providerReady && "Repository access is not available. "}{!settings.webhookReady && "The GitHub webhook is not configured. "}A deployment administrator needs to finish this connection before imports can arrive.</p>}
      {error && <div role="alert" className="suite-discovery-error"><p>{error}</p><button className="suite-discovery-text-button" disabled={busy} onClick={() => setRetry(value => value + 1)}>Reload current settings</button></div>}
    </div>}
  </CatalogDialog>;
}
