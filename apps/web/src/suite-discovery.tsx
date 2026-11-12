import { Link } from "react-router-dom";
import { Github, ChevronDown } from "lucide-react";
import { discoveryCopy, discoveryReadinessMessage, useSuiteDiscoveryForm } from "./suite-state";
import { CatalogButton, CatalogDialog, CatalogField, CatalogInput, CatalogStatus } from "./catalog-ui";

export function SuiteDiscoveryDialog({ open, onClose, onSaved }: { open: boolean; onClose: () => void; onSaved: () => void }) {
  const { settings, products, cursor, productId, setProductId, manifestPath, setManifestPath, enabled, setEnabled, loadingProducts, busy, error, editable, canSave, unlistedProductId, moreProducts, save, reload } = useSuiteDiscoveryForm(open, onSaved);
  const readiness = settings && discoveryReadinessMessage(settings);
  return <CatalogDialog open={open} onClose={() => { if (!busy) onClose(); }} title={discoveryCopy.title} description={discoveryCopy.description} width={640} className="suite-discovery-dialog" footer={<><CatalogButton variant="secondary" disabled={busy} onClick={onClose}>{settings?.canManage ? "Cancel" : "Close"}</CatalogButton>{settings?.canManage && <CatalogButton disabled={!canSave} onClick={save}>{busy ? "Saving…" : "Save discovery"}</CatalogButton>}</>}>
    {!settings ? <div role="status">{error ? <><p role="alert">{error}</p><CatalogButton variant="secondary" onClick={reload}>Try again</CatalogButton></> : "Loading discovery settings…"}</div> : <div className="suite-discovery-form">
      {!settings.canManage && <p className="suite-discovery-message">{discoveryCopy.viewOnly}</p>}
      <CatalogField label="Repository" htmlFor="discovery-repository">
        <div className="suite-discovery-repository" id="discovery-repository"><Github size={18} aria-hidden="true"/><span>{settings.repository?.fullName || "No repository connected"}</span>{settings.connectionReady && <CatalogStatus tone="success">Connected</CatalogStatus>}</div>
        <div className="suite-discovery-repository-hint"><span>{settings.connectionReady ? discoveryCopy.connected : discoveryCopy.notConnected}</span>{settings.canManage && <Link to="/settings">{settings.connectionReady ? "Manage GitHub" : "Connect GitHub"} →</Link>}</div>
      </CatalogField>
      <CatalogField label="Product" htmlFor="discovery-product" hint={discoveryCopy.productHint}>
        <div className="suite-discovery-select"><select id="discovery-product" disabled={!editable} value={productId} onChange={event => setProductId(event.target.value)}><option value="">Choose a product</option>{unlistedProductId && <option value={unlistedProductId}>Current product · {unlistedProductId}</option>}{products.map(product => <option key={product.id} value={product.id}>{product.name}</option>)}</select><ChevronDown size={14} aria-hidden="true"/></div>
        {cursor && <button className="suite-discovery-text-button" disabled={loadingProducts || !editable} onClick={moreProducts}>{loadingProducts ? "Loading products…" : "Load more products"}</button>}
        {!products.length && !cursor && settings.canManage && <Link className="suite-discovery-text-button" to="/products">Create a product →</Link>}
      </CatalogField>
      <CatalogField label="Manifest path" htmlFor="discovery-manifest" hint={discoveryCopy.manifestHint}><CatalogInput id="discovery-manifest" value={manifestPath} maxLength={300} disabled={!editable} onChange={event => setManifestPath(event.target.value)}/></CatalogField>
      <label className="suite-discovery-toggle"><input type="checkbox" checked={enabled} disabled={!editable} onChange={event => setEnabled(event.target.checked)}/><span><strong>Automatic discovery</strong><small>{discoveryCopy.automaticHint}</small></span></label>
      <section className="suite-discovery-next"><h3>What happens next</h3>{discoveryCopy.nextSteps.map(line => <p key={line}>{line}</p>)}</section>
      {settings.source === "deployment" && <p className="suite-discovery-message">{discoveryCopy.deployment}</p>}
      {settings.reason && <p className="suite-discovery-message">{settings.reason}</p>}
      {readiness && <p className="suite-discovery-message">{readiness}</p>}
      {error && <div role="alert" className="suite-discovery-error"><p>{error}</p><button className="suite-discovery-text-button" disabled={busy} onClick={reload}>Reload current settings</button></div>}
    </div>}
  </CatalogDialog>;
}
