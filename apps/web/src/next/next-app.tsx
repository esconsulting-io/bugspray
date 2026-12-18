import "./acorn";
import type { FindingListResponse, TenantRole } from "@shared/types";
import { Bug, ChevronsUpDown, LayoutTemplate, MessageSquare, Package, Ruler, Settings, SquareCheckBig, TriangleAlert, Undo2, type LucideIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { Link, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { api } from "../api";
import { DesignRulesPage } from "./design-rules";
import { FindingReviewPage } from "./finding-review";
import { FindingsHomePage } from "./findings-home";
import { ProductDetailPage } from "./product-detail";
import { ProductsPage } from "./products";
import { RuleTracePage, RuleTracesPage } from "./rule-traces";
import { SettingsPage } from "./settings";
import { TestSuitesPage } from "./test-suites";
import { WorkflowPage } from "./workflow";

// Blueprints load on first visit, so their screens don't slow the first load of every other page.
const BlueprintLibraryPage = lazy(() => import("./blueprint-library").then((module) => ({ default: module.BlueprintLibraryPage })));
const BlueprintGuidePage = lazy(() => import("./blueprint-guide").then((module) => ({ default: module.BlueprintGuidePage })));
const BlueprintDetailPage = lazy(() => import("./blueprint-detail").then((module) => ({ default: module.BlueprintDetailPage })));
const BlueprintEditorPage = lazy(() => import("./blueprint-editor").then((module) => ({ default: module.BlueprintEditorPage })));
const BlueprintCheckPage = lazy(() => import("./blueprint-check").then((module) => ({ default: module.BlueprintCheckPage })));
const blueprintScreen = (screen: ReactNode) => (
  <Suspense fallback={<div role="status" aria-live="polite" className="p-7 text-sm text-[#6b6b6b]">Loading blueprints…</div>}>{screen}</Suspense>
);
import { classicPathFor } from "./paths";
import { SearchField, ShellHeaderContext } from "./shared";

export type NextUser = { email: string; name: string | null; role?: TenantRole } | null | undefined;

type Destination = { label: string; to: string; icon: LucideIcon; current: (pathname: string) => boolean; count?: number | null };

function NavigationLink({ destination, pathname }: { destination: Destination; pathname: string }) {
  const Icon = destination.icon;
  return (
    <li>
      <Link to={destination.to} aria-current={destination.current(pathname) ? "page" : undefined}>
        <span data-acorn-navigation-icon aria-hidden="true"><Icon className="h-4 w-4" /></span>
        <span data-acorn-navigation-label>{destination.label}</span>
        {destination.count != null && <span className="bugspray-next-mono ml-auto text-xs text-[#6b6b6b]">{destination.count}</span>}
      </Link>
    </li>
  );
}

function NavigationSection({ label, destinations, pathname }: { label: string; destinations: Destination[]; pathname: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="px-2 pb-1.5 pt-1 text-xs font-medium text-[#6b6b6b]">{label}</span>
      <ul>{destinations.map((destination) => <NavigationLink key={destination.to} destination={destination} pathname={pathname} />)}</ul>
    </div>
  );
}

function roleLabel(role: TenantRole | undefined) {
  if (!role) return "Member";
  return role === "read_only" ? "Read only" : role.charAt(0).toUpperCase() + role.slice(1);
}

function ApplicationNavigation({ pathname, user, findingsTotal }: { pathname: string; user: NextUser; findingsTotal: number | null }) {
  const { search } = useLocation();
  const workspace: Destination[] = [
    { label: "Findings", to: "/next", icon: TriangleAlert, count: findingsTotal, current: (path) => path === "/next" || path.startsWith("/next/findings") },
    { label: "Sessions", to: "/sessions", icon: MessageSquare, current: () => false }
  ];
  const catalog: Destination[] = [
    { label: "Products", to: "/next/products", icon: Package, current: (path) => path.startsWith("/next/products") },
    { label: "Blueprints", to: "/next/blueprints", icon: LayoutTemplate, current: (path) => path.startsWith("/next/blueprints") },
    { label: "Test suites", to: "/next/test-suites", icon: SquareCheckBig, current: (path) => path.startsWith("/next/test-suites") },
    { label: "Design rules", to: "/next/rules", icon: Ruler, current: (path) => path.startsWith("/next/rules") }
  ];
  const bottom: Destination[] = [
    { label: "Settings", to: "/next/settings", icon: Settings, current: (path) => path.startsWith("/next/settings") },
    { label: "Classic view", to: classicPathFor(pathname) + search, icon: Undo2, current: () => false }
  ];

  return (
    <acorn-navigation slot="application-navigation" class="bugspray-next-navigation">
      <nav aria-label="Bugspray">
        <div data-acorn-navigation-header>
          <Link to="/next" aria-label="Bugspray home" className="flex items-center gap-2.5">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[#171717] text-[#fafafa]"><Bug aria-hidden="true" className="h-3.5 w-3.5" /></span>
            <span className="flex flex-1 flex-col">
              <span className="text-sm font-medium leading-[18px]">Bugspray</span>
              <span className="text-xs leading-4 text-[#6b6b6b]">Syncly team</span>
            </span>
            <ChevronsUpDown aria-hidden="true" className="h-3.5 w-3.5 text-[#6b6b6b]" />
          </Link>
        </div>
        <div data-acorn-navigation-primary className="flex flex-col gap-4">
          <NavigationSection label="Workspace" destinations={workspace} pathname={pathname} />
          <NavigationSection label="Catalog" destinations={catalog} pathname={pathname} />
        </div>
        <div data-acorn-navigation-bottom>
          <ul>{bottom.map((destination) => <NavigationLink key={destination.label} destination={destination} pathname={pathname} />)}</ul>
        </div>
        <div data-acorn-navigation-footer>
          <div className="flex items-center gap-2.5 px-2 pt-2.5">
            <acorn-avatar name={user?.name || user?.email || "Local user"} size={28}></acorn-avatar>
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-[13px] font-medium leading-[18px]">{user?.name || user?.email || "Local user"}</span>
              <span className="text-xs leading-4 text-[#6b6b6b]">{roleLabel(user?.role)}</span>
            </span>
          </div>
        </div>
      </nav>
    </acorn-navigation>
  );
}

const HEADER_SEARCH_ID = "bugspray-next-search";
const shortcutLabel = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K";

/** Searches findings from any new-view page; ⌘K / Ctrl+K focuses it. */
function HeaderSearch() {
  const navigate = useNavigate();

  useEffect(() => {
    function focusSearch(event: KeyboardEvent) {
      if (event.key.toLowerCase() !== "k" || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      event.preventDefault();
      document.getElementById(HEADER_SEARCH_ID)?.focus();
    }
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, []);

  return (
    <form
      role="search"
      className="flex items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const q = String(new FormData(event.currentTarget).get("q") ?? "").trim();
        navigate(q ? `/next?${new URLSearchParams({ q })}` : "/next");
      }}
    >
      <SearchField
        id={HEADER_SEARCH_ID}
        name="q"
        className="w-[220px]"
        aria-label="Search findings"
        aria-keyshortcuts="Meta+K Control+K"
        placeholder="Search findings"
      />
      <acorn-kbd aria-hidden="true"><kbd>{shortcutLabel}</kbd></acorn-kbd>
    </form>
  );
}

export default function NextApp({ user }: { user: NextUser }) {
  const pathname = useLocation().pathname;
  const [breadcrumbs, setBreadcrumbs] = useState<HTMLElement | null>(null);
  const [actions, setActions] = useState<HTMLElement | null>(null);
  const [findingsTotal, setFindingsTotal] = useState<number | null>(null);
  const canAuthor = user?.role !== "read_only";

  useEffect(() => {
    void api<FindingListResponse>("/api/findings?pageSize=1")
      .then((data) => setFindingsTotal(data.pagination?.total ?? data.findings.length))
      .catch(() => setFindingsTotal(null));
  }, []);

  return (
    <div className="bugspray-next">
      <acorn-app-layout>
        <ApplicationNavigation pathname={pathname} user={user} findingsTotal={findingsTotal} />
        <div className="bugspray-next-workspace">
          <acorn-surface-header breadcrumbs>
            <acorn-breadcrumb slot="breadcrumbs">
              <nav aria-label="Breadcrumb" ref={setBreadcrumbs} />
            </acorn-breadcrumb>
            <div slot="actions" className="flex items-center gap-2">
              <HeaderSearch />
              <div ref={setActions} className="flex items-center gap-2" />
            </div>
          </acorn-surface-header>
          <ShellHeaderContext.Provider value={{ breadcrumbs, actions }}>
            <main className="bugspray-next-content">
              <Routes>
                <Route path="/next" element={<FindingsHomePage />} />
                <Route path="/next/findings/:id" element={<FindingReviewPage canContribute={canAuthor} canMerge={!user?.role || user.role === "admin" || user.role === "owner"} />} />
                <Route path="/next/products" element={<ProductsPage canAuthor={canAuthor} />} />
                <Route path="/next/settings" element={<SettingsPage />} />
                <Route path="/next/products/:productId" element={<ProductDetailPage canAuthor={canAuthor} />} />
                <Route path="/next/products/:productId/areas/:areaId" element={<ProductDetailPage canAuthor={canAuthor} />} />
                <Route path="/next/products/:productId/workflows/:workflowId" element={<WorkflowPage canAuthor={canAuthor} />} />
                <Route path="/next/blueprints" element={blueprintScreen(<BlueprintLibraryPage canAuthor={canAuthor} />)} />
                <Route path="/next/blueprints/how-it-works" element={blueprintScreen(<BlueprintGuidePage />)} />
                <Route path="/next/blueprints/:blueprintId" element={blueprintScreen(<BlueprintDetailPage canAuthor={canAuthor} />)} />
                <Route path="/next/blueprints/:blueprintId/draft" element={blueprintScreen(<BlueprintEditorPage canAuthor={canAuthor} />)} />
                <Route path="/next/blueprints/:blueprintId/checks/:checkId" element={blueprintScreen(<BlueprintCheckPage canAuthor={canAuthor} />)} />
                <Route path="/next/test-suites" element={<TestSuitesPage />} />
                <Route path="/next/rules" element={<DesignRulesPage canAuthor={canAuthor} />} />
                <Route path="/next/rules/traces" element={<RuleTracesPage />} />
                <Route path="/next/rules/traces/:traceId" element={<RuleTracePage />} />
                <Route path="/next/*" element={<FindingsHomePage />} />
              </Routes>
            </main>
          </ShellHeaderContext.Provider>
        </div>
      </acorn-app-layout>
    </div>
  );
}
