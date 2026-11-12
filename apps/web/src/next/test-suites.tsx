import type { CandidateInventoryList, CandidateInventoryView } from "@shared/suite-inventory-import";
import type { RegisteredSuite } from "@shared/suite-registry";
import type { WorkflowReferenceResult } from "@shared/catalog-retrieval";
import { ArrowRight, ChevronRight, Github, Link2, RefreshCw, X } from "lucide-react";
import { useCallback, useState, type CSSProperties, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { catalogApi } from "../catalog-api";
import {
  checkedLabel,
  copyToClipboard,
  discoveryCopy,
  discoveryReadinessMessage,
  freshnessLabels,
  freshnessNotes,
  inventoryLabel,
  inventoryMessages,
  manifestUrl,
  snapshotQuery,
  suiteCopy,
  suiteHelp,
  useAbortableLoad,
  useSuiteDiscoveryForm,
  useSuiteInventoryPage
} from "../suite-state";
import { PageHeading, SelectControl, ShellHeader, type BadgeTone } from "./shared";

const PAGE_PATH = "/next/test-suites";
const muted = "text-[#6b6b6b]";
const mono = "font-mono text-[13px] leading-[18px]";
type OpenChange = CustomEvent<{ open: boolean }>;

/* ----------------------------------------------------------------------------------------------
 * Small Acorn compositions (local to this page)
 * -------------------------------------------------------------------------------------------- */

type ActionProps = {
  children: ReactNode;
  onClick: () => void;
  variant?: "primary" | "secondary" | "ghost" | "link";
  size?: "xs" | "sm";
  disabled?: boolean;
  loading?: boolean;
  label?: string;
  slot?: string;
};

/** A native button enhanced by Acorn Button; secondary/small unless stated. */
function Action(props: ActionProps) {
  const host = { slot: props.slot, variant: props.variant ?? "secondary", size: props.size ?? "sm", loading: props.loading === true };
  return <acorn-button {...host}><button type="button" aria-label={props.label} disabled={props.disabled} onClick={props.onClick}>{props.children}</button></acorn-button>;
}

/** Inline text action in the design's link blue, aligned flush with surrounding copy. */
function TextAction({ children, disabled, onClick }: { children: ReactNode; disabled?: boolean; onClick: () => void }) {
  return <button type="button" disabled={disabled} onClick={onClick} className="inline-flex items-center gap-1 self-start text-[13px] leading-5 text-[#2563eb] hover:underline disabled:text-[#9e9e9e] disabled:no-underline">{children}</button>;
}

/** Solid Acorn badge for a label; neutral unless a tone is given. */
function badge(text: ReactNode, tone: BadgeTone = "neutral") {
  return <acorn-badge tone={tone}><span data-acorn-badge-label>{text}</span></acorn-badge>;
}

const statusTone = (status: string): BadgeTone => status === "ready" || status === "enabled" ? "success" : status === "not_imported" || status === "disabled" ? "neutral" : "warning";
const freshnessTone = (freshness: string): BadgeTone => freshness === "current" ? "neutral" : "warning";

function Eyebrow({ children }: { children: ReactNode }) {
  return <span className={`text-xs font-medium uppercase leading-4 tracking-[0.04em] ${muted}`}>{children}</span>;
}

function CloseButton({ marker, label }: { marker: "drawer" | "dialog"; label: string }) {
  const attributes = marker === "drawer" ? { "data-acorn-drawer-close": "" } : { "data-acorn-dialog-close": "" };
  return (
    <acorn-button variant="ghost" size="icon-sm">
      <button type="button" aria-label={label} title={label} {...attributes}><X aria-hidden="true" className="h-4 w-4" /></button>
    </acorn-button>
  );
}

/** Copies one provenance value and reports the outcome next to the control. */
function CopyValue({ value, label }: { value?: string | null; label: string }) {
  const [message, setMessage] = useState("");
  return (
    <span className="inline-flex items-center gap-2">
      <Action variant="ghost" size="xs" disabled={!value} onClick={() => void copyToClipboard(value!, label).then(setMessage)}>
        <span title={value || "Unavailable"} className="inline-flex items-center gap-1.5">{label}<Link2 aria-hidden="true" className="h-3.5 w-3.5" /></span>
      </Action>
      {message && <span role="status" className={`break-all text-xs ${muted}`}>{message}</span>}
    </span>
  );
}

const Loading = (props: { label: string }) => (
  <p className="suites-loading" role="status" aria-live="polite"><acorn-loading-indicator aria-hidden="true"></acorn-loading-indicator><span>{props.label}</span></p>
);

type Column = { label: ReactNode; end?: boolean; width?: string };

/** The new view's 8px bordered management table (36px header, 64px rows); cell rules live in `suitesStyles`. */
function SuitesTable({ caption, columns, rows }: { caption: string; columns: Column[]; rows: ReactNode }) {
  const headings = columns.map((col, i) => <th scope="col" key={i} style={{ width: col.width }} data-end={col.end || undefined}>{col.label}</th>);
  return (
    <div className="suites-table">
      <acorn-table variant="management">
        <table><caption className="sr-only">{caption}</caption><thead><tr>{headings}</tr></thead><tbody>{rows}</tbody></table>
      </acorn-table>
    </div>
  );
}

/** A table row that opens `onOpen` when clicked anywhere outside its own links and buttons; ends with a chevron cell. */
function OpenableRow({ onOpen, children }: { onOpen: () => void; children: ReactNode }) {
  return (
    <tr data-openable="" onClick={(event) => { if (!(event.target as Element).closest("a, button")) onOpen(); }}>
      {children}
      <td aria-hidden="true" data-end=""><ChevronRight className="suites-chevron" /></td>
    </tr>
  );
}

const suitesStyles = `
.suites-table { overflow: hidden; border: 1px solid #e5e5e5; border-radius: 8px; }
.suites-table table { width: 100%; }
.suites-table th, .suites-table td { padding-inline: 16px; }
.suites-table thead th { height: 36px; padding-block: 0; font-size: 13px; line-height: 16px; font-weight: 500; color: #6b6b6b; }
.suites-table tbody tr { height: 64px; }
.suites-table tbody tr:last-child > * { border-bottom-width: 0; }
.suites-table [data-end] { text-align: right; }
.suites-table tr[data-openable] { cursor: pointer; }
.suites-chevron { width: 16px; height: 16px; margin-left: auto; color: #6b6b6b; }
.suites-loading { display: flex; align-items: center; gap: 8px; padding-block: 40px; font-size: 14px; color: #6b6b6b; }
`;

/* ----------------------------------------------------------------------------------------------
 * Inventory and freshness states
 * -------------------------------------------------------------------------------------------- */

type NoticeActions = { onRefresh: () => void; onDiscovery: () => void };

function NoticeAction({ status, data, actions, slot }: { status: string; data: CandidateInventoryView | CandidateInventoryList; actions: NoticeActions; slot?: string }) {
  if (status === "disabled" || status === "configuration_error") return <Action slot={slot} onClick={actions.onDiscovery}>Open discovery settings</Action>;
  if (status === "missing" && data.scope) {
    return <acorn-button slot={slot} variant="secondary" size="sm"><a href={`https://github.com/${data.scope.repository}`} target="_blank" rel="noreferrer">View repository</a></acorn-button>;
  }
  return <Action slot={slot} onClick={actions.onRefresh}><RefreshCw aria-hidden="true" className="h-3.5 w-3.5" />Refresh status</Action>;
}

/** Status guidance for a list or candidate: absence states read as empty states, failures as warnings. */
function InventoryNotice({ data, actions }: { data: CandidateInventoryView | CandidateInventoryList; actions: NoticeActions }) {
  const message = inventoryMessages[data.status];
  if (!message) return null;
  const absent = data.status === "not_imported" || data.status === "disabled";
  if (absent) {
    return (
      <acorn-empty-state variant="panel" data-inventory-status={data.status}>
        <h2 slot="heading" className="text-sm font-medium">{message[0]}</h2>
        <p slot="description" className={`text-sm ${muted}`}>{message[1]}{data.reason && <span role="alert" className="mt-1 block text-[#b42318]">{data.reason}</span>}</p>
        <NoticeAction slot="actions" status={data.status} data={data} actions={actions} />
      </acorn-empty-state>
    );
  }
  return (
    <acorn-inline-alert tone="warning" data-inventory-status={data.status}>
      <div data-acorn-inline-alert-message>
        <p className="font-medium">{inventoryLabel(data.status)} · {message[0]}</p>
        <p>{message[1]}</p>
        {data.reason && <p role="alert" className="break-words">{data.reason}</p>}
      </div>
      <div data-acorn-inline-alert-actions><NoticeAction status={data.status} data={data} actions={actions} /></div>
    </acorn-inline-alert>
  );
}

function FreshnessNotice({ freshness, onRefresh }: { freshness?: string; onRefresh: () => void }) {
  const navigate = useNavigate();
  if (freshness !== "superseded" && freshness !== "unverified") return null;
  return (
    <acorn-inline-alert tone="warning">
      <div data-acorn-inline-alert-message>
        <p className="font-medium">{freshnessLabels[freshness]}</p>
        <p>{freshnessNotes[freshness]}</p>
      </div>
      <div data-acorn-inline-alert-actions>
        {freshness === "superseded"
          ? <Action onClick={() => navigate(PAGE_PATH)}>Back to snapshots</Action>
          : <Action onClick={onRefresh}><RefreshCw aria-hidden="true" className="h-3.5 w-3.5" />Refresh status</Action>}
      </div>
    </acorn-inline-alert>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Repository snapshots (list)
 * -------------------------------------------------------------------------------------------- */

function ProductLink({ productId, productName }: { productId?: string; productName: string }) {
  return productId ? <Link to={`/next/products/${encodeURIComponent(productId)}`} className="font-medium text-[#171717] hover:underline">{productName}</Link> : <span>{productName}</span>;
}

function BindingSummary({ data, productName }: { data: CandidateInventoryList; productName: string }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#e5e5e5] px-4 py-3 text-sm" aria-label="Repository binding">
      <div className="flex min-w-0 flex-wrap items-center gap-x-6 gap-y-1">
        <span className="inline-flex items-center gap-2 font-medium"><Github aria-hidden="true" className="h-4 w-4" />{data.scope?.repository || "No repository bound"}</span>
        <span className={muted}>Product <ProductLink productId={data.scope?.productId} productName={productName} /></span>
        {data.manifestPath && <code className={`${mono} ${muted}`}>{data.manifestPath}</code>}
      </div>
      {badge(data.status === "enabled" ? "Automatic discovery" : inventoryLabel(data.status), data.status === "enabled" ? "info" : statusTone(data.status))}
    </div>
  );
}

function SnapshotRow({ row, scope }: { row: CandidateInventoryList["candidates"][number]; scope?: CandidateInventoryList["scope"] }) {
  const navigate = useNavigate();
  const href = `${PAGE_PATH}?${snapshotQuery(row, scope)}`;
  return (
    <OpenableRow onOpen={() => navigate(href)}>
      <th scope="row"><Link className="text-sm font-medium hover:underline" to={href}>PR #{row.pullRequestNumber}</Link></th>
      <td><code className={mono} title={row.candidateCommit}>{row.candidateCommit.slice(0, 12)}</code></td>
      <td>{badge(inventoryLabel(row.status), statusTone(row.status))}</td>
      <td data-end="" className={`whitespace-nowrap text-[13px] ${muted}`}>{checkedLabel(row.checkedAt)}</td>
    </OpenableRow>
  );
}

function SnapshotList({ data, productName, actions }: { data: CandidateInventoryList; productName: string; actions: NoticeActions }) {
  if (!data.scope && data.status !== "enabled") return <InventoryNotice data={data} actions={actions} />;
  return (
    <>
      <BindingSummary data={data} productName={productName} />
      <section aria-labelledby="snapshots-heading" className="flex flex-col gap-3 pt-2">
        <div className="flex flex-col gap-0.5">
          <h2 id="snapshots-heading" className="text-base font-medium leading-6">Recent snapshots</h2>
          <p className={`text-[13px] leading-[18px] ${muted}`}>{suiteCopy.snapshotsIntro}</p>
        </div>
        {data.status !== "enabled" && <InventoryNotice data={data} actions={actions} />}
        {data.status === "enabled" && !data.candidates.length && (
          <acorn-empty-state variant="panel">
            <h2 slot="heading" className="text-sm font-medium">No candidate imports yet.</h2>
            <p slot="description" className={`text-sm ${muted}`}>Opening or updating a PR will discover <code className={mono}>{data.manifestPath}</code>.</p>
          </acorn-empty-state>
        )}
        {!!data.candidates.length && (
          <SuitesTable caption="Candidate snapshots" columns={[
            { label: "Pull request", width: "160px" },
            { label: "Candidate", width: "180px" },
            { label: "Import status" },
            { label: "Checked", end: true, width: "200px" },
            { label: <span className="sr-only">Open</span>, width: "40px" }
          ]} rows={<>
            {data.candidates.map((row) => <SnapshotRow key={`${row.pullRequestNumber}:${row.candidateCommit}`} row={row} scope={data.scope} />)}
          </>} />
        )}
      </section>
      <p className={`text-xs leading-4 ${muted}`}>{suiteCopy.footnote}</p>
    </>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Exact-candidate inventory
 * -------------------------------------------------------------------------------------------- */

function ProvenanceItem({ term, children }: { term: string; children: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-1.5"><dt><Eyebrow>{term}</Eyebrow></dt><dd className="min-w-0 text-sm">{children}</dd></div>;
}

function CandidateDetails({ data, productName, actions, onSelect }: { data: CandidateInventoryView; productName: string; actions: NoticeActions; onSelect: (suite: RegisteredSuite) => void }) {
  const suites = data.inventory?.manifest.suites;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="flex flex-wrap items-center gap-2">
          {badge(inventoryLabel(data.status), statusTone(data.status))}
          {data.freshness && badge(freshnessLabels[data.freshness] || data.freshness, freshnessTone(data.freshness))}
        </span>
        <span className={`text-[13px] ${muted}`}>Checked {checkedLabel(data.checkedAt)}</span>
      </div>

      <dl className="grid grid-cols-1 gap-4 rounded-lg border border-[#e5e5e5] p-4 md:grid-cols-[1fr_1fr_auto]">
        <ProvenanceItem term="Repository / product">
          <span className="flex flex-col gap-0.5">
            <span className="break-all">{data.scope?.repository || "Unavailable"} / <ProductLink productId={data.scope?.productId} productName={productName} /></span>
            <span className={`break-all text-xs ${muted}`}>Product ID: {data.scope?.productId || "Unavailable"} · Workspace: {data.scope?.workspaceId || "Unavailable"}</span>
          </span>
        </ProvenanceItem>
        <ProvenanceItem term="Manifest at this commit"><code className={`${mono} break-all`}>{data.manifestPath || "Unavailable"}</code></ProvenanceItem>
        <ProvenanceItem term="Provenance">
          <span className="flex flex-col items-start gap-1">
            <CopyValue value={data.candidateCommit} label="Full commit" />
            <CopyValue value={data.manifestDigest} label="SHA-256" />
          </span>
        </ProvenanceItem>
      </dl>

      <InventoryNotice data={data} actions={actions} />
      <FreshnessNotice freshness={data.freshness} onRefresh={actions.onRefresh} />

      {suites && (
        <section aria-labelledby="declared-suites-heading" className="flex flex-col gap-3 pt-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="declared-suites-heading" className="flex items-center gap-2 text-base font-medium leading-6">Declared suites {badge(suites.length)}</h2>
            <span className={`text-[13px] ${muted}`}>Read-only · Edit declarations in the repository</span>
          </div>
          {suites.length ? (
            <SuitesTable caption="Declared suites" columns={[
              { label: "Suite" },
              { label: "Workflow references", end: true, width: "260px" },
              { label: <span className="sr-only">Open</span>, width: "40px" }
            ]} rows={<>
              {suites.map((suite) => (
                <OpenableRow key={suite.id} onOpen={() => onSelect(suite)}>
                  <th scope="row">
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <button type="button" className="self-start text-left text-sm font-medium leading-5 text-[#171717] hover:underline" onClick={() => onSelect(suite)}>{suite.name}</button>
                      <span className={`truncate text-[13px] font-normal leading-[18px] ${muted}`}>{suite.description}</span>
                    </span>
                  </th>
                  <td data-end="" className={`whitespace-nowrap text-[13px] ${muted}`}>{suite.workflowIds.length} declared workflow reference{suite.workflowIds.length === 1 ? "" : "s"}</td>
                </OpenableRow>
              ))}
            </>} />
          ) : (
            <acorn-empty-state variant="panel">
              <h2 slot="heading" className="text-sm font-medium">No suites declared</h2>
              <p slot="description" className={`text-sm ${muted}`}>{suiteCopy.emptyManifest}</p>
            </acorn-empty-state>
          )}
        </section>
      )}

      <p className={`text-xs leading-5 ${muted}`}>{data.freshness === "current" && <>{freshnessNotes.current}<br /></>}{suiteCopy.notExecution}</p>
    </>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Suite declaration drawer and its workflow references
 * -------------------------------------------------------------------------------------------- */

const referenceStates: Record<WorkflowReferenceResult["status"] | "pending", { label: string; tone: BadgeTone }> = {
  resolved: { label: "Resolved", tone: "success" },
  archived: { label: "Archived", tone: "neutral" },
  invalid: { label: "Invalid reference", tone: "warning" },
  unavailable: { label: "Unavailable", tone: "neutral" },
  pending: { label: "Pending", tone: "neutral" }
};

function workflowPath(productId: string, workflowId: string) {
  return `/next/products/${encodeURIComponent(productId)}/workflows/${encodeURIComponent(workflowId)}`;
}

function ReferenceRow({ workflowId, item }: { workflowId: string; item?: WorkflowReferenceResult }) {
  const state = referenceStates[item?.status ?? "pending"];
  const workflow = item && "workflow" in item ? item.workflow : null;
  return (
    <li className="flex items-start justify-between gap-4 border-b border-[#e5e5e5] px-4 py-3 last:border-b-0">
      <div className="flex min-w-0 flex-col gap-1">
        {workflow ? (
          <>
            <Link to={workflowPath(workflow.productId, workflow.id)} className="text-sm font-medium leading-5 text-[#171717] hover:underline">{workflow.name}</Link>
            <span className={`text-[13px] leading-[18px] ${muted}`}>{workflow.productName} / {workflow.areaName} · {item!.status === "archived" ? "Archived / inactive" : "Current intent resolved"}</span>
            <span className={`text-[13px] leading-[18px] ${muted}`}>
              Current definition: <Link to={`${workflowPath(workflow.productId, workflow.id)}?${new URLSearchParams({ definitionId: workflow.definitionId })}`} className="break-all underline">{workflow.definitionId}</Link> · Saved version {workflow.sequence}
            </span>
          </>
        ) : (
          <span className={`text-[13px] leading-[18px] ${muted}`}>
            {!item ? "Awaiting catalog lookup" : item.status === "invalid" ? "Invalid reference" : "Missing or unavailable in this product/workspace"}
          </span>
        )}
        <span className="flex flex-wrap items-center gap-2">
          <code className={`${mono} break-all text-[12px]`}>{workflowId}</code>
          <CopyValue value={workflowId} label="Workflow ID" />
        </span>
      </div>
      {badge(state.label, state.tone)}
    </li>
  );
}

function WorkflowReferences({ productId, workflowIds }: { productId: string; workflowIds: string[] }) {
  const load = useCallback((signal: AbortSignal) => catalogApi.resolveCurrentWorkflows(productId, workflowIds, signal), [productId, workflowIds]);
  const references = useAbortableLoad(workflowIds.length ? load : null, `${productId}:${workflowIds.join(",")}`);
  if (!workflowIds.length) return <p className={`text-sm ${muted}`}>No workflow references declared.</p>;
  return (
    <div className="flex flex-col gap-3" aria-label="Declared workflow references">
      <p className={`text-[13px] leading-5 ${muted}`}>{suiteCopy.currentIntent}</p>
      {references.error ? (
        <acorn-inline-alert tone="critical">
          <div data-acorn-inline-alert-message><p>Workflow references unavailable: {references.error}</p></div>
          <div data-acorn-inline-alert-actions><Action onClick={references.reload}>Retry</Action></div>
        </acorn-inline-alert>
      ) : (
        <ul className="overflow-hidden rounded-lg border border-[#e5e5e5]" aria-busy={!references.value || undefined}>
          {workflowIds.map((workflowId) => <ReferenceRow key={workflowId} workflowId={workflowId} item={references.value?.items.find((item) => item.workflowId === workflowId)} />)}
        </ul>
      )}
      <span><Action variant="ghost" size="xs" onClick={references.reload}><RefreshCw aria-hidden="true" className="h-3.5 w-3.5" />Refresh workflow references</Action></span>
    </div>
  );
}

function SuiteDeclaration({ suite, data, pr }: { suite: RegisteredSuite; data: CandidateInventoryView; pr: number }) {
  const manifest = manifestUrl(data);
  return (
    <div className="flex flex-col gap-6 px-6 py-5">
      <dl className="flex flex-wrap gap-x-8 gap-y-3">
        <ProvenanceItem term="Suite ID"><code className={mono}>{suite.id}</code></ProvenanceItem>
        <ProvenanceItem term="Candidate"><code className={mono} title={data.candidateCommit}>{data.candidateCommit?.slice(0, 12)} · PR #{pr}</code></ProvenanceItem>
      </dl>
      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">Declared CI locator</h3>
        <div className="flex flex-col gap-2 rounded-md border border-[#e5e5e5] bg-[#fafafa] px-4 py-3">
          <code className={`${mono} break-all`}>{suite.runner.workflow}</code>
          <code className={`${mono} break-all`}>job: {suite.runner.job} · suite: {suite.runner.suite}</code>
        </div>
      </section>
      <div className="grid grid-cols-1 gap-6 sm:grid-cols-2">
        <section className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">Fixtures</h3>
          {suite.fixtures.length ? suite.fixtures.map((item) => (
            <div key={item.id} className="flex flex-col gap-1"><code className={mono}>{item.id} · {item.version}</code><p className={`text-[13px] leading-5 ${muted}`}>{item.description}</p></div>
          )) : <p className={`text-[13px] ${muted}`}>None declared</p>}
        </section>
        <section className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">Environment</h3>
          {suite.environment.length ? suite.environment.map((item) => (
            <div key={item.service} className="flex flex-col gap-1"><code className={mono}>{item.service} · {item.revision}</code><p className={`text-[13px] leading-5 ${muted}`}>{item.description}</p></div>
          )) : <p className={`text-[13px] ${muted}`}>None declared</p>}
        </section>
      </div>
      <section className="flex flex-col gap-3 border-t border-[#e5e5e5] pt-5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-medium">Workflow references</h3>
          {badge(`${suite.workflowIds.length} declared`)}
        </div>
        {data.inventory && <WorkflowReferences productId={data.inventory.productId} workflowIds={suite.workflowIds} />}
      </section>
      <footer className="flex flex-col gap-3 border-t border-[#e5e5e5] pt-5">
        <p className={`text-[13px] ${muted}`}>Read-only declaration · This is not a test result.</p>
        {manifest && (
          <acorn-button variant="secondary" size="sm">
            <a href={manifest} target="_blank" rel="noreferrer"><ArrowRight aria-hidden="true" className="h-3.5 w-3.5" />View manifest at this commit</a>
          </acorn-button>
        )}
      </footer>
    </div>
  );
}

function DeclarationDrawer({ suite, data, pr, onClose }: { suite: RegisteredSuite | null; data: CandidateInventoryView | null; pr: number; onClose: () => void }) {
  // Always mounted: Drawer relocates its content node into its own viewport, so React only updates what is inside it.
  return (
    <acorn-drawer
      size="md"
      controlled={true}
      open={Boolean(suite && data)}
      closeOnOutsidePointer={true}
      style={{ "--acorn-drawer-width-md": "39rem", "--app-header-inset": "24px" } as CSSProperties}
      ondrawer-open-change={(event: Event) => { if (!(event as OpenChange).detail.open) onClose(); }}
    >
      <section data-acorn-drawer-content>
        <header>
          <acorn-surface-header>
            <div slot="heading" className="flex min-w-0 flex-col gap-1.5 py-2">
              <Eyebrow>Test suite · Declaration</Eyebrow>
              <acorn-heading size="lg"><h2 data-acorn-drawer-title className="tracking-[-0.01em]">{suite?.name || "Test suite"}</h2></acorn-heading>
              {suite?.description && <p data-acorn-drawer-description className={`text-sm font-normal ${muted}`}>{suite.description}</p>}
            </div>
            <span slot="dismiss"><CloseButton marker="drawer" label="Close declaration" /></span>
          </acorn-surface-header>
        </header>
        <div data-acorn-drawer-body>{suite && data && <SuiteDeclaration key={suite.id} suite={suite} data={data} pr={pr} />}</div>
      </section>
    </acorn-drawer>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Dialogs: discovery settings and "How test suites connect"
 * -------------------------------------------------------------------------------------------- */

function DialogShell({ open, onRequestClose, title, description, width, footer, children, dismissible = false }: {
  open: boolean;
  onRequestClose: () => void;
  title: string;
  description: string;
  width: string;
  footer: ReactNode;
  children: ReactNode;
  dismissible?: boolean;
}) {
  const requestChange = (event: Event) => (event as OpenChange).detail.open || onRequestClose();
  const insets = { "--acorn-dialog-max-inline-size": width, "--app-header-inset": "24px", "--app-footer-inset": "24px" } as CSSProperties;
  return (
    <acorn-dialog style={insets} ondialog-open-change={requestChange} closeOnOutsidePointer={dismissible} open={open} controlled={true}>
      <section data-acorn-dialog-content>
        <header className="suites-dialog-header">
          <div className="flex basis-full items-center justify-between gap-3">
            <acorn-heading size="lg"><h2 data-acorn-dialog-title className="tracking-[-0.01em]">{title}</h2></acorn-heading>
            <CloseButton marker="dialog" label={`Close ${title.toLowerCase()}`} />
          </div>
          <div data-acorn-dialog-description className={`basis-full text-sm ${muted}`}>{description}</div>
        </header>
        <div data-acorn-dialog-body><div className="flex flex-col gap-5 px-6 py-5">{children}</div></div>
        <footer className="items-center">{footer}</footer>
      </section>
    </acorn-dialog>
  );
}

function HelpDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <DialogShell open={open} onRequestClose={onClose} dismissible title={suiteHelp.title} description={suiteHelp.description} width="42.5rem" footer={
      <>
        <p className={`mr-auto text-xs leading-5 ${muted}`}>{suiteHelp.caution[0]}<br />{suiteHelp.caution[1]}</p>
        <Action variant="primary" onClick={onClose}>Got it</Action>
      </>
    }>
      <p className="text-[15px] leading-6">{suiteHelp.definition}</p>
      <div className="flex flex-col gap-2">
        <div className="rounded-md border border-[#e5e5e5] bg-[#fafafa] px-4 py-3 text-sm font-medium">{suiteHelp.hierarchy}</div>
        <p className={`text-[13px] leading-5 ${muted}`}>{suiteHelp.hierarchyDescription}</p>
      </div>
      <ol className="flex flex-col gap-4">
        {suiteHelp.steps.map(([title, description], index) => (
          <li key={title} className="flex gap-3">
            <span aria-hidden="true" className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-[#e5e5e5] text-xs ${muted}`}>{index + 1}</span>
            <div className="flex flex-col gap-1"><h3 className="text-sm font-medium">{title}</h3><p className={`text-[13px] leading-5 ${muted}`}>{description}</p></div>
          </li>
        ))}
      </ol>
    </DialogShell>
  );
}

function DiscoveryDialog({ open, onClose, onSaved }: { open: boolean; onClose: () => void; onSaved: () => void }) {
  const form = useSuiteDiscoveryForm(open, onSaved);
  const { settings } = form;
  const readiness = settings && discoveryReadinessMessage(settings);
  const productOptions = [
    ...(form.unlistedProductId ? [{ value: form.unlistedProductId, label: `Current product · ${form.unlistedProductId}` }] : []),
    ...form.products.map((product) => ({ value: product.id, label: product.name }))
  ];
  const close = () => { if (!form.busy) onClose(); };
  return (
    <DialogShell open={open} onRequestClose={close} title={discoveryCopy.title} description={discoveryCopy.description} width="40rem" footer={
      <>
        <Action disabled={form.busy} onClick={onClose}>{settings?.canManage ? "Cancel" : "Close"}</Action>
        {settings?.canManage && <Action variant="primary" disabled={!form.canSave} loading={form.busy} onClick={form.save}>{form.busy ? "Saving…" : "Save discovery"}</Action>}
      </>
    }>
      {!settings ? (
        form.error ? (
          <acorn-inline-alert tone="critical">
            <div data-acorn-inline-alert-message><p role="alert">{form.error}</p></div>
            <div data-acorn-inline-alert-actions><Action onClick={form.reload}>Try again</Action></div>
          </acorn-inline-alert>
        ) : <Loading label="Loading discovery settings…" />
      ) : (
        <>
          {!settings.canManage && <p className={`rounded-md bg-[#fafafa] px-3 py-2 text-[13px] ${muted}`}>{discoveryCopy.viewOnly}</p>}

          <div className="flex flex-col gap-1.5">
            <span id="discovery-repository-label" className="text-sm font-medium">Repository</span>
            <div aria-labelledby="discovery-repository-label" role="group" className="flex items-center gap-3 rounded-md border border-[#e5e5e5] px-3 py-2.5 text-sm">
              <Github aria-hidden="true" className="h-4 w-4 text-[#6b6b6b]" />
              <span className="min-w-0 flex-1 truncate">{settings.repository?.fullName || "No repository connected"}</span>
              {settings.connectionReady && <acorn-badge variant="dot" tone="success"><span data-acorn-badge-label>Connected</span></acorn-badge>}
            </div>
            <div className={`flex flex-wrap items-center justify-between gap-2 text-[13px] ${muted}`}>
              <span>{settings.connectionReady ? discoveryCopy.connected : discoveryCopy.notConnected}</span>
              {settings.canManage && <Link to="/next/settings?section=integrations" className="text-[#2563eb] hover:underline">{settings.connectionReady ? "Manage GitHub" : "Connect GitHub"} →</Link>}
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="discovery-product" className="text-sm font-medium">Product</label>
            <acorn-select class="block w-full" controlled={true} value={form.productId || null} onselect-change-request={(event: Event) => form.setProductId((event as CustomEvent<{ value: string | null }>).detail.value || "")}>
              <SelectControl id="discovery-product" disabled={!form.editable} aria-describedby="discovery-product-help" options={productOptions}>
                <option value="">Choose a product</option>
              </SelectControl>
            </acorn-select>
            <span id="discovery-product-help" className={`text-[13px] ${muted}`}>{discoveryCopy.productHint}</span>
            {form.cursor && <TextAction disabled={form.loadingProducts || !form.editable} onClick={form.moreProducts}>{form.loadingProducts ? "Loading products…" : "Load more products"}</TextAction>}
            {!form.products.length && !form.cursor && settings.canManage && <Link to="/next/products" className="text-[13px] text-[#2563eb] hover:underline">Create a product →</Link>}
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="discovery-manifest" className="text-sm font-medium">Manifest path</label>
            <acorn-input>
              <input id="discovery-manifest" type="text" className="font-mono" value={form.manifestPath} maxLength={300} disabled={!form.editable} aria-describedby="discovery-manifest-help" onChange={(event) => form.setManifestPath(event.target.value)} />
            </acorn-input>
            <span id="discovery-manifest-help" className={`text-[13px] ${muted}`}>{discoveryCopy.manifestHint}</span>
          </div>

          <acorn-checkbox style={{ "--acorn-checkbox-row-background": "transparent" } as CSSProperties}>
            <label>
              <input type="checkbox" checked={form.enabled} disabled={!form.editable} aria-labelledby="discovery-automatic-label" aria-describedby="discovery-automatic-help" onChange={(event) => form.setEnabled(event.target.checked)} />
              <span className="flex flex-col gap-0.5">
                <span id="discovery-automatic-label" className="text-sm font-medium">Automatic discovery</span>
                <span id="discovery-automatic-help" data-checkbox-description className="text-[13px]">{discoveryCopy.automaticHint}</span>
              </span>
            </label>
          </acorn-checkbox>

          <section className="flex flex-col gap-2 rounded-md border border-[#e5e5e5] bg-[#fafafa] p-4">
            <h3 className="text-sm font-medium">What happens next</h3>
            {discoveryCopy.nextSteps.map((line) => <p key={line} className={`text-[13px] leading-5 ${muted}`}>{line}</p>)}
          </section>

          {settings.source === "deployment" && <p className={`text-[13px] ${muted}`}>{discoveryCopy.deployment}</p>}
          {settings.reason && <acorn-inline-alert tone="warning"><div data-acorn-inline-alert-message><p>{settings.reason}</p></div></acorn-inline-alert>}
          {readiness && <acorn-inline-alert tone="warning"><div data-acorn-inline-alert-message><p>{readiness}</p></div></acorn-inline-alert>}
          {form.error && (
            <acorn-inline-alert tone="critical">
              <div data-acorn-inline-alert-message><p role="alert">{form.error}</p></div>
              <div data-acorn-inline-alert-actions><Action disabled={form.busy} onClick={form.reload}>Reload current settings</Action></div>
            </acorn-inline-alert>
          )}
        </>
      )}
    </DialogShell>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Page
 * -------------------------------------------------------------------------------------------- */

export function TestSuitesPage() {
  const [params] = useSearchParams();
  const page = useSuiteInventoryPage(params);
  const { candidate, pr, exact, list, data, error, productName, refresh, selected, setSelected, setDiscovery, setHelp } = page;
  const actions: NoticeActions = { onRefresh: refresh, onDiscovery: () => setDiscovery(true) };

  const crumbs = exact
    ? [{ label: "Catalog" }, { label: "Test suites", to: PAGE_PATH }, { label: `PR #${pr}` }]
    : [{ label: "Catalog" }, { label: "Test suites" }];
  const discoveryButton = !exact && (
    <Action variant="primary" onClick={() => setDiscovery(true)}>{list?.status === "disabled" ? "Set up discovery" : "Discovery settings"}</Action>
  );

  return (
    <div className="flex flex-col gap-6 px-8 pb-6 pt-8">
      <style>{suitesStyles}</style>
      <ShellHeader crumbs={crumbs} actions={discoveryButton || undefined} />
      <div className="flex flex-col gap-2">
        <PageHeading
          title={exact ? `PR #${pr}` : "Test suites"}
          description={exact ? `Suite declarations for candidate ${candidate.slice(0, 12)}.` : suiteCopy.overview}
          actions={<Action onClick={refresh}><RefreshCw aria-hidden="true" className="h-3.5 w-3.5" />{exact ? "Refresh status" : "Refresh"}</Action>}
        />
        {!exact && <TextAction onClick={() => setHelp(true)}>How test suites connect<ArrowRight aria-hidden="true" className="h-3 w-3" /></TextAction>}
      </div>

      <div className="flex flex-col gap-4" aria-busy={!error && !data && !list ? true : undefined}>
        {error ? (
          <acorn-inline-alert tone="critical">
            <div data-acorn-inline-alert-message><p className="font-medium">Inventory unavailable</p><p role="alert">{error}</p></div>
            <div data-acorn-inline-alert-actions><Action onClick={refresh}>Try again</Action></div>
          </acorn-inline-alert>
        ) : data ? (
          <CandidateDetails data={data} productName={productName} actions={actions} onSelect={setSelected} />
        ) : list ? (
          <SnapshotList data={list} productName={productName} actions={actions} />
        ) : (
          <Loading label={`Loading ${exact ? "exact-candidate inventory" : "candidate imports"}…`} />
        )}
      </div>

      <DeclarationDrawer suite={selected} data={data} pr={pr} onClose={() => setSelected(null)} />
      <DiscoveryDialog open={page.discovery} onClose={() => setDiscovery(false)} onSaved={() => { setDiscovery(false); refresh(); }} />
      <HelpDialog open={page.help} onClose={() => setHelp(false)} />
    </div>
  );
}
