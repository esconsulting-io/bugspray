import { ruleRevisionPath, traceSetKey, type ConditionCheck, type TraceRule, type TraceRuleRef, type UiRuleTrace, type UiRuleTraceEvent, type UiRuleTraceList } from "@shared/ui-rule-traces";
import { ChevronDown, ChevronRight, HelpCircle } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ApiError } from "../api";
import { editedSearchParams } from "../findings-query";
import { formatDateTime } from "../format";
import { Fact, FactSection, LoadingRules, kindDescriptions, kindLabel, kinds, priorityTones } from "./design-rules";
import { OutcomeTag, TraceTime, VerdictBadge, isSkipped, outcomeLabels, screenName, traceApi, traceDetailPath } from "./rule-trace-common";
import { AcornButton, Callout, FilterSelect, ManagementTable, PageHeading, Pager, SearchField, ShellHeader, StatusBadge, Tag, secondaryText, useLoad, type Crumb } from "./shared";

const TRACES_PATH = "/next/rules/traces";
const PAGE_SIZE = 25;
const FILTERS = ["screen", "project", "rule", "ruleSet"] as const;
type FilterKey = (typeof FILTERS)[number];

const tracesCrumbs = (extra: Crumb[] = []): Crumb[] => [{ label: "Catalog" }, { label: "Design rules", to: "/next/rules" }, { label: "Rule traces", to: TRACES_PATH }, ...extra];
const setName = (rule: Pick<TraceRuleRef, "ruleSet" | "source">) => rule.ruleSet?.name ?? rule.source;
const fileLine = (location: { file?: string; line?: number }) => location.file ? `${location.file}${location.line ? `:${location.line}` : ""}` : "";
const listOrNone = (values: readonly string[] | undefined) => values?.length ? values.join(", ") : "None";

/** A rule ID linking to the exact revision a trace used, or plain text when the rule came from a manifest without a rule set. */
function RuleLink({ project, rule, revisionId = rule.revisionId }: { project: string; rule: TraceRuleRef; revisionId?: string | null }) {
  const path = ruleRevisionPath(project, { ...rule, revisionId });
  const className = "bugspray-next-mono break-all text-[13px] font-medium leading-5";
  if (!path) return <span className={className} title={`From ${rule.source}; it has no rule set to open.`}>{rule.ruleId}</span>;
  return <Link to={path} className={`${className} text-[#171717] underline-offset-2 hover:underline`} title={revisionId ? `Open revision ${revisionId} on the Rules page` : "Open on the Rules page"}>{rule.ruleId}</Link>;
}

/** A revision ID linking to that exact revision of the rule. */
function RevisionLink({ project, rule, revisionId }: { project: string; rule: TraceRuleRef; revisionId: string }) {
  const path = ruleRevisionPath(project, { ...rule, revisionId });
  const text = <code className="bugspray-next-mono">{revisionId}</code>;
  return path ? <Link to={path} className="underline underline-offset-2">{text}</Link> : text;
}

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

/* ----------------------------------------------------------------------------------------------
 * Detail
 * -------------------------------------------------------------------------------------------- */

export function RuleTracePage() {
  const { traceId = "" } = useParams();
  return <TraceDetail key={traceId} traceId={traceId} />;
}

/** Reads one resource, answering null for a 404 so callers can tell a missing record from a failed read. */
async function orMissing<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (failure) {
    if (failure instanceof ApiError && failure.status === 404) return null;
    throw failure;
  }
}

function TraceDetail({ traceId }: { traceId: string }) {
  const trace = useLoad((signal) => orMissing(traceApi.trace(traceId, signal)), [traceId]);
  const data = trace.data ?? undefined;
  let body: ReactNode;
  if (trace.data === null) {
    body = <Callout tone="warning" title="This trace was not found." actions={<acorn-button variant="secondary" size="sm"><Link to={TRACES_PATH}>All rule traces</Link></acorn-button>}><p>It may have expired or the link is wrong.</p></Callout>;
  } else if (trace.error) {
    body = <Callout tone="critical" title="This trace could not be loaded." actions={<AcornButton onClick={trace.retry}>Retry</AcornButton>}><p>{trace.error}</p></Callout>;
  } else if (!data) {
    body = <LoadingRules label="Loading trace" />;
  } else {
    body = <TraceBody trace={data} />;
  }
  return (
    <div className="relative flex flex-col gap-6 px-8 pb-10 pt-8">
      <ShellHeader crumbs={tracesCrumbs([{ label: data ? screenName(data.screen) : "Trace" }])} />
      {body}
    </div>
  );
}

/** The screen as the page title, with its main file, project, time and rule counts below. */
function TraceHeading({ trace }: { trace: UiRuleTrace }) {
  const { considered, recommended, failed } = trace.counts;
  return (
    <PageHeading
      title={screenName(trace.screen)}
      description={
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {trace.screen?.file && <code className="bugspray-next-mono break-all text-[13px]">{trace.screen.file}</code>}
          <span>{trace.project}</span>
          <span aria-hidden="true">·</span>
          <TraceTime at={trace.createdAt} />
          <span aria-hidden="true">·</span>
          <span>{considered} considered, {recommended} recommended, {failed} failed</span>
        </span>
      }
    />
  );
}

function TraceBody({ trace }: { trace: UiRuleTrace }) {
  const [params, setParams] = useSearchParams();
  const why = params.get("why") ?? "";
  const chooseWhy = (key: string) => setParams((current) => editedSearchParams(current, (next) => { if (key) next.set("why", key); else next.delete("why"); }));
  const recommended = trace.rules.filter((rule) => !isSkipped(rule.explanation.outcome));
  const skipped = trace.rules.filter((rule) => isSkipped(rule.explanation.outcome));
  // Read top-down: the change, the rules it picked with their timelines, the skipped rules, then any explanation.
  return (
    <>
      <TraceHeading trace={trace} />
      <ChangeFacts trace={trace} />
      <RecommendedRules trace={trace} rules={recommended} onExplain={chooseWhy} />
      <SkippedRules trace={trace} rules={skipped} onExplain={chooseWhy} />
      <WhyPanel trace={trace} why={why} onChoose={chooseWhy} />
    </>
  );
}

/** (a) The screen and the change select_ui_rules was asked about. */
function ChangeFacts({ trace }: { trace: UiRuleTrace }) {
  const { change } = trace;
  return (
    <FactSection title="Screen and change" description={`Recorded ${formatDateTime(trace.createdAt)} from ${trace.origin === "review" ? "review_ui" : "select_ui_rules"}.`}>
      <Fact label="Screen">{screenName(trace.screen)}{trace.screen?.file ? <> · <code className="bugspray-next-mono break-all text-[13px]">{trace.screen.file}</code></> : null}</Fact>
      <Fact label="Project">{trace.project}</Fact>
      <div className="sm:col-span-2">
        <Fact label={`Changed files (${change.changedFiles.length})`}>
          {change.changedFiles.length ? <ul className="bugspray-next-mono flex flex-col text-[13px]">{change.changedFiles.map((file) => <li key={file} className="break-all">{file}</li>)}</ul> : "None"}
        </Fact>
      </div>
      <Fact label="Components">{listOrNone(change.components)}</Fact>
      <Fact label="Surfaces">{listOrNone(change.surfaces)}</Fact>
      <Fact label="Style change">{change.styleChanged ? "Yes, a stylesheet changed" : "No"}</Fact>
      <div className="sm:col-span-2">
        <Fact label="Detections">
          {change.detections?.length ? (
            <ul aria-label="Detections" className="flex flex-col gap-0.5 text-[13px]">
              {change.detections.map((detection, index) => (
                <li key={index} className="break-words">
                  {detection.kind} <strong className="font-medium">{detection.name}</strong>{detection.via ? ` via ${detection.via}` : ""} · <code className="bugspray-next-mono break-all">{fileLine(detection)}</code> · <code className="bugspray-next-mono break-all">{detection.match}</code>
                </li>
              ))}
            </ul>
          ) : "None recorded"}
        </Fact>
      </div>
    </FactSection>
  );
}

/** The matched conditions' evidence, e.g. "component Button, KnowledgeBaseList.vue:42, <AcornButton>". */
function InlineWhy({ rule }: { rule: TraceRule }) {
  const { explanation } = rule;
  const evidence = explanation.conditions.filter((condition) => condition.matched).flatMap((condition) => condition.evidence);
  let content: ReactNode;
  if (explanation.outcome === "explicit") content = "Requested by ID in review_ui, so its conditions were not checked.";
  else if (!explanation.conditions.length || explanation.conditions.every((condition) => condition.kind === "global")) content = "It has no conditions, so it applies to every change.";
  else if (evidence.length) content = <ul aria-label={`Why ${rule.ruleId} was recommended`} className="flex flex-col gap-0.5">{evidence.map((entry, index) => <li key={index} className="bugspray-next-mono break-all text-[13px]">{entry.text}</li>)}</ul>;
  else content = explanation.summary;
  return <div className="flex flex-col gap-0.5 text-[13px] leading-[18px]"><span className={secondaryText}>Why</span>{content}</div>;
}

/** (b) Recommended and requested rules, grouped by how each is checked. */
function RecommendedRules({ trace, rules, onExplain }: { trace: UiRuleTrace; rules: TraceRule[]; onExplain: (key: string) => void }) {
  const groups = kinds.map((kind) => ({ ...kind, rules: rules.filter((rule) => rule.enforcement === kind.value) })).filter((group) => group.rules.length);
  // Lint rules are one step the agent runs once, so they do not count as rules to review.
  const lint = rules.filter((rule) => rule.enforcement === "lint").length;
  return (
    <section aria-labelledby="recommended-heading" className="flex flex-col gap-4 border-t border-[#e5e5e5] pt-5">
      <div className="flex flex-col gap-1">
        <h2 id="recommended-heading" className="text-sm font-medium leading-5">
          Recommended rules ({rules.length - lint}){lint ? <span className={`font-normal ${secondaryText}`}> · plus a lint step covering {lint} rule{lint === 1 ? "" : "s"}</span> : null}
        </h2>
        <p className={`text-[13px] leading-[18px] ${secondaryText}`}>Each rule shows why it was picked, its latest verdict and what happened to it, oldest first.</p>
      </div>
      {!rules.length && <p className={`text-[13px] ${secondaryText}`}>No rule matched this change.</p>}
      {groups.map((group) => (
        <section key={group.value} aria-label={`${group.label} rules`} className="flex flex-col gap-2">
          <div className="flex flex-col gap-0.5">
            <h3 className="text-[13px] font-medium leading-5">{group.label} <span className={`font-normal ${secondaryText}`}>({group.rules.length})</span></h3>
            <p className={`text-xs leading-4 ${secondaryText}`}>{kindDescriptions[group.value]}</p>
          </div>
          {group.value === "lint"
            ? <LintStep trace={trace} rules={group.rules} onExplain={onExplain} />
            : <ul className="flex flex-col gap-2">{group.rules.map((rule) => <RuleCard key={rule.key} trace={trace} rule={rule} onExplain={onExplain} />)}</ul>}
        </section>
      ))}
    </section>
  );
}

type LintInstructions = { tool?: string; rule?: string | string[]; files?: string[]; command?: string | null };
const lintInstructions = (rule: TraceRule) =>
  (rule.timeline.find((event) => event.kind === "recommended") as Extract<UiRuleTraceEvent, { kind: "recommended" }> | undefined)?.instructions as LintInstructions | undefined;

/** One command per linter over every file its rules cover, as the agent runs them. */
function lintCommands(rules: TraceRule[]) {
  const files = new Map<string, Set<string>>();
  // Instructions without tool and files (older traces) keep their own command.
  const verbatim = new Set<string>();
  for (const rule of rules) {
    const instructions = lintInstructions(rule);
    if (!instructions?.command) continue;
    if (!instructions.tool || !instructions.files) { verbatim.add(instructions.command); continue; }
    const set = files.get(instructions.tool) ?? new Set<string>();
    instructions.files.forEach((file) => set.add(file));
    files.set(instructions.tool, set);
  }
  const quote = (value: string) => /^[A-Za-z0-9_./@+-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
  const merged = [...files].sort(([a], [b]) => a.localeCompare(b)).map(([tool, set]) => `pnpm exec ${tool} ${[...set].sort().map(quote).join(" ")}`);
  return [...new Set([...merged, ...verbatim])];
}

/** The lint tier as the one step the agent runs: the commands once, then each covered rule as a row that opens. */
function LintStep({ trace, rules, onExplain }: { trace: UiRuleTrace; rules: TraceRule[]; onExplain: (key: string) => void }) {
  const commands = lintCommands(rules);
  const tally = (["fail", "pass", "unverified", "not_applicable"] as const)
    .map((verdict) => [verdict, rules.filter((rule) => rule.verdict === verdict).length] as const).filter(([, count]) => count);
  const ungraded = rules.filter((rule) => !rule.verdict).length;
  const labels = { fail: "failed", pass: "passed", unverified: "unverified", not_applicable: "not applicable" } as const;
  return (
    <div aria-label="Lint step" role="group" className="flex flex-col gap-3 rounded-lg border border-[#e5e5e5] p-3 text-[13px] leading-[18px]">
      {commands.length ? (
        <div className="flex flex-col gap-0.5">
          <span className={secondaryText}>Run once</span>
          <ul aria-label="Lint commands" className="flex flex-col gap-0.5">{commands.map((command) => <li key={command} className="bugspray-next-mono break-all">{command}</li>)}</ul>
        </div>
      ) : <p className={secondaryText}>No changed file is linted, so there is nothing to run.</p>}
      <p>{[...tally.map(([verdict, count]) => `${count} ${labels[verdict]}`), ...(ungraded ? [`${ungraded} not graded`] : [])].join(" · ")}</p>
      <ul aria-label="Rules in the lint step" className="flex flex-col divide-y divide-[#e5e5e5] border-t border-[#e5e5e5]">
        {rules.map((rule) => <LintRuleRow key={rule.key} trace={trace} rule={rule} onExplain={onExplain} />)}
      </ul>
    </div>
  );
}

function LintRuleRow({ trace, rule, onExplain }: { trace: UiRuleTrace; rule: TraceRule; onExplain: (key: string) => void }) {
  const linter = [lintInstructions(rule)?.rule ?? []].flat().join(", ");
  return (
    <li className="py-2">
      <details>
        <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-2">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2"><RuleLink project={trace.project} rule={rule} />{linter && <code className={`bugspray-next-mono break-all ${secondaryText}`}>{linter}</code>}</span>
          <span className="flex items-center gap-2"><Tag tone={priorityTones[rule.priority]}>{rule.priority}</Tag><VerdictBadge verdict={rule.verdict} /></span>
        </summary>
        <div className="mt-2 flex flex-col gap-3">
          <p className="break-words">{rule.summary}</p>
          <InlineWhy rule={rule} />
          <p className={`break-all text-xs leading-4 ${secondaryText}`}>{setName(rule)}{rule.revisionId ? <> · revision <code className="bugspray-next-mono">{rule.revisionId}</code></> : null}</p>
          <RuleTimeline trace={trace} rule={rule} />
          <div><AcornButton variant="ghost" icon={<HelpCircle className="h-3.5 w-3.5" />} label={`Explain ${rule.ruleId}`} onClick={() => onExplain(rule.key)}>Explain</AcornButton></div>
        </div>
      </details>
    </li>
  );
}

function RuleCard({ trace, rule, onExplain }: { trace: UiRuleTrace; rule: TraceRule; onExplain: (key: string) => void }) {
  const headingId = useId();
  return (
    <li>
      <article aria-labelledby={headingId} className="flex flex-col gap-3 rounded-lg border border-[#e5e5e5] p-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 flex-col gap-0.5">
            <h4 id={headingId}><RuleLink project={trace.project} rule={rule} /></h4>
            <p className="break-words text-[13px] leading-[18px]">{rule.summary}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Tag tone={priorityTones[rule.priority]}>{rule.priority}</Tag>
            {rule.explanation.outcome === "explicit" && <OutcomeTag outcome="explicit" />}
            <VerdictBadge verdict={rule.verdict} />
          </div>
        </div>
        <InlineWhy rule={rule} />
        <p className={`break-all text-xs leading-4 ${secondaryText}`}>{setName(rule)}{rule.revisionId ? <> · revision <code className="bugspray-next-mono">{rule.revisionId}</code></> : null}</p>
        <RuleTimeline trace={trace} rule={rule} />
        <div><AcornButton variant="ghost" icon={<HelpCircle className="h-3.5 w-3.5" />} label={`Explain ${rule.ruleId}`} onClick={() => onExplain(rule.key)}>Explain</AcornButton></div>
      </article>
    </li>
  );
}

/* ----------------------------------------------------------------------------------------------
 * (c) Per-rule timeline
 * -------------------------------------------------------------------------------------------- */

/** Instruction values in one short line: strings as-is, lists joined, objects by their ID. */
function compact(value: unknown): string {
  if (Array.isArray(value)) return value.map(compact).join(", ");
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.id === "string") return record.version === undefined ? record.id : `${record.id}@${String(record.version)}`;
    const text = JSON.stringify(value);
    return text.length > 120 ? `${text.slice(0, 119)}…` : text;
  }
  return String(value);
}

const eventTitles: Record<UiRuleTraceEvent["kind"], string> = { recommended: "Recommended", evidence: "Evidence submitted", verdict: "Verdict", delegated: "Delegated" };

function IdList({ label, ids, tone }: { label: string; ids: string[]; tone?: "warning" }) {
  if (!ids.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className={secondaryText}>{label}</span>
      {ids.map((id) => tone ? <Tag key={id} tone={tone}>{id}</Tag> : <code key={id} className="bugspray-next-mono rounded bg-[#f4f4f5] px-1">{id}</code>)}
    </div>
  );
}

function EventBody({ event }: { event: UiRuleTraceEvent }) {
  switch (event.kind) {
    case "recommended": {
      const entries = Object.entries(event.instructions);
      return entries.length ? (
        <dl aria-label="Instructions sent" className="flex flex-col gap-0.5">
          {entries.map(([key, value]) => <div key={key} className="flex min-w-0 flex-wrap gap-x-1.5"><dt className={`break-all ${secondaryText}`}>{key}</dt><dd className="bugspray-next-mono min-w-0 break-all">{compact(value)}</dd></div>)}
        </dl>
      ) : <p className={secondaryText}>No instructions recorded.</p>;
    }
    case "evidence":
      return (
        <div className="flex flex-col gap-1">
          {event.observations.length ? (
            <ul aria-label="Observations" className="flex flex-col gap-0.5">
              {event.observations.map((observation) => (
                <li key={observation.id} className="flex flex-wrap items-center gap-1.5">
                  <code className="bugspray-next-mono break-all">{observation.id}</code>
                  <Tag tone={observation.stamped ? "success" : "warning"}>{observation.stamped ? "Stamped" : "Hand-written"}</Tag>
                  {observation.probe && <span className={secondaryText}>probe <code className="bugspray-next-mono">{observation.probe.id}@{observation.probe.version}</code></span>}
                </li>
              ))}
            </ul>
          ) : null}
          <IdList label="Text" ids={event.text} />
          <IdList label="Images" ids={event.images} />
          <IdList label="Missing" ids={event.missing ?? []} tone="warning" />
          {!event.observations.length && !event.text.length && !event.images.length && !event.missing?.length && <p className={secondaryText}>No evidence was attached.</p>}
        </div>
      );
    case "verdict":
      return (
        <div className="flex flex-col gap-1">
          <span className="flex flex-wrap items-center gap-2">
            <VerdictBadge verdict={event.verdict} />
            {event.reportedBy === "agent" && <Tag>Reported by the agent</Tag>}
            {event.judge && <span>Clef chose <strong className="font-medium">{event.judge.choice}</strong> with confidence {event.judge.confidence.toFixed(2)} (threshold {event.judge.threshold.toFixed(2)}) · <span className="bugspray-next-mono">{event.judge.model}</span></span>}
          </span>
          {event.reason && <p className="break-words">{event.reason}</p>}
        </div>
      );
    case "delegated":
      return <p>review_ui handed this {event.tier === "lint" ? "lint rule back for the agent to run its linter" : "check back for the agent to verify itself"}.</p>;
  }
}

function RuleTimeline({ trace, rule }: { trace: UiRuleTrace; rule: TraceRule }) {
  if (!rule.timeline.length) return <p className={`text-xs ${secondaryText}`}>No events recorded yet.</p>;
  const events = [...rule.timeline].sort((a, b) => a.at.localeCompare(b.at));
  return (
    <ol aria-label={`Timeline for ${rule.ruleId}`} className="flex flex-col gap-2 border-l border-[#e5e5e5] pl-3 text-[13px] leading-[18px]">
      {events.map((event, index) => {
        const revisionId = "revisionId" in event ? event.revisionId : rule.revisionId;
        const otherRevision = revisionId !== rule.revisionId;
        return (
          <li key={index} data-event={event.kind} className="flex flex-col gap-1">
            <span className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 break-words font-medium">{eventTitles[event.kind]}{event.kind === "delegated" ? ` (${event.tier})` : ""}</span>
              <span className={`text-xs ${secondaryText}`}><TraceTime at={event.at} /></span>
              {otherRevision && <Tag tone="warning">Different revision</Tag>}
            </span>
            {otherRevision && (
              <p className="text-xs text-amber-800">
                Graded against revision {revisionId ? <RevisionLink project={trace.project} rule={rule} revisionId={revisionId} /> : "unknown"}, not {rule.revisionId ?? "the recorded one"}; the rule was edited in between.
              </p>
            )}
            <EventBody event={event} />
          </li>
        );
      })}
    </ol>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Skipped rules
 * -------------------------------------------------------------------------------------------- */

function SkippedRules({ trace, rules, onExplain }: { trace: UiRuleTrace; rules: TraceRule[]; onExplain: (key: string) => void }) {
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState("");
  const regionId = useId();
  const needle = query.trim().toLowerCase();
  const open = expanded || Boolean(needle);
  const visible = needle ? rules.filter((rule) => rule.ruleId.toLowerCase().includes(needle) || rule.summary.toLowerCase().includes(needle)) : rules;
  return (
    <section aria-labelledby="skipped-heading" className="flex flex-col gap-3 border-t border-[#e5e5e5] pt-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-1">
          <h2 id="skipped-heading" className="text-sm font-medium leading-5">Skipped rules ({rules.length})</h2>
          <p className={`text-[13px] leading-[18px] ${secondaryText}`}>Rules whose conditions did not match, or that a higher-precedence set replaced.</p>
        </div>
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          <SearchField className="w-[220px] max-w-full" aria-label="Search skipped rules" placeholder="Rule ID or summary" value={query} onChange={(event) => setQuery(event.target.value)} />
          <acorn-button variant="ghost" size="sm">
            <button type="button" aria-expanded={open} aria-controls={regionId} onClick={() => { setExpanded(!open); if (open) setQuery(""); }}>
              <span aria-hidden="true" data-acorn-button-icon="start">{open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}</span>
              {open ? "Hide skipped rules" : "Show skipped rules"}
            </button>
          </acorn-button>
        </div>
      </div>
      <div id={regionId} role="region" aria-label="Skipped rule list" hidden={!open}>
        {!visible.length ? (
          <p className={`text-[13px] ${secondaryText}`}>{needle ? `No skipped rules match “${query.trim()}”.` : "Every considered rule was recommended."}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-[#e5e5e5] rounded-lg border border-[#e5e5e5]">
            {visible.map((rule) => (
              <li key={rule.key} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 py-2">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex flex-wrap items-center gap-2"><RuleLink project={trace.project} rule={rule} /><OutcomeTag outcome={rule.explanation.outcome} /><span className={`text-xs ${secondaryText}`}>{setName(rule)}</span></span>
                  <span className="break-words text-[13px] leading-[18px]">{rule.summary}</span>
                  <span className={`break-words text-xs leading-4 ${secondaryText}`}>{rule.explanation.summary}</span>
                </div>
                <AcornButton label={`Why not ${rule.ruleId} from ${setName(rule)}?`} onClick={() => onExplain(rule.key)}>Why not?</AcornButton>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Why not?
 * -------------------------------------------------------------------------------------------- */

const conditionLabels: Record<ConditionCheck["kind"], string> = { global: "Everywhere", component: "Component", surface: "Surface", path: "File", css: "Styles" };

function WhyPanel({ trace, why, onChoose }: { trace: UiRuleTrace; why: string; onChoose: (key: string) => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!why || !heading.current) return;
    heading.current.scrollIntoView({ block: "start" });
    heading.current.focus({ preventScroll: true });
  }, [why]);
  const options = trace.rules.map((rule) => ({ value: rule.key, label: `${rule.ruleId} · ${setName(rule)} · ${outcomeLabels[rule.explanation.outcome]}` }));
  const rule = trace.rules.find((candidate) => candidate.key === why) ?? null;
  return (
    <section aria-labelledby="why-heading" className="flex flex-col gap-3 border-t border-[#e5e5e5] pt-5">
      <div className="flex flex-col gap-1">
        <h2 id="why-heading" ref={heading} tabIndex={-1} className="text-sm font-medium leading-5 outline-none">Why not?</h2>
        <p className={`text-[13px] leading-[18px] ${secondaryText}`}>Pick any rule this trace considered to see exactly which conditions it checked and what matched.</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <FilterSelect label="Rule to explain" value={why} options={[{ value: "", label: "Choose a rule" }, ...options]} onChange={onChoose} />
        {why && <AcornButton variant="ghost" onClick={() => onChoose("")}>Clear</AcornButton>}
      </div>
      {why && !rule && <Callout tone="warning" title="This trace did not consider that rule."><p><code className="bugspray-next-mono">{why}</code> is not among its {trace.rules.length} rules.</p></Callout>}
      {rule && <Explanation key={rule.key} trace={trace} rule={rule} onChoose={onChoose} />}
    </section>
  );
}

function ConditionRow({ condition }: { condition: ConditionCheck }) {
  return (
    <li className="flex flex-col gap-1 px-3 py-2">
      <span className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{conditionLabels[condition.kind]}</span>
        <code className="bugspray-next-mono break-all">{condition.value}</code>
        <StatusBadge tone={condition.matched ? "success" : "neutral"} label={condition.matched ? "Matched" : "Not matched"} />
      </span>
      {condition.matched && condition.evidence.length ? (
        <ul aria-label={`Evidence for ${condition.value}`} className="flex flex-col gap-0.5">
          {condition.evidence.map((entry, index) => <li key={index} className="bugspray-next-mono break-all">{entry.text}{entry.file && !entry.text.includes(entry.file) ? ` (${fileLine(entry)})` : ""}</li>)}
        </ul>
      ) : null}
      {condition.checked && <p className={`break-words ${secondaryText}`}>{condition.checked}</p>}
    </li>
  );
}

function Explanation({ trace, rule, onChoose }: { trace: UiRuleTrace; rule: TraceRule; onChoose: (key: string) => void }) {
  const loaded = useLoad((signal) => orMissing(traceApi.explain(trace.id, rule.ruleId, traceSetKey(rule), signal)), [trace.id, rule.key]);
  if (loaded.data === null) return <Callout tone="warning" title="No explanation was recorded for this rule."><p>The trace no longer has a row for {rule.ruleId} in {setName(rule)}.</p></Callout>;
  if (loaded.error) return <Callout tone="critical" title="The explanation could not be loaded." actions={<AcornButton onClick={loaded.retry}>Retry</AcornButton>}><p>{loaded.error}</p></Callout>;
  const data = loaded.data;
  if (!data) return <acorn-skeleton role="status" aria-label="Loading explanation" style={{ inlineSize: "100%", blockSize: "120px" }}></acorn-skeleton>;
  const { explanation } = data;
  const hiddenBy = explanation.hiddenBy;
  const winner = hiddenBy ? ruleRevisionPath(trace.project, { ...data.rule, ruleSet: hiddenBy.ruleSet, revisionId: hiddenBy.revisionId }) : null;
  return (
    <div role="region" aria-label={`Explanation for ${data.rule.ruleId}`} className="flex flex-col gap-3 rounded-lg border border-[#e5e5e5] p-3 text-[13px] leading-[18px]">
      <div className="flex flex-wrap items-center gap-2">
        <RuleLink project={trace.project} rule={data.rule} />
        <OutcomeTag outcome={explanation.outcome} />
        <Tag>{kindLabel(data.rule.enforcement)}</Tag>
        <span className={secondaryText}>{setName(data.rule)}</span>
      </div>
      <p className="break-words text-sm leading-5">{explanation.summary}</p>
      {hiddenBy && (
        <Callout tone="warning" title={`Hidden by ${hiddenBy.ruleSet?.name ?? "an earlier set"}${hiddenBy.revisionId ? ` revision ${hiddenBy.revisionId}` : ""}.`}
          actions={winner ? <acorn-button variant="secondary" size="sm"><Link to={winner}>Open the winning rule</Link></acorn-button> : undefined}>
          <p>A rule with the same ID in a set earlier in precedence order was used instead.</p>
        </Callout>
      )}
      {explanation.outcome === "explicit" ? <p>Requested by ID in review_ui, so its conditions were not checked.</p>
        : explanation.outcome === "duplicate" && !explanation.conditions.length ? <p>Its conditions were not checked because the earlier rule took its place.</p>
        : explanation.conditions.length ? (
        <div className="flex flex-col gap-1">
          <h3 className="font-medium">Conditions checked ({explanation.conditions.length})</h3>
          <ul aria-label="Conditions checked" className="flex flex-col divide-y divide-[#e5e5e5] rounded-md border border-[#e5e5e5]">
            {explanation.conditions.map((condition, index) => <ConditionRow key={index} condition={condition} />)}
          </ul>
        </div>
      ) : <p>It has no conditions, so it applies to every change.</p>}
      {data.others.length > 0 && (
        <div className="flex flex-col gap-1">
          <h3 className="font-medium">Same rule ID elsewhere in this trace</h3>
          <ul className="flex flex-col gap-1">
            {data.others.map((other) => (
              <li key={other.key} className="flex flex-wrap items-center gap-2">
                <span>{other.ruleSet?.name ?? other.key}</span>
                <OutcomeTag outcome={other.outcome} />
                {trace.rules.some((candidate) => candidate.key === other.key) && <AcornButton variant="ghost" label={`Explain ${data.rule.ruleId} from ${other.ruleSet?.name ?? other.key}`} onClick={() => onChoose(other.key)}>Explain</AcornButton>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
