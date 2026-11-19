import type { UiRuleTraceList } from "@shared/ui-rule-traces";
import { ChevronRight } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { editedSearchParams } from "../findings-query";
import { LoadingRules } from "./design-rules";
import { TraceTime, screenName, traceApi, traceDetailPath } from "./rule-trace-common";
import { AcornButton, Callout, FilterSelect, ManagementTable, PageHeading, Pager, SearchField, ShellHeader, secondaryText, useLoad, type Crumb } from "./shared";

const TRACES_PATH = "/next/rules/traces";
const PAGE_SIZE = 25;
const FILTERS = ["screen", "project", "rule", "ruleSet"] as const;
type FilterKey = (typeof FILTERS)[number];

const tracesCrumbs = (extra: Crumb[] = []): Crumb[] => [{ label: "Catalog" }, { label: "Design rules", to: "/next/rules" }, { label: "Rule traces", to: TRACES_PATH }, ...extra];

/* ----------------------------------------------------------------------------------------------
 * List
 * -------------------------------------------------------------------------------------------- */

const traceColumns = [
  { label: "Screen" }, { label: "Project", width: "130px" }, { label: "Recorded", width: "120px" },
  { label: "Changed files", width: "26%" }, { label: "Rules", width: "210px" }, { label: "Open", width: "44px", hidden: true }
];

function RuleFilterField({ value, onApply }: { value: string; onApply: (value: string) => void }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const apply = () => { if (draft.trim() !== value) onApply(draft.trim()); };
  return (
    <form role="search" aria-label="Filter by rule" onSubmit={(event) => { event.preventDefault(); apply(); }}>
      <SearchField className="w-[220px] max-w-full" name="rule" aria-label="Rule ID" placeholder="Rule ID, e.g. forms/labels" value={draft} onChange={(event) => setDraft(event.target.value)} onBlur={apply} />
    </form>
  );
}

function RuleCounts({ counts }: { counts: UiRuleTraceList["items"][number]["counts"] }) {
  return (
    <span className="flex flex-col text-[13px] leading-[18px]">
      <span><strong className="font-medium">{counts.recommended}</strong> recommended of {counts.considered}</span>
      <span className={counts.failed ? "font-medium text-red-700" : secondaryText}>{counts.failed} failed</span>
    </span>
  );
}

export function RuleTracesPage() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const filters = Object.fromEntries(FILTERS.map((key) => [key, params.get(key) ?? ""])) as Record<FilterKey, string>;
  const cursor = params.get("cursor") ?? "";
  const list = useLoad((signal) => traceApi.list({ ...filters, cursor, limit: PAGE_SIZE }, signal), [...FILTERS.map((key) => filters[key]), cursor]);
  const filtered = FILTERS.some((key) => filters[key]);
  // A filter change starts again from the first page.
  const setFilter = (key: FilterKey, value: string) => setParams((current) => editedSearchParams(current, (next) => {
    if (value) next.set(key, value); else next.delete(key);
    if (key === "rule") next.delete("ruleSet");
    next.delete("cursor");
  }));
  const clearFilters = () => setParams((current) => editedSearchParams(current, (next) => { FILTERS.forEach((key) => next.delete(key)); next.delete("cursor"); }));
  const page = (next: string | null) => setParams((current) => editedSearchParams(current, (edited) => { if (next) edited.set("cursor", next); else edited.delete("cursor"); }));
  const data = list.data;
  const facet = (values: string[] | undefined, chosen: string) => [...new Set([...(chosen ? [chosen] : []), ...(values ?? [])])].map((value) => ({ value, label: value }));

  let body: ReactNode;
  if (list.error) {
    body = <Callout tone="critical" title="Rule traces could not be loaded." actions={<AcornButton onClick={list.retry}>Retry</AcornButton>}><p>{list.error}</p></Callout>;
  } else if (!data) {
    body = <LoadingRules label="Loading rule traces" />;
  } else if (!data.items.length) {
    body = filtered || cursor ? (
      <acorn-empty-state variant="panel">
        <h2 slot="heading" className="text-sm font-medium">No traces match these filters</h2>
        <p slot="description" className={`text-sm ${secondaryText}`}>Filters check the screen, the project and whether a trace considered the rule.</p>
        <acorn-button slot="actions" variant="secondary" size="sm"><button type="button" onClick={clearFilters}>Clear filters</button></acorn-button>
      </acorn-empty-state>
    ) : (
      <acorn-empty-state variant="panel">
        <h2 slot="heading" className="text-sm font-medium">No rule traces yet</h2>
        <p slot="description" className={`text-sm ${secondaryText}`}>A trace is recorded each time a coding agent asks select_ui_rules which design rules apply to a screen, and review_ui adds its verdicts.</p>
      </acorn-empty-state>
    );
  } else {
    body = (
      <>
        <ManagementTable caption="Rule traces, newest first, labelled by screen" minWidth="920px" columns={traceColumns}>{data.items.map((trace) => {
          const to = traceDetailPath(trace.id);
          return (
            <tr key={trace.id} className="cursor-pointer" onClick={(event) => { if (!(event.target as HTMLElement).closest("a,button")) navigate(to); }}>
              <th scope="row">
                <div className="flex min-w-0 flex-col gap-0.5 py-2">
                  <Link to={to} className="truncate text-sm font-medium leading-5 text-[#171717] hover:underline">{screenName(trace.screen)}</Link>
                  <span className={`bugspray-next-mono truncate text-xs font-normal leading-4 ${secondaryText}`} title={trace.screen?.file}>{trace.screen?.file ?? "No main file recorded"}</span>
                </div>
              </th>
              <td className="truncate text-[13px]" title={trace.project}>{trace.project}</td>
              <td className="text-[13px]"><TraceTime at={trace.createdAt} /></td>
              <td>
                <div className="flex min-w-0 flex-col py-2 text-[13px] leading-[18px]">
                  <span>{trace.changedFiles.length} {trace.changedFiles.length === 1 ? "file" : "files"}</span>
                  <span className={`bugspray-next-mono truncate text-xs ${secondaryText}`} title={trace.changedFiles.join("\n")}>{trace.changedFiles.slice(0, 3).join(", ")}{trace.changedFiles.length > 3 ? ` +${trace.changedFiles.length - 3}` : ""}</span>
                </div>
              </td>
              <td><RuleCounts counts={trace.counts} /></td>
              <td data-end><ChevronRight aria-hidden="true" className="ml-auto h-4 w-4 text-[#6b6b6b]" /></td>
            </tr>
          );
        })}</ManagementTable>
        <Pager label="Trace pagination" summary={`${data.items.length} ${data.items.length === 1 ? "trace" : "traces"} on this page`} first={cursor ? () => page(null) : undefined} next={data.nextCursor ? () => page(data.nextCursor) : undefined} />
      </>
    );
  }

  return (
    <div className="relative flex flex-col gap-6 px-8 pb-10 pt-8">
      <ShellHeader crumbs={tracesCrumbs().slice(0, 3)} />
      <PageHeading
        title="Rule traces"
        description="Why select_ui_rules recommended or skipped each design rule for a screen, and what review_ui did with it afterwards."
      />
      <acorn-filter-bar style={{ gap: 8 }}>
        <FilterSelect label="Screen" value={filters.screen} options={[{ value: "", label: "All screens" }, ...facet(data?.facets.screens, filters.screen)]} onChange={(value) => setFilter("screen", value)} />
        <FilterSelect label="Project" value={filters.project} options={[{ value: "", label: "All projects" }, ...facet(data?.facets.projects, filters.project)]} onChange={(value) => setFilter("project", value)} />
        <RuleFilterField value={filters.rule} onApply={(value) => setFilter("rule", value)} />
        {filtered && <AcornButton variant="ghost" onClick={clearFilters}>Clear filters</AcornButton>}
        <span slot="actions" className={`text-[13px] ${secondaryText}`} aria-live="polite">
          {filters.rule ? <>Traces that considered <code className="bugspray-next-mono">{filters.rule}</code>{filters.ruleSet ? ` from ${filters.ruleSet}` : ""}</> : "Newest first"}
        </span>
      </acorn-filter-bar>
      <div className="flex flex-col gap-4">{body}</div>
    </div>
  );
}

export { RuleTracePage } from "./rule-trace-detail";
