import { createContext, useContext, useState, type ComponentProps, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation } from "react-router-dom";
import { ArrowLeft, ChevronRight, MoreHorizontal, PanelsTopLeft, Sparkles } from "lucide-react";
import { AFDropdown, AFModal } from "@useagentflow/ui/react/primitives";
import { Button, Input, TextArea, cn } from "../components/ui";
import { nextPathFor } from "../next/paths";

const BreadcrumbHost = createContext<HTMLElement | null>(null);
export type CatalogBreadcrumbItem = { label: ReactNode; to?: string };

export function CatalogBreadcrumbs({ items, trailing }: { items: CatalogBreadcrumbItem[]; trailing?: ReactNode }) {
  const host = useContext(BreadcrumbHost);
  const content = <div className="catalog-custom-breadcrumbs"><nav aria-label="Catalog breadcrumb" className="catalog-breadcrumbs">{items.map((item, index) => <span className="catalog-breadcrumb-item" key={index}>{index > 0 && <ChevronRight size={12} strokeWidth={1.6} aria-hidden="true" />}{item.to ? <Link to={item.to}>{item.label}</Link> : <span aria-current={index === items.length - 1 ? "page" : undefined}>{item.label}</span>}</span>)}</nav>{trailing && <span className="catalog-topbar-trailing">{trailing}</span>}</div>;
  return host ? createPortal(content, host) : null;
}

export function CatalogShell({ children, user, workspaceName = "Workspace" }: { children: ReactNode; user?: { name?: string | null; email?: string; role?: string } | null; workspaceName?: string }) {
  const { pathname, search } = useLocation();
  const suites = pathname === "/suite-inventory";
  const [host, setHost] = useState<HTMLElement | null>(null);
  const name = user?.name || user?.email || "Local workspace";
  const initials = user ? name.split(/[\s@.]+/).filter(Boolean).slice(0, 2).map(part => part[0]).join("").toUpperCase() : "L";
  return <div className="catalog-root catalog-shell">
    <aside className="catalog-sidebar" aria-label="Catalog sidebar">
      <Link to="/products" className="catalog-brand"><span className="catalog-brand-mark"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 8h8v8a4 4 0 0 1-8 0V8ZM9 4l3 4 3-4M4 10h4m8 0h4M3 16h5m8 0h5M12 8v12" /></svg></span><span>bugspray</span></Link>
      <nav className="catalog-navigation" aria-label="Catalog navigation">
        <Link to="/" className="catalog-back"><ArrowLeft size={16} strokeWidth={1.6} aria-hidden="true" />Back to Bugspray</Link>
        <Link to={nextPathFor(pathname) + search} className="catalog-back"><Sparkles size={16} strokeWidth={1.6} aria-hidden="true" />New view</Link>
        <div className="catalog-nav-label"><span>Catalog</span></div>
        <Link to="/products" className={cn("catalog-nav-item", !suites && "is-active")} aria-current={!suites ? "page" : undefined}><PanelsTopLeft size={18} strokeWidth={1.6} aria-hidden="true" /><span>Products</span></Link>
        <Link to="/suite-inventory" className={cn("catalog-nav-item", suites && "is-active")} aria-current={suites ? "page" : undefined}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="17" rx="3" /><path d="m7 10 2 2 4-4M7 17h10" /></svg><span>Test suites</span></Link>
      </nav>
      <div className="catalog-workspace"><div className="catalog-nav-label">Workspace</div><span>{workspaceName}</span></div>
      <div className="catalog-profile"><span className="catalog-avatar">{initials}</span><div><div className="catalog-profile-name">{name}</div><div className="catalog-profile-role">{user?.role === "read_only" ? "Read-only access" : user ? "Author access" : "Local access"}</div></div></div>
    </aside>
    <div className="catalog-main"><header ref={setHost} className="catalog-topbar"><div className="catalog-default-breadcrumbs"><span>Workspace</span><ChevronRight size={12} strokeWidth={1.6} aria-hidden="true" /><span>{suites ? "Test suites" : "Products"}</span></div></header><BreadcrumbHost.Provider value={host}><main className="catalog-content">{children}</main></BreadcrumbHost.Provider></div>
  </div>;
}

export function CatalogPageHeading({ title, description, actions, className }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; className?: string }) {
  return <div className={cn("catalog-page-heading", className)}><div><h1>{title}</h1>{description && <div className="catalog-page-description">{description}</div>}</div>{actions && <div className="catalog-page-actions">{actions}</div>}</div>;
}
export function CatalogButton({ className, ...props }: ComponentProps<typeof Button>) { return <Button {...props} className={cn("catalog-button", className)} />; }
export function CatalogActionMenu({ className, triggerText = "Actions", ...props }: Omit<ComponentProps<typeof AFDropdown>, "triggerLabel" | "showTriggerChevron"> & { triggerText?: string }) {
  return <AFDropdown {...props} className={cn("catalog-action-menu", className)} showTriggerChevron={false} triggerLabel={<><MoreHorizontal size={18} aria-hidden="true" /><span className="sr-only">{triggerText}</span></>} />;
}
export function CatalogInput({ className, ...props }: ComponentProps<typeof Input>) { return <Input {...props} className={cn("catalog-input", className)} />; }
export function CatalogTextarea({ className, ...props }: ComponentProps<typeof TextArea>) { return <TextArea {...props} className={cn("catalog-textarea", className)} />; }
export function CatalogField({ label, htmlFor, optional, error, hint, children, className }: { label: ReactNode; htmlFor: string; optional?: boolean; error?: ReactNode; hint?: ReactNode; children: ReactNode; className?: string }) {
  return <div className={cn("catalog-field", className)}><label htmlFor={htmlFor}>{label}{optional && <span>Optional</span>}</label>{children}{hint && <div className="catalog-field-hint">{hint}</div>}{error && <div role="alert" className="catalog-field-error">{error}</div>}</div>;
}
export type CatalogDialogProps = ComponentProps<typeof AFModal> & { width?: number };
export function CatalogDialog({ className, width = 540, portalContainer, ...props }: CatalogDialogProps) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  return <div ref={setContainer} className="catalog-root catalog-overlay-root" style={{ "--catalog-dialog-width": `${width}px` } as CSSProperties}><AFModal {...props} portalContainer={portalContainer ?? container ?? undefined} className={cn("catalog-dialog", className)} /></div>;
}
export const CatalogModal = CatalogDialog;
export function CatalogSheet({ className, width = 624, ...props }: CatalogDialogProps) { return <CatalogDialog {...props} width={width} className={cn("catalog-sheet", className)} />; }

export function CatalogTable({ columns, children, className }: { columns?: Array<number | string>; children: ReactNode; className?: string }) { return <div role="table" className={cn("catalog-table", className)} style={columns ? { "--catalog-columns": columns.map(value => typeof value === "number" ? `${value}px` : value).join(" ") } as CSSProperties : undefined}>{children}</div>; }
export function CatalogRow({ children, actions, header, height, className }: { children: ReactNode; actions?: ReactNode; header?: boolean; height?: number; className?: string }) { return <div role="row" className={cn("catalog-row", header && "catalog-row-header", className)} style={height ? { minHeight: height } : undefined}>{children}{actions !== undefined && <div className="catalog-row-end">{actions}</div>}</div>; }
export function CatalogStatus({ children, tone = "neutral", className }: { children: ReactNode; tone?: "neutral" | "success" | "warning" | "danger" | "accent"; className?: string }) { return <span className={cn("catalog-status", className)} data-tone={tone}>{children}</span>; }
export function CatalogEmptyState({ title, description, action, children }: { title: ReactNode; description?: ReactNode; action?: ReactNode; children?: ReactNode }) { return <div className="catalog-empty"><h2>{title}</h2>{description && <p>{description}</p>}{children}{action && <div>{action}</div>}</div>; }
export function CatalogLoadingState({ label = "Loading…", rows = 3 }: { label?: string; rows?: number }) { return <div role="status" aria-label={label} aria-busy="true" className="catalog-loading"><span className="sr-only">{label}</span>{Array.from({ length: rows }, (_, index) => <div key={index} className="catalog-skeleton" />)}</div>; }
