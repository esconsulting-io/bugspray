import { ruleSetNameSchema, type ProjectDesignRule, type ProjectDesignRuleList, type RuleRevision, type StoredDesignRule, type UiReviewProjectList } from "@shared/design-rule-sets";
import { parseRegionLine, regionLine } from "@shared/app-map";
import { designRuleSchema, type DesignRule } from "@shared/design-rules";
import { ArrowLeft, Clock3, History, Pencil, Plus, RotateCcw, X } from "lucide-react";
import { useEffect, useId, useState, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { ApiError, errorMessage } from "../api";
import { editedSearchParams } from "../findings-query";
import { formatDateTime } from "../format";
import {
  AcornButton,
  Callout,
  ErrorAlert,
  FilterSelect,
  FormCheckbox,
  FormSelect,
  FormText,
  ManagementTable,
  ModalForm,
  OverflowMenu,
  PageHeading,
  RowChevron,
  SavedSnapshot,
  SearchField,
  SelectControl,
  ShellHeader,
  Tag,
  formatRelativeTime,
  secondaryText,
  useFieldErrors,
  useLoad,
  useSubmission
} from "./shared";
import type { BadgeTone, FieldErrors } from "./shared";
import { BUILT_IN_SURFACES } from "@shared/ui-change-detection";
import { RecentTraces } from "./rule-trace-common";
import { FormSection, schemaErrors, uiReviewApi, type RevisionList } from "./ui-review-settings";

export type Kind = DesignRule["enforcement"];
type Priority = DesignRule["priority"];
type RuleKey = { ruleSet: string; ruleId: string };

export const kinds: Array<{ value: Kind; label: string }> = [
  { value: "lint", label: "Lint" },
  { value: "probe", label: "Probe" },
  { value: "judge", label: "Judge" },
  { value: "agent", label: "Agent check" }
];
const priorities: Priority[] = ["P0", "P1", "P2", "P3"];
/** The built-in surfaces get checkboxes; a project's change detection may name others, which render as their keys. */
const builtInSurfaces: readonly string[] = BUILT_IN_SURFACES;
const surfaceLabels: Record<(typeof BUILT_IN_SURFACES)[number], string> = { table: "Table", dialog: "Dialog", form: "Form", settings: "Settings page", collection: "Collection list", detail: "Detail page" };
export const priorityTones: Record<Priority, BadgeTone> = { P0: "danger", P1: "warning", P2: "neutral", P3: "neutral" };
const operationLabels: Record<RuleRevision["operation"], string> = { create: "Created", update: "Edited", delete: "Deleted", restore: "Restored", import: "Imported" };
/** What each kind means for whoever reads or writes a rule; the same lines explain the editor's Kind choice. */
export const kindDescriptions: Record<Kind, string> = {
  lint: "A linter checks it. The coding agent runs the linter locally; Bugspray only records which linter rule applies.",
  probe: "Bugspray measures it in the browser with a probe helper the coding agent runs.",
  judge: "Clef decides it from visible text and screenshots the coding agent captures.",
  agent: "The coding agent checks it by inspecting the screen and reports what it found."
};
export const kindLabel = (kind: Kind) => kinds.find((entry) => entry.value === kind)?.label ?? kind;
const settingsPath = "/next/settings?section=ui-review";
const FILTERS = ["kind", "priority", "component", "surface"] as const;
type FilterKey = (typeof FILTERS)[number];

function appliesToText(rule: DesignRule) {
  const scope = rule.appliesTo;
  if (!scope) return "Everywhere";
  const parts = [
    ...(scope.components ?? []),
    ...(scope.surfaces ?? []).map((surface) => `${surface} surface`),
    ...(scope.paths ?? []),
    ...(scope.css ? ["CSS changes"] : [])
  ];
  return parts.length ? parts.join(scope.match === "all" ? " and " : ", ") : "Everywhere";
}

/* ----------------------------------------------------------------------------------------------
 * Page
 * -------------------------------------------------------------------------------------------- */

export function DesignRulesPage({ canAuthor }: { canAuthor: boolean }) {
  const [params, setParams] = useSearchParams();
  const [reloads, setReloads] = useState(0);
  const reload = () => setReloads((n) => n + 1);
  const { data: projects, error: projectsError } = useLoad((signal) => uiReviewApi.projects(signal), [reloads]);
  const projectKey = params.get("project") ?? projects?.projects[0]?.key ?? null;
  const known = Boolean(projectKey && projects?.projects.some((project) => project.key === projectKey));
  const rules = useLoad((signal) => projectKey && known ? uiReviewApi.projectRules(projectKey, signal) : Promise.resolve(null), [projectKey, known, reloads]);
  const list = rules.data, listError = rules.error;

  const selected: RuleKey | null = params.get("set") && params.get("rule") ? { ruleSet: params.get("set")!, ruleId: params.get("rule")! } : null;
  const current = list && list.project.key === projectKey ? list : null;
  const canEdit = canAuthor && Boolean(current?.capabilities.canEdit);
  const edit = (update: (next: URLSearchParams) => void) => setParams((existing) => editedSearchParams(existing, update));
  const crumbs = [{ label: "Catalog" }, { label: "Design rules", to: projectKey ? `/next/rules?${new URLSearchParams({ project: projectKey })}` : "/next/rules" }, ...(selected ? [{ label: selected.ruleId }] : [])];

  let body: ReactNode;
  if (projectsError) {
    body = <Callout tone="critical" title="Projects could not be loaded." actions={<AcornButton onClick={reload}>Retry</AcornButton>}><p>{projectsError}</p></Callout>;
  } else if (!projects) {
    body = <LoadingRules label="Loading projects" />;
  } else if (!projects.projects.length) {
    body = (
      <acorn-empty-state variant="panel">
        <h2 slot="heading" className="text-sm font-medium">No UI review projects yet</h2>
        <p slot="description" className={`text-sm ${secondaryText}`}>
          {projects.source === "environment" ? "Reviews still use the BUGSPRAY_UI_REVIEW_PROJECTS fallback. Import it in Settings to edit rules here." : "Create a project in Settings and choose its rule sets to see its rules here."}
        </p>
        <acorn-button slot="actions" variant="secondary" size="sm"><Link to={settingsPath}>Open UI review settings</Link></acorn-button>
      </acorn-empty-state>
    );
  } else if (!known) {
    body = (
      <Callout tone="warning" title={`Project “${projectKey}” was not found.`} actions={<AcornButton onClick={() => edit((next) => { next.delete("project"); next.delete("set"); next.delete("rule"); next.delete("revision"); })}>Show {projects.projects[0].name}</AcornButton>}>
        <p>It may have been deleted or renamed in Settings.</p>
      </Callout>
    );
  } else if (listError) {
    body = <Callout tone="critical" title="Rules could not be loaded." actions={<AcornButton onClick={reload}>Retry</AcornButton>}><p>{listError}</p></Callout>;
  } else if (!current) {
    body = <LoadingRules label="Loading rules" />;
  } else if (selected) {
    body = <RuleView key={`${selected.ruleSet}:${selected.ruleId}:${reloads}`} list={current} selected={selected} canEdit={canEdit} onChanged={reload} />;
  } else {
    body = <RulesList list={current} projects={projects} canEdit={canEdit} onChanged={reload} />;
  }

  return (
    <div className="flex flex-col gap-6 px-8 pb-10 pt-8">
      <ShellHeader crumbs={crumbs} />
      {body}
    </div>
  );
}

export function LoadingRules({ label }: { label: string }) {
  return (
    <div role="status" aria-label={label} className="flex flex-col gap-3">
      <acorn-skeleton style={{ inlineSize: "35%", blockSize: "32px" }}></acorn-skeleton>
      <acorn-skeleton style={{ inlineSize: "100%", blockSize: "240px" }}></acorn-skeleton>
    </div>
  );
}

/* ----------------------------------------------------------------------------------------------
 * List
 * -------------------------------------------------------------------------------------------- */

function matchesFilters(item: ProjectDesignRule, filters: Record<FilterKey, string>) {
  const { rule } = item;
  return (!filters.kind || rule.enforcement === filters.kind)
    && (!filters.priority || rule.priority === filters.priority)
    && (!filters.component || Boolean(rule.appliesTo?.components?.includes(filters.component)))
    && (!filters.surface || Boolean(rule.appliesTo?.surfaces?.includes(filters.surface)));
}

/** The text a search looks through: what the rule asks and its plain-English explanation, how it is checked, and the components and surfaces it names. */
function searchableText(rule: DesignRule) {
  const checked = (() => {
    switch (rule.enforcement) {
      case "lint": return [rule.lint.tool, ...([] as string[]).concat(rule.lint.rule)];
      case "probe": return [rule.probe.steps];
      case "judge": return [rule.judge.criterion, rule.judge.appliesWhen ?? ""];
      case "agent": return [rule.agent.check];
    }
  })();
  return [rule.id, rule.summary, rule.explanation ?? "", ...checked, ...(rule.appliesTo?.components ?? []), ...(rule.appliesTo?.surfaces ?? [])].join("\n").toLowerCase();
}

/** A rule matches when any word of the query appears in its searchable text, ignoring case. */
function matchesSearch(item: ProjectDesignRule, query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const text = `${item.reference?.toLowerCase() ?? ""}\n${searchableText(item.rule)}`;
  return words.some((word) => text.includes(word));
}

const ruleColumns = [
  { label: "Rule" }, { label: "Priority", width: "84px" }, { label: "Kind", width: "104px" }, { label: "Applies to", width: "20%" },
  { label: "Source", width: "16%" }, { label: "Rule set", width: "150px" }, { label: "Open", width: "44px", hidden: true }
];

function RulesList({ list, projects, canEdit, onChanged }: { list: ProjectDesignRuleList; projects: UiReviewProjectList; canEdit: boolean; onChanged: () => void }) {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const filters = Object.fromEntries(FILTERS.map((key) => [key, params.get(key) ?? ""])) as Record<FilterKey, string>;
  const query = params.get("q") ?? "";
  const [searchDraft, setSearchDraft] = useState(query);
  const selectFiltered = FILTERS.some((key) => filters[key]);
  const filtered = selectFiltered || Boolean(query);
  const visible = list.items.filter((item) => matchesFilters(item, filters) && matchesSearch(item, query));
  const components = [...new Set(list.items.flatMap((item) => item.rule.appliesTo?.components ?? []))].sort();
  const otherSurfaces = [...new Set(list.items.flatMap((item) => item.rule.appliesTo?.surfaces ?? []))].filter((surface) => !builtInSurfaces.includes(surface)).sort();
  const surfaceOptions = [...builtInSurfaces, ...otherSurfaces];
  const hiddenCount = list.items.filter((item) => item.hiddenBy).length;
  const setFilter = (key: FilterKey, value: string) => setParams((current) => editedSearchParams(current, (next) => { if (value) next.set(key, value); else next.delete(key); }));
  const clearFilters = () => setParams((current) => editedSearchParams(current, (next) => FILTERS.forEach((key) => next.delete(key))));
  const clearSearch = () => { setSearchDraft(""); setParams((current) => editedSearchParams(current, (next) => next.delete("q"))); };
  // Keep the box in step with back/forward navigation, and debounce typing into the URL without a history entry per keystroke.
  useEffect(() => { setSearchDraft(query); }, [query]);
  useEffect(() => {
    if (searchDraft.trim() === query.trim()) return;
    const timer = window.setTimeout(() => setParams((current) => editedSearchParams(current, (next) => { if (searchDraft.trim()) next.set("q", searchDraft.trim()); else next.delete("q"); }), { replace: true }), 300);
    return () => window.clearTimeout(timer);
  }, [searchDraft, query, setParams]);
  const linkFor = (key: RuleKey) => `?${editedSearchParams(params, (next) => { next.set("project", list.project.key); next.set("set", key.ruleSet); next.set("rule", key.ruleId); next.delete("revision"); })}`;
  const ruleLink = (item: ProjectDesignRule) => linkFor({ ruleSet: item.ruleSet.id, ruleId: item.rule.id });
  const projectChoice = projects.projects.length > 1 && (
    <FilterSelect
      label="Project"
      value={list.project.key}
      options={projects.projects.map((project) => ({ value: project.key, label: project.name }))}
      onChange={(key) => setParams((current) => editedSearchParams(current, (next) => { next.set("project", key); FILTERS.forEach((filter) => next.delete(filter)); }))}
    />
  );
  const order = [...list.project.ruleSets].sort((a, b) => a.position - b.position).map((ruleSet) => ruleSet.name).join(" → ");

  return (
    <>
      <PageHeading
        title="Design rules"
        description={<>Every rule review_ui applies for <strong className="font-medium text-[#171717]">{list.project.name}</strong>. Rule sets in precedence order: {order}.</>}
        actions={<>{projectChoice}<acorn-button variant="secondary" size="sm"><Link to={`/next/rules/traces?${new URLSearchParams({ project: list.project.key })}`}><History aria-hidden="true" className="h-3.5 w-3.5" />Rule traces</Link></acorn-button>{canEdit && <AcornButton variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setCreating(true)}>New rule</AcornButton>}</>}
      />
      {!canEdit && <p className={`text-[13px] leading-[18px] ${secondaryText}`}>You can view these rules. Editing requires a role that can change the catalog.</p>}
      {hiddenCount > 0 && (
        <p className={`text-[13px] leading-[18px] ${secondaryText}`}>{hiddenCount} {hiddenCount === 1 ? "rule is" : "rules are"} hidden because a higher-precedence set defines the same rule ID.</p>
      )}

      <acorn-filter-bar style={{ gap: 8 }}>
        <SearchField
          className="w-[260px] shrink-0"
          name="q"
          aria-label="Search rules"
          placeholder="Search rules"
          maxLength={200}
          value={searchDraft}
          onChange={(event) => setSearchDraft(event.target.value)}
        />
        <FilterSelect label="Kind" value={filters.kind} options={[{ value: "", label: "All kinds" }, ...kinds]} onChange={(value) => setFilter("kind", value)} />
        <FilterSelect label="Priority" value={filters.priority} options={[{ value: "", label: "All priorities" }, ...priorities.map((value) => ({ value, label: value }))]} onChange={(value) => setFilter("priority", value)} />
        <FilterSelect label="Component" value={filters.component} options={[{ value: "", label: "All components" }, ...components.map((value) => ({ value, label: value }))]} onChange={(value) => setFilter("component", value)} />
        <FilterSelect label="Surface" value={filters.surface} options={[{ value: "", label: "All surfaces" }, ...surfaceOptions.map((value) => ({ value, label: value }))]} onChange={(value) => setFilter("surface", value)} />
        {selectFiltered && <AcornButton variant="ghost" onClick={clearFilters}>Clear filters</AcornButton>}
        <span slot="actions" className={`text-[13px] ${secondaryText}`} aria-live="polite">{filtered ? `${visible.length} of ${list.items.length} rules` : `${list.items.length} rules`}</span>
      </acorn-filter-bar>

      {!list.items.length ? (
        <acorn-empty-state variant="panel">
          <h2 slot="heading" className="text-sm font-medium">No rules in this project</h2>
          <p slot="description" className={`text-sm ${secondaryText}`}>Add a rule to one of the project’s sets, or import a rules.json in Settings.</p>
          {canEdit && <acorn-button slot="actions" variant="secondary" size="sm"><button type="button" onClick={() => setCreating(true)}><Plus aria-hidden="true" className="h-3.5 w-3.5" />New rule</button></acorn-button>}
        </acorn-empty-state>
      ) : !visible.length ? (
        <acorn-empty-state variant="panel" aria-label="No matching rules">
          <h2 slot="heading" className="text-sm font-medium">{query ? `No rules match “${query}”` : "No rules match these filters"}</h2>
          <p slot="description" className={`text-sm ${secondaryText}`}>
            {query
              ? `Search looks through rule IDs, summaries, how each rule is checked, and its components and surfaces${selectFiltered ? ", within the filters you chose" : ""}.`
              : "Filters check kind, priority, components and surfaces."}
          </p>
          {query && <acorn-button slot="actions" variant="secondary" size="sm"><button type="button" onClick={clearSearch}>Clear search</button></acorn-button>}
          {selectFiltered && <acorn-button slot="actions" variant={query ? "ghost" : "secondary"} size="sm"><button type="button" onClick={clearFilters}>Clear filters</button></acorn-button>}
        </acorn-empty-state>
      ) : (
        <ManagementTable caption={`Design rules for ${list.project.name}`} minWidth="1040px" columns={ruleColumns}>{visible.map((item) => (
            <tr key={`${item.ruleSet.id}:${item.rule.id}`} className="cursor-pointer" data-muted={item.hiddenBy ? "" : undefined} onClick={(event) => { if (!(event.target as HTMLElement).closest("a,button")) navigate(ruleLink(item)); }}>
              <th scope="row">
                <div className="flex min-w-0 flex-col gap-0.5 py-2">
                  {item.reference && <span className="bugspray-next-mono mr-2 text-xs font-medium">{item.reference}</span>}
                  <Link to={ruleLink(item)} className="bugspray-next-mono break-words text-[13px] font-medium leading-5 text-[#171717] hover:underline">{item.rule.id}</Link>
                  <span className={`line-clamp-2 text-xs font-normal leading-4 ${secondaryText}`} title={ruleExplanation(item.rule)}>{ruleExplanation(item.rule)}</span>
                </div>
              </th>
              <td><Tag tone={priorityTones[item.rule.priority]}>{item.rule.priority}</Tag></td>
              <td className="text-[13px]">{kindLabel(item.rule.enforcement)}</td>
              <td className="truncate text-[13px]" title={appliesToText(item.rule)}>{appliesToText(item.rule)}</td>
              <td className={`bugspray-next-mono truncate text-xs ${secondaryText}`} title={item.rule.source}>{item.rule.source}</td>
              <td>
                <div className="flex min-w-0 flex-col items-start gap-1 py-2">
                  <span className="truncate text-[13px]">{item.ruleSet.name}</span>
                  {item.hiddenBy && <Tag tone="warning">Hidden by {item.hiddenBy.name}</Tag>}
                </div>
              </td>
              <td data-end><RowChevron /></td>
            </tr>))}</ManagementTable>
      )}
      {creating && (
        <RuleEditor
          project={list}
          onClose={() => setCreating(false)}
          onSaved={(key) => { setCreating(false); onChanged(); navigate(linkFor(key)); }}
        />
      )}
    </>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Rule detail with revision history
 * -------------------------------------------------------------------------------------------- */

type Displayed = { state: "loading" } | { state: "missing"; message: string } | { state: "ready"; stored: StoredDesignRule };

function RuleView({ list, selected, canEdit, onChanged }: { list: ProjectDesignRuleList; selected: RuleKey; canEdit: boolean; onChanged: () => void }) {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const revisionId = params.get("revision");
  const item = list.items.find((candidate) => (candidate.ruleSet.id === selected.ruleSet || candidate.ruleSet.name === selected.ruleSet) && candidate.rule.id === selected.ruleId) ?? null;
  const history = useRuleHistory(selected);
  const exact = useLoad(async (signal): Promise<Displayed> => {
    if (!revisionId) return { state: "loading" };
    try {
      return { state: "ready", stored: await uiReviewApi.rule(selected.ruleSet, selected.ruleId, revisionId, signal) };
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 404) return { state: "missing", message: "This rule has no content at that revision; it was deleted or did not exist yet." };
      throw failure;
    }
  }, [selected.ruleSet, selected.ruleId, revisionId]);
  const historical: Displayed = exact.error ? { state: "missing", message: exact.error } : exact.data ?? { state: "loading" };
  const [task, setTask] = useState<"edit" | "delete" | "restore" | null>(null);
  const back = `?${editedSearchParams(params, (next) => { next.delete("set"); next.delete("rule"); next.delete("revision"); })}`;
  const choose = (id: string | null) => setParams((current) => editedSearchParams(current, (next) => { if (id) next.set("revision", id); else next.delete("revision"); }));

  const displayed: Displayed = revisionId ? historical : item ? { state: "ready", stored: item } : { state: "missing", message: "This rule is no longer part of the project. It may have been deleted or its set removed." };
  const revision = history.items.find((entry) => entry.id === (revisionId ?? item?.revisionId)) ?? null;
  const viewingOld = Boolean(revisionId && revisionId !== item?.revisionId);
  const ruleSetName = item?.ruleSet.name ?? list.project.ruleSets.find((ruleSet) => ruleSet.id === selected.ruleSet)?.name ?? selected.ruleSet;
  const stored = displayed.state === "ready" ? displayed.stored : null;

  const actions = (
    <>
      <acorn-button variant="ghost" size="sm"><Link to={back}><ArrowLeft aria-hidden="true" className="h-3.5 w-3.5" />All rules</Link></acorn-button>
      {viewingOld ? (
        <>
          <AcornButton onClick={() => choose(null)}>Back to current</AcornButton>
          {canEdit && stored && <AcornButton variant="primary" icon={<RotateCcw className="h-3.5 w-3.5" />} onClick={() => setTask("restore")}>Restore this version</AcornButton>}
        </>
      ) : canEdit && item && (
        <>
          <AcornButton variant="primary" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => setTask("edit")}>Edit rule</AcornButton>
          <OverflowMenu label="Rule actions" options={[{ value: "delete", label: "Delete rule", destructive: true }]} onChoose={() => setTask("delete")} />
        </>
      )}
    </>
  );
  const meta = (
    <span className="flex flex-wrap items-center gap-2">
      {stored?.reference && <Tag>{stored.reference}</Tag>}
      <Tag>{ruleSetName}</Tag>
      {item?.hiddenBy && <Tag tone="warning">Hidden by {item.hiddenBy.name}</Tag>}
      {stored && <span>Last changed {formatDateTime(stored.updatedAt)} by {stored.author}</span>}
    </span>
  );

  return (
    <>
      <PageHeading title={selected.ruleId} description={meta} actions={actions} />
      {viewingOld && (
        <Callout tone="neutral"><p className="flex items-center gap-2"><Clock3 aria-hidden="true" className="h-4 w-4" />This is the whole rule as it was {revision ? `on ${formatDateTime(revision.createdAt)}` : "in an earlier version"}. Restore it to make it the current version.</p></Callout>
      )}
      {item?.hiddenBy && !viewingOld && (
        <Callout tone="warning"><p>{item.hiddenBy.name} has a rule with the same ID and higher precedence, so reviews for {list.project.name} use that rule instead of this one.</p></Callout>
      )}
      <div className="flex flex-col items-start gap-8 lg:flex-row">
        <div className="flex min-w-0 flex-1 flex-col gap-6 self-stretch">
          {displayed.state === "loading" && <acorn-skeleton role="status" aria-label="Loading rule" style={{ inlineSize: "100%", blockSize: "240px" }}></acorn-skeleton>}
          {displayed.state === "missing" && <Callout tone="warning" title="Content unavailable."><p>{displayed.message}</p></Callout>}
          {stored && <RuleFacts rule={stored.rule} />}
          <RecentTraces ruleId={selected.ruleId} setKey={item?.ruleSet.id ?? selected.ruleSet} />
        </div>
        <aside aria-label="Revisions" className="flex w-full shrink-0 flex-col gap-2 lg:w-[300px]">
          <RevisionRail history={history} ruleId={selected.ruleId} current={item?.revisionId ?? null} chosen={revisionId ?? item?.revisionId ?? null} onChoose={(id) => choose(id === item?.revisionId ? null : id)} />
        </aside>
      </div>
      {task === "edit" && item && <RuleEditor project={list} existing={item} onClose={() => setTask(null)} onSaved={() => { setTask(null); onChanged(); }} />}
      {task === "delete" && item && <DeleteRuleDialog item={item} onClose={() => setTask(null)} onDeleted={() => { setTask(null); onChanged(); navigate(back); }} />}
      {task === "restore" && revisionId && stored && (
        <RestoreDialog selected={selected} revisionId={revisionId} onClose={() => setTask(null)} onRestored={() => { setTask(null); choose(null); onChanged(); }} />
      )}
    </>
  );
}

export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return <div className="flex flex-col gap-1"><dt className={`text-[13px] leading-4 ${secondaryText}`}>{label}</dt><dd className="whitespace-pre-wrap break-words text-sm leading-[21px] text-[#171717]">{children}</dd></div>;
}

export function FactSection({ title, description, children }: { title: string; description?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3 border-t border-[#e5e5e5] pt-5">
      <div className="flex flex-col gap-1">
        <h2 className="text-sm font-medium leading-5">{title}</h2>
        {description && <p className={`text-[13px] leading-[18px] ${secondaryText}`}>{description}</p>}
      </div>
      <dl className="grid gap-4 sm:grid-cols-2">{children}</dl>
    </section>
  );
}

const listText = (values: readonly string[] | undefined) => values?.length ? values.join(", ") : "None";

function KindFacts({ rule }: { rule: DesignRule }) {
  switch (rule.enforcement) {
    case "lint":
      return (
        <>
          <Fact label="Linter">{rule.lint.tool === "eslint" ? "ESLint" : "Stylelint"}</Fact>
          <Fact label="Linter rule"><code className="bugspray-next-mono text-[13px]">{Array.isArray(rule.lint.rule) ? rule.lint.rule.join(", ") : rule.lint.rule}</code></Fact>
          <Fact label="Introduced in">{rule.lint.introducedIn ? <code className="bugspray-next-mono text-[13px]">{rule.lint.introducedIn.package} {rule.lint.introducedIn.version}</code> : "Not recorded. Repositories with an older lint package pass the rule without checking it."}</Fact>
        </>
      );
    case "probe":
      return (
        <>
          <Fact label="Probe helper"><code className="bugspray-next-mono text-[13px]">{rule.probe.id}</code></Fact>
          <Fact label="Expected observations">
            {rule.probe.expect?.length
              ? <ul className="flex flex-col gap-0.5">{rule.probe.expect.map((entry, index) => <li key={index}><code className="bugspray-next-mono text-[13px]">{entry.observation}</code> is {entry.state}: {entry.before ? "yes" : "no"} before, {entry.after ? "yes" : "no"} after</li>)}</ul>
              : "The helper's defaults"}
          </Fact>
          <div className="sm:col-span-2"><Fact label="Steps">{rule.probe.steps}</Fact></div>
        </>
      );
    case "judge":
      return (
        <>
          <div className="sm:col-span-2"><Fact label="Criterion">{rule.judge.criterion}</Fact></div>
          <Fact label="Only when">{rule.judge.appliesWhen ?? "Always"}</Fact>
          <Fact label="Evidence to capture">{[...rule.judge.requiredText, ...(rule.judge.requiredStates ?? []).map((item) => `${item.id} (${item.state} state)`), ...(rule.judge.requiredImages ?? []).map((id) => `${id} (screenshot)`)].join(", ")}</Fact>
        </>
      );
    case "agent":
      return <div className="sm:col-span-2"><Fact label="What to check">{rule.agent.check}</Fact></div>;
  }
}

/** The rule's plain-English explanation for people, or its summary when it has none. */
export const ruleExplanation = (rule: Pick<DesignRule, "summary" | "explanation">) => rule.explanation ?? rule.summary;

/** The whole rule, read top to bottom: what it asks, how it is checked, where it applies, and where the prose lives. */
function RuleFacts({ rule }: { rule: DesignRule }) {
  const scope = rule.appliesTo, scoped = Boolean(scope?.components?.length || scope?.surfaces?.length || scope?.paths?.length || scope?.css);
  return (
    <div aria-label="Rule content" role="region" className="flex flex-col gap-5">
      <div className="flex flex-col gap-3">
        <p className="whitespace-pre-wrap break-words text-base leading-6">{ruleExplanation(rule)}</p>
        <div className="flex flex-wrap items-center gap-2"><Tag tone={priorityTones[rule.priority]}>{rule.priority}</Tag><Tag>{kindLabel(rule.enforcement)}</Tag></div>
      </div>
      <FactSection title="How it’s checked" description={kindDescriptions[rule.enforcement]}>
        {rule.explanation && <div className="sm:col-span-2"><Fact label="Summary for agents">{rule.summary}</Fact></div>}
        <KindFacts rule={rule} />
      </FactSection>
      {scoped ? (
        <FactSection title="Where it applies" description={scope?.match === "all" ? "Selected only when every kind listed here matches." : "Selected for a change that matches any of these."}>
          {scope?.components?.length ? <Fact label="Components">{listText(scope.components)}</Fact> : null}
          {scope?.surfaces?.length ? <Fact label="Surfaces">{listText(scope.surfaces)}</Fact> : null}
          {scope?.paths?.length ? <Fact label="Files"><span className="bugspray-next-mono text-[13px]">{scope.paths.join("\n")}</span></Fact> : null}
          {scope?.css ? <Fact label="Styles">Any stylesheet change</Fact> : null}
        </FactSection>
      ) : (
        <FactSection title="Where it applies" description="Every change. The rule has no conditions."><></></FactSection>
      )}
      <FactSection title="Source"><div className="sm:col-span-2"><Fact label="Design guidance"><code className="bugspray-next-mono break-all text-[13px]">{rule.source}</code></Fact></div></FactSection>
    </div>
  );
}

const fieldLabels: Record<string, string> = {
  summary: "summary", explanation: "explanation", priority: "priority", enforcement: "kind", source: "source",
  appliesTo: "where it applies", lint: "how it’s checked", probe: "how it’s checked", judge: "how it’s checked", agent: "how it’s checked", id: "ID"
};

/** One plain line per version: what kind of change, and which parts of the rule it touched. */
function versionTitle(revision: RuleRevision, ruleId: string) {
  const change = revision.changes.find((entry) => entry.ruleId === ruleId);
  if (revision.operation === "import") return "Imported from repository";
  if (revision.operation === "restore") return "Restored an earlier version";
  if (change?.before === null) return "Created";
  if (change?.after === null) return "Deleted";
  const parts = [...new Set((change?.diff ?? []).map((field) => fieldLabels[field.path.split(".")[0]] ?? field.path.split(".")[0]))];
  return parts.length ? `Edited ${parts.join(", ")}` : "Saved";
}

/** The rule's revisions, newest first; `more()` appends the next page. */
function useRuleHistory(selected: RuleKey) {
  const [pages, setPages] = useState<RevisionList[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const page = useLoad((signal) => uiReviewApi.revisions(selected.ruleSet, selected.ruleId, cursor, signal).then((loaded) => ({ cursor, loaded })), [selected.ruleSet, selected.ruleId, cursor]);
  useEffect(() => {
    if (page.data) setPages((existing) => page.data!.cursor ? [...existing, page.data!.loaded] : [page.data!.loaded]);
  }, [page.data]);
  const error = page.error;
  const last = pages.at(-1);
  return {
    items: pages.flatMap((page) => page.items),
    loaded: pages.length > 0,
    error,
    nextCursor: last?.nextCursor ?? null,
    more: () => last?.nextCursor && setCursor(last.nextCursor),
    retry: page.retry
  };
}

function RevisionRail({ history, ruleId, current, chosen, onChoose }: { history: ReturnType<typeof useRuleHistory>; ruleId: string; current: string | null; chosen: string | null; onChoose: (id: string) => void }) {
  return (
    <section aria-labelledby="rule-history-heading" className="flex flex-col gap-2">
      <h2 id="rule-history-heading" className="flex items-center gap-2 text-sm font-medium leading-5"><Clock3 aria-hidden="true" className="h-4 w-4" />History</h2>
      <p className={`text-[13px] leading-[18px] ${secondaryText}`}>Each save keeps the previous version. Open one to see the whole rule as it was, and restore it if you need to.</p>
      {!history.loaded && !history.error && <acorn-skeleton style={{ inlineSize: "100%", blockSize: "120px" }}></acorn-skeleton>}
      {history.error && <Callout tone="critical" actions={<AcornButton onClick={history.retry}>Retry history</AcornButton>}><p>{history.error}</p></Callout>}
      <acorn-list>
        <ul aria-label="Rule versions" className="flex flex-col gap-0.5">
          {history.items.map((revision) => {
            const isChosen = revision.id === chosen, isCurrent = revision.id === current;
            return (
              <li key={revision.id}>
                <button
                  type="button"
                  aria-current={isChosen ? "true" : undefined}
                  onClick={() => onChoose(revision.id)}
                  className={`flex w-full flex-col gap-0.5 rounded-md px-3 py-2 text-left transition-colors ${isChosen ? "bg-[var(--acorn-app-pressed-background,#ebebeb)]" : "hover:bg-[var(--acorn-app-subtle-background,#f5f5f5)]"}`}
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className={`text-sm leading-5 ${isChosen ? "font-medium" : ""}`}>{versionTitle(revision, ruleId)}</span>
                    {isCurrent && <Tag tone="success">Current</Tag>}
                  </span>
                  <span className={`text-xs leading-4 ${secondaryText}`}>{formatRelativeTime(revision.createdAt)} · {revision.author}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </acorn-list>
      {history.loaded && !history.items.length && <p className={`text-[13px] ${secondaryText}`}>No earlier versions.</p>}
      {history.nextCursor && <div><AcornButton variant="ghost" onClick={() => history.more()}>Older versions</AcornButton></div>}
    </section>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Editor
 * -------------------------------------------------------------------------------------------- */

type ExpectDraft = { observation: string; state: string; before: boolean; after: boolean };
type RuleDraft = {
  ruleSet: string; id: string; summary: string; explanation: string; priority: Priority; source: string; enforcement: Kind;
  // Checked built-in surfaces, other keys as typed, and the stored order (kept so an unrelated edit is not a scope change).
  components: string; surfaces: string[]; otherSurfaces: string; surfaceOrder: string[]; paths: string; css: boolean; matchAll: boolean;
  // App map region conditions, one per line: an optional kind, then key=value facts ("drawer saves=itself").
  regions: string;
  lintTool: "eslint" | "stylelint"; lintRule: string; lintPackage: string; lintVersion: string;
  probeId: string; probeSteps: string; probeExpect: ExpectDraft[];
  judgeCriterion: string; judgeRequiredText: string; judgeAppliesWhen: string; judgeRequiredImages: string;
  agentCheck: string;
  // Fields this form does not edit, kept as stored so saving here never drops them.
  feedback?: DesignRule["feedback"]; judgeRequiredStates?: Extract<DesignRule, { enforcement: "judge" }>["judge"]["requiredStates"];
};

const joined = (values: readonly string[] | undefined, separator = ", ") => (values ?? []).join(separator);
const items = (text: string) => text.split(/[,\n]/).map((value) => value.trim()).filter(Boolean);

/** Keeps every kind's fields in one draft, so switching kind and back does not lose input. */
function draftFrom(ruleSet: string, rule?: DesignRule): RuleDraft {
  return {
    ruleSet,
    id: rule?.id ?? "",
    summary: rule?.summary ?? "",
    explanation: rule?.explanation ?? "",
    priority: rule?.priority ?? "P2",
    source: rule?.source ?? "",
    enforcement: rule?.enforcement ?? "judge",
    components: joined(rule?.appliesTo?.components),
    surfaces: (rule?.appliesTo?.surfaces ?? []).filter((surface) => builtInSurfaces.includes(surface)),
    otherSurfaces: joined(rule?.appliesTo?.surfaces?.filter((surface) => !builtInSurfaces.includes(surface))),
    surfaceOrder: [...(rule?.appliesTo?.surfaces ?? [])],
    paths: joined(rule?.appliesTo?.paths, "\n"),
    css: Boolean(rule?.appliesTo?.css),
    matchAll: rule?.appliesTo?.match === "all",
    regions: (rule?.appliesTo?.regions ?? []).map(regionLine).join("\n"),
    lintTool: rule?.enforcement === "lint" ? rule.lint.tool : "eslint",
    lintRule: rule?.enforcement === "lint" ? ([] as string[]).concat(rule.lint.rule).join(", ") : "",
    lintPackage: rule?.enforcement === "lint" ? rule.lint.introducedIn?.package ?? "" : "",
    lintVersion: rule?.enforcement === "lint" ? rule.lint.introducedIn?.version ?? "" : "",
    probeId: rule?.enforcement === "probe" ? rule.probe.id : "",
    probeSteps: rule?.enforcement === "probe" ? rule.probe.steps : "",
    probeExpect: rule?.enforcement === "probe" ? (rule.probe.expect ?? []).map((entry) => ({ ...entry })) : [],
    judgeCriterion: rule?.enforcement === "judge" ? rule.judge.criterion : "",
    judgeRequiredText: rule?.enforcement === "judge" ? joined(rule.judge.requiredText) : "",
    judgeAppliesWhen: rule?.enforcement === "judge" ? rule.judge.appliesWhen ?? "" : "",
    judgeRequiredImages: rule?.enforcement === "judge" ? joined(rule.judge.requiredImages) : "",
    agentCheck: rule?.enforcement === "agent" ? rule.agent.check : "",
    ...(rule?.feedback ? { feedback: rule.feedback } : {}),
    ...(rule?.enforcement === "judge" && rule.judge.requiredStates ? { judgeRequiredStates: rule.judge.requiredStates } : {})
  };
}

/** The draft as a manifest rule (unvalidated): only the chosen kind's block, and appliesTo only when scoped. */
function ruleFrom(draft: RuleDraft): Record<string, unknown> {
  const components = items(draft.components), paths = draft.paths.split("\n").map((value) => value.trim()).filter(Boolean);
  const regions = draft.regions.split("\n").map((line) => line.trim()).filter(Boolean).map(parseRegionLine);
  const rank = (surface: string) => { const index = draft.surfaceOrder.indexOf(surface); return index < 0 ? Number.MAX_SAFE_INTEGER : index; };
  const surfaces = [...new Set([...draft.surfaces, ...items(draft.otherSurfaces)])].map((surface, index) => ({ surface, index }))
    .sort((a, b) => rank(a.surface) - rank(b.surface) || a.index - b.index).map(({ surface }) => surface);
  const appliesTo = {
    ...(components.length ? { components } : {}),
    ...(surfaces.length ? { surfaces } : {}),
    ...(paths.length ? { paths } : {}),
    ...(draft.css ? { css: true } : {}),
    ...(regions.length ? { regions } : {})
  };
  // Only meaningful with two or more kinds of condition; a lone kind matches the same either way.
  if (draft.matchAll && Object.keys(appliesTo).length) Object.assign(appliesTo, { match: "all" });
  const lintRules = items(draft.lintRule);
  const introducedIn = draft.lintPackage.trim() || draft.lintVersion.trim() ? { introducedIn: { package: draft.lintPackage.trim(), version: draft.lintVersion.trim() } } : {};
  const requiredImages = items(draft.judgeRequiredImages);
  const blocks: Record<Kind, Record<string, unknown>> = {
    lint: { lint: { tool: draft.lintTool, rule: lintRules.length === 1 ? lintRules[0] : lintRules, ...introducedIn } },
    probe: { probe: { id: draft.probeId.trim(), steps: draft.probeSteps, ...(draft.probeExpect.length ? { expect: draft.probeExpect } : {}) } },
    judge: { judge: { criterion: draft.judgeCriterion, requiredText: items(draft.judgeRequiredText), ...(draft.judgeAppliesWhen.trim() ? { appliesWhen: draft.judgeAppliesWhen } : {}), ...(requiredImages.length ? { requiredImages } : {}), ...(draft.judgeRequiredStates ? { requiredStates: draft.judgeRequiredStates } : {}) } },
    agent: { agent: { check: draft.agentCheck } }
  };
  return {
    id: draft.id.trim(),
    summary: draft.summary,
    ...(draft.explanation.trim() ? { explanation: draft.explanation } : {}),
    source: draft.source.trim(),
    priority: draft.priority,
    ...(draft.feedback ? { feedback: draft.feedback } : {}),
    ...(Object.keys(appliesTo).length ? { appliesTo } : {}),
    enforcement: draft.enforcement,
    ...blocks[draft.enforcement]
  };
}

/**
 * Field errors may be keyed `rule.judge.requiredText.0`; keep the first two segments after `rule`, or three for
 * `lint.introducedIn.package` and `.version`, which are separate fields.
 */
function normalizeFieldErrors(fields: FieldErrors): FieldErrors {
  const normalized: FieldErrors = {};
  for (const [key, messages] of Object.entries(fields)) {
    const path = key.replace(/\[(\d+)\]/g, ".$1").split(".").filter(Boolean);
    const trimmed = (path[0] === "rule" ? path.slice(1) : path).filter((segment) => !/^\d+$/.test(segment));
    const field = trimmed.slice(0, trimmed[0] === "lint" && trimmed[1] === "introducedIn" ? 3 : 2).join(".") || "form";
    (normalized[field] ??= []).push(...messages);
  }
  return normalized;
}

const NEW_SET = "__new__";

function RuleEditor({ project, existing, onClose, onSaved }: { project: ProjectDesignRuleList; existing?: ProjectDesignRule; onClose: () => void; onSaved: (key: RuleKey) => void }) {
  const uid = useId();
  const sets = [...project.project.ruleSets].sort((a, b) => a.position - b.position);
  const submission = useSubmission(existing ? "Could not save this rule." : "Could not create this rule.");
  const fieldId = (key: string) => `${uid}-${key.replace(/\./g, "-")}`;
  const check = useFieldErrors(fieldId, normalizeFieldErrors(submission.fieldErrors));
  const error = check.message;
  const defaultSet = sets.length === 2 && sets[0].name === "acorn-ui" ? sets[1] : sets[0];
  const [draft, setDraft] = useState(() => draftFrom(existing?.ruleSet.id ?? defaultSet?.id ?? "", existing?.rule));
  const [expectedRevisionId, setExpectedRevisionId] = useState(existing?.revisionId);
  const [latest, setLatest] = useState<StoredDesignRule | null>(null);
  const [newSetName, setNewSetName] = useState("");
  // A set created by an earlier attempt of this dialog is reused, so retrying never makes a second one.
  const [createdSet, setCreatedSet] = useState<{ name: string; id: string; linked: boolean } | null>(null);
  const admin = useLoad((signal) => existing ? Promise.resolve(false) : uiReviewApi.ruleSets(signal).then((list) => list.capabilities.canAdminister), [Boolean(existing)]);
  const canCreateSet = admin.data === true;
  const change = <K extends keyof RuleDraft>(key: K, value: RuleDraft[K]) => setDraft((current) => ({ ...current, [key]: value }));
  const creatingSet = !existing && draft.ruleSet === NEW_SET;
  const lastSet = sets.at(-1)?.name;

  async function save() {
    const rule = ruleFrom(draft);
    const errors = normalizeFieldErrors(schemaErrors(designRuleSchema, rule, 4));
    if (draft.enforcement === "lint" && Boolean(draft.lintPackage.trim()) !== Boolean(draft.lintVersion.trim())) {
      errors[draft.lintPackage.trim() ? "lint.introducedIn.version" : "lint.introducedIn.package"] = ["Enter both the package and the version, or leave both empty."];
    }
    if (!existing && !draft.ruleSet) errors.ruleSet = ["Choose the rule set that owns this rule."];
    if (creatingSet) {
      const name = ruleSetNameSchema.safeParse(newSetName.trim());
      if (!name.success) errors.newSet = [name.error.issues[0]?.message ?? "Enter a rule set name."];
    }
    if (!check.accept(errors)) return;
    const saved = existing
      ? await submission.submit({ rule, expectedRevisionId }, (requestId) => uiReviewApi.updateRule(existing.ruleSet.id, existing.rule.id, { requestId, expectedRevisionId, rule }))
      : await submission.submit({ ruleSet: draft.ruleSet, newSetName, rule }, async (requestId) => {
        let ruleSet = draft.ruleSet;
        if (creatingSet) {
          const name = newSetName.trim();
          let made = createdSet?.name === name ? createdSet : null;
          if (!made) {
            const result = await uiReviewApi.createRuleSet({ requestId: `${requestId}-set`, name });
            made = { name, id: String(result.result.ruleSetId), linked: false };
            setCreatedSet(made);
          }
          if (!made.linked) {
            await uiReviewApi.updateProject(project.project.key, { requestId: `${requestId}-project`, expectedVersion: project.project.version, ruleSets: [...sets.map((set) => set.id), made.id] });
            made = { ...made, linked: true };
            setCreatedSet(made);
          }
          ruleSet = made.id;
        }
        await uiReviewApi.createRule(ruleSet, { requestId: `${requestId}-rule`, rule });
        return { ruleSet };
      });
    if (saved) onSaved({ ruleSet: existing?.ruleSet.id ?? (saved as { ruleSet?: string }).ruleSet ?? draft.ruleSet, ruleId: String(rule.id) });
  }

  function reloadSaved() {
    void submission.reload(async () => {
      const saved = await uiReviewApi.rule(existing!.ruleSet.id, existing!.rule.id);
      setLatest(saved);
      setExpectedRevisionId(saved.revisionId);
    });
  }

  const setOptions = [...sets.map((ruleSet) => ({ value: ruleSet.id, label: ruleSet.name })), ...(canCreateSet ? [{ value: NEW_SET, label: "New rule set…" }] : [])];
  const setHelp = creatingSet ? undefined
    : canCreateSet ? "The group this rule belongs to. When two sets have a rule with the same ID, the set listed first wins."
    : <>The group this rule belongs to. An admin can add rule sets in <Link className="underline" to={settingsPath}>Settings</Link>.</>;

  return (
    <ModalForm
      size="wide"
      title={existing ? "Edit rule" : "New rule"}
      description={existing ? <>Editing <code className="bugspray-next-mono">{existing.rule.id}</code> in {existing.ruleSet.name}. Reviews use your changes from their next run.</> : `Reviews for ${project.project.name} use the rule from their next run.`}
      submission={submission}
      conflict={{ noun: "rule", message: "Someone saved it after you started editing. Your draft is kept; reload the saved rule to compare, then save again.", onReload: reloadSaved }}
      onClose={onClose}
      note={existing ? "The previous version stays in History." : undefined}
      onSubmit={() => void save()}
      submitLabel={existing ? "Save rule" : "Create rule"}
    >
      {latest && (
        <SavedSnapshot label="Current saved rule" heading={`Current saved rule · ${latest.author} · ${formatDateTime(latest.updatedAt)}`}>
          <p className="whitespace-pre-wrap break-words">{latest.rule.priority} · {kindLabel(latest.rule.enforcement)} · {latest.rule.summary}</p>
        </SavedSnapshot>
      )}
      {check.fields.form && <ErrorAlert message={check.fields.form.join(" ")} />}
      <div className="flex flex-col gap-5">
        {!existing && (
          <div className="grid grid-cols-2 gap-x-4 gap-y-5">
            <FormSelect id={fieldId("ruleSet")} label="Rule set" value={draft.ruleSet} options={setOptions} onChange={(value) => change("ruleSet", value)} error={error("ruleSet")} help={setHelp} />
            {creatingSet
              ? <FormText id={fieldId("newSet")} label="New rule set name" mono placeholder="checkout-flow" value={newSetName} onChange={setNewSetName} maxLength={64} required error={error("newSet")}
                  help={`Added to ${project.project.name} after ${lastSet ?? "its other sets"}, so its rules lose to existing ones with the same ID.`} />
              : <FormText id={fieldId("id")} label="Rule ID" mono placeholder="forms/visible-labels" value={draft.id} onChange={(value) => change("id", value)} maxLength={120} required error={error("id")} help="area/name in lowercase with hyphens. It can’t be changed later." />}
            {creatingSet && <div className="col-span-2 grid grid-cols-2 gap-x-4"><FormText id={fieldId("id")} label="Rule ID" mono placeholder="forms/visible-labels" value={draft.id} onChange={(value) => change("id", value)} maxLength={120} required error={error("id")} help="area/name in lowercase with hyphens. It can’t be changed later." /></div>}
          </div>
        )}
        <FormText id={fieldId("explanation")} label="Explanation (optional)" rows={3} value={draft.explanation} onChange={(value) => change("explanation", value)} maxLength={1000} error={error("explanation")} help="For people reading this page. Two to four short sentences in everyday words: what the rule asks for, why it matters to the user, and one “for example”. Without one, the page shows the summary." />
        <FormText id={fieldId("summary")} label="Summary" rows={2} value={draft.summary} onChange={(value) => change("summary", value)} maxLength={4000} required error={error("summary")} help="One or two sentences on what the rule asks for. Agents see this in review results." />
        <div className="grid grid-cols-2 gap-x-4 gap-y-5">
          <FormSelect id={fieldId("priority")} label="Priority" value={draft.priority} options={priorities.map((value) => ({ value, label: value }))} onChange={(value) => change("priority", value as Priority)} error={error("priority")} help="P0 is the most important, P3 the least." />
          <FormSelect id={fieldId("enforcement")} label="Kind" value={draft.enforcement} options={kinds} onChange={(value) => change("enforcement", value as Kind)} error={error("enforcement")} help={kindDescriptions[draft.enforcement]} />
        </div>
        <FormText id={fieldId("source")} label="Source" mono placeholder="design/forms.md#labels" value={draft.source} onChange={(value) => change("source", value)} maxLength={400} required error={error("source")} help="The design guidance this rule comes from: a .md file next to the rule set’s rules.json (with an optional #heading), or an https://github.com link." />
      </div>
      <KindFields uid={uid} draft={draft} change={change} error={error} fieldId={fieldId} />
      <FormSection title="Where it applies" description="The rule is picked for a change that matches any of these, or every kind of them with the last option. Leave them all empty to apply it to every change.">
        <FormText id={fieldId("appliesTo.components")} label="Components" mono placeholder="Dialog, FormField" value={draft.components} onChange={(value) => change("components", value)} error={error("appliesTo.components")} help="Design-system components the change uses. Separate names with commas." />
        <FormText id={fieldId("appliesTo.paths")} label="Files" mono placeholder="src/**/*.vue" value={draft.paths} onChange={(value) => change("paths", value)} error={error("appliesTo.paths")} help="Files the change touches. One path or glob per line." rows={2} />
        <div className="bugspray-next-field" role="group" aria-labelledby={`${uid}-surfaces`} aria-describedby={`${uid}-surfaces-help`}>
          <span id={`${uid}-surfaces`} className="text-sm font-medium leading-5">Surfaces</span>
          <div className="bugspray-next-choices">
            {BUILT_IN_SURFACES.map((surface) => (
              <FormCheckbox key={surface} label={surfaceLabels[surface]} checked={draft.surfaces.includes(surface)} onChange={(checked) => change("surfaces", checked ? [...draft.surfaces, surface] : draft.surfaces.filter((value) => value !== surface))} />
            ))}
          </div>
          <p id={`${uid}-surfaces-help`} className={`text-xs leading-4 ${secondaryText}`}>The kind of screen the change affects, whichever components build it.</p>
        </div>
        <FormText id={fieldId("appliesTo.surfaces")} label="Other surfaces (optional)" mono placeholder="wizard, checkout" value={draft.otherSurfaces} onChange={(value) => change("otherSurfaces", value)} error={error("appliesTo.surfaces")} help="Surface keys your project’s change detection defines beyond the built-in ones. Separate with commas; at most 6 surfaces in all." />
        <FormText id={fieldId("appliesTo.regions")} label="Regions (optional)" mono placeholder="drawer saves=itself" value={draft.regions} onChange={(value) => change("regions", value)} error={error("appliesTo.regions")} help="Areas of the screen from the repository’s app map, one per line: a kind, facts as name=value, or both. Repositories without an app map ignore these and pick the rule as if they were empty." rows={2} />
        <FormCheckbox label="Also pick it when a stylesheet changes" checked={draft.css} onChange={(checked) => change("css", checked)} />
        <FormCheckbox label="Pick it only when every kind above matches, such as a component and a surface" checked={draft.matchAll} onChange={(checked) => change("matchAll", checked)} />
      </FormSection>
    </ModalForm>
  );
}

type KindFieldProps = {
  uid: string;
  draft: RuleDraft;
  change: <K extends keyof RuleDraft>(key: K, value: RuleDraft[K]) => void;
  error: (key: string) => string | undefined;
  fieldId: (key: string) => string;
};

function KindFields({ uid, draft, change, error, fieldId }: KindFieldProps) {
  const text = (key: keyof RuleDraft, field: string, label: string, options: { rows?: number; mono?: boolean; help?: string; placeholder?: string; required?: boolean } = {}) => (
    <FormText id={fieldId(field)} label={label} value={String(draft[key])} onChange={(value) => change(key, value as never)} error={error(field)} {...options} />
  );
  return (
    <FormSection title="How it’s checked">
      {draft.enforcement === "lint" && (
        <div className="grid grid-cols-2 gap-x-4 gap-y-5">
          <FormSelect id={fieldId("lint.tool")} label="Linter" value={draft.lintTool} options={[{ value: "eslint", label: "ESLint" }, { value: "stylelint", label: "Stylelint" }]} onChange={(value) => change("lintTool", value as RuleDraft["lintTool"])} error={error("lint.tool")} help="The linter rule itself ships in a lint package." />
          {text("lintRule", "lint.rule", "Linter rule", { mono: true, placeholder: "acorn/no-raw-color", help: "The rule name in that package. Separate several with commas.", required: true })}
          {text("lintPackage", "lint.introducedIn.package", "Lint package (optional)", { mono: true, placeholder: "@esconsulting-io/acorn-ui-lint", help: "The package that ships the linter rule. With a version, reviews flag repositories whose installed package is older instead of passing the rule unchecked." })}
          {text("lintVersion", "lint.introducedIn.version", "Introduced in version (optional)", { mono: true, placeholder: "0.85.0", help: "The first release of that package with this rule. Fill in both or neither." })}
        </div>
      )}
      {draft.enforcement === "probe" && (
        <>
          <div className="grid grid-cols-2 gap-x-4 gap-y-5">
            {text("probeId", "probe.id", "Probe helper", { mono: true, placeholder: "dialog-escape", help: "The ID of a Bugspray probe helper.", required: true })}
          </div>
          {text("probeSteps", "probe.steps", "Steps", { rows: 3, help: "What the agent does in the browser before the helper measures.", required: true })}
          <ExpectationsEditor uid={uid} draft={draft} change={change} error={error("probe.expect")} />
        </>
      )}
      {draft.enforcement === "judge" && (
        <>
          {text("judgeCriterion", "judge.criterion", "Criterion", { rows: 3, help: "The yes-or-no standard Clef applies to the screen.", required: true })}
          <div className="grid grid-cols-2 gap-x-4 gap-y-5">
            {text("judgeRequiredText", "judge.requiredText", "Text to capture", { mono: true, placeholder: "dialog-title, primary-action", help: "IDs of the visible text the agent captures for Clef. Separate with commas.", required: true })}
            {text("judgeRequiredImages", "judge.requiredImages", "Screenshots to capture (optional)", { mono: true, placeholder: "dialog", help: "IDs of element screenshots, at most 4. Separate with commas." })}
          </div>
          {text("judgeAppliesWhen", "judge.appliesWhen", "Only when (optional)", { help: "A yes-or-no question. When the answer is no, the rule is skipped for that screen." })}
        </>
      )}
      {draft.enforcement === "agent" && text("agentCheck", "agent.check", "What to check", { rows: 4, required: true, help: "What the coding agent verifies itself before handing off." })}
    </FormSection>
  );
}

function ExpectationsEditor({ uid, draft, change, error }: { uid: string; draft: RuleDraft; change: KindFieldProps["change"]; error?: string }) {
  const rows = draft.probeExpect;
  const update = (index: number, patch: Partial<ExpectDraft>) => change("probeExpect", rows.map((row, i) => i === index ? { ...row, ...patch } : row));
  return (
    <div className="bugspray-next-field" role="group" aria-labelledby={`${uid}-expect`}>
      <span id={`${uid}-expect`} className="text-sm font-medium leading-5">Expected observations <span className={`font-normal ${secondaryText}`}>(optional, up to 6)</span></span>
      {rows.map((row, index) => (
        <div key={index} className="grid grid-cols-[minmax(0,1fr)_128px_auto_auto_32px] items-center gap-3">
          <acorn-input class="block" size="sm"><input id={index === 0 ? `${uid}-probe-expect` : undefined} type="text" className="bugspray-next-mono" aria-label={`Observation ${index + 1}`} placeholder="observation-id" value={row.observation} onChange={(event) => update(index, { observation: event.target.value })} /></acorn-input>
          <acorn-input class="block" size="sm"><input type="text" aria-label={`State ${index + 1}`} placeholder="visible" value={row.state} onChange={(event) => update(index, { state: event.target.value })} /></acorn-input>
          <FormCheckbox label="Before" checked={row.before} onChange={(before) => update(index, { before })} />
          <FormCheckbox label="After" checked={row.after} onChange={(after) => update(index, { after })} />
          <AcornButton variant="ghost" size="icon-sm" label={`Remove observation ${index + 1}`} icon={<X className="h-3.5 w-3.5" />} onClick={() => change("probeExpect", rows.filter((_, i) => i !== index))} />
        </div>
      ))}
      {error && <p role="alert" className="text-xs text-red-700">{error}</p>}
      <div><AcornButton variant="ghost" disabled={rows.length >= 6} icon={<Plus className="h-3.5 w-3.5" />} onClick={() => change("probeExpect", [...rows, { observation: "", state: "visible", before: false, after: true }])}>Add observation</AcornButton></div>
    </div>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Delete and restore
 * -------------------------------------------------------------------------------------------- */

function DeleteRuleDialog({ item, onClose, onDeleted }: { item: ProjectDesignRule; onClose: () => void; onDeleted: () => void }) {
  const submission = useSubmission("Could not delete this rule.");
  const [expectedRevisionId, setExpectedRevisionId] = useState(item.revisionId);
  async function remove() {
    if (await submission.submit({ expectedRevisionId }, (requestId) => uiReviewApi.deleteRule(item.ruleSet.id, item.rule.id, { requestId, expectedRevisionId }))) onDeleted();
  }
  const reloadSaved = () => void submission.reload(async () => setExpectedRevisionId((await uiReviewApi.rule(item.ruleSet.id, item.rule.id)).revisionId));
  return (
    <ModalForm
      title="Delete rule?"
      submission={submission}
      conflict={{ noun: "rule", message: "It changed after you opened it. Reload it before deleting.", onReload: reloadSaved }}
      onClose={onClose}
      submitVariant="destructive"
      submitLabel="Delete rule"
      onSubmit={() => void remove()}
    >
      <p className="text-sm leading-5">Delete <code className="bugspray-next-mono">{item.rule.id}</code> from {item.ruleSet.name}? Reviews stop applying it immediately. The deletion is a revision, so the rule’s history stays available.</p>
    </ModalForm>
  );
}

function RestoreDialog({ selected, revisionId, onClose, onRestored }: { selected: RuleKey; revisionId: string; onClose: () => void; onRestored: () => void }) {
  const submission = useSubmission("Could not restore this revision.");
  const body = { ruleId: selected.ruleId };
  async function restore() {
    if (await submission.submit({ revisionId, ...body }, (requestId) => uiReviewApi.restore(selected.ruleSet, revisionId, { ...body, requestId }))) onRestored();
  }
  return (
    <ModalForm title="Restore this version?" submission={submission} onClose={onClose} submitLabel="Restore version" onSubmit={() => void restore()}>
      <p className="text-sm leading-5"><code className="bugspray-next-mono">{selected.ruleId}</code> goes back to exactly this content, and reviews use it from their next run. The version you replace stays in History.</p>
    </ModalForm>
  );
}
