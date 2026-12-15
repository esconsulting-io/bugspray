import { ruleRevisionPath, traceSetKey, type ConditionCheck, type RuleTraceExplanation, type TraceRule, type TraceRuleRef, type UiRuleTrace, type UiRuleTraceEvent } from "@shared/ui-rule-traces";
import { ArrowRight, Check, ChevronDown, ChevronUp, Copy } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { ApiError } from "../api";
import { editedSearchParams } from "../findings-query";
import { formatDateTime } from "../format";
import { LoadingRules, kindLabel, kinds } from "./design-rules";
import { TraceTime, outcomeLabels, screenName, traceApi } from "./rule-trace-common";
import {
  blocker, componentStats, instructionsOf, isSkippedRule, judgeTexts, latestEvent, lintBatches, orderedRules, ruleStatus, selectionReason, skipNeed, skipReason,
  skipSentence, sortedEvents, splitChangedFiles, splitRuleId, statusCounts, statusLabels, statusOrder, statusShortLabels, stringList, stringValue, triggers,
  type LintBatch, type RuleStatus
} from "./rule-trace-model";
import { AcornButton, Callout, SearchField, ShellHeader, secondaryText, useLoad, type Crumb } from "./shared";

const TRACES_PATH = "/next/rules/traces";
const LINT_BATCH = "lint";
const tracesCrumbs = (extra: Crumb[] = []): Crumb[] => [{ label: "Catalog" }, { label: "Design rules", to: "/next/rules" }, { label: "Rule traces", to: TRACES_PATH }, ...extra];
const setName = (rule: Pick<TraceRuleRef, "ruleSet" | "source">) => rule.ruleSet?.name ?? rule.source;

/* ----------------------------------------------------------------------------------------------
 * Status presentation
 * -------------------------------------------------------------------------------------------- */

const statusColors: Record<RuleStatus, { dot: string; text: string; tint: string; ring: string }> = {
  fail: { dot: "bg-[#b91c1c]", text: "text-[#b91c1c]", tint: "bg-[#fef2f2]", ring: "shadow-[inset_0_0_0_1.5px_#b91c1c]" },
  unverified: { dot: "bg-[#d9a520]", text: "text-[#854d0e]", tint: "bg-[#fef3c7]", ring: "shadow-[inset_0_0_0_1.5px_#854d0e]" },
  pending: { dot: "bg-[#9e9e9e]", text: "text-[#6b6b6b]", tint: "bg-[#f4f4f5]", ring: "shadow-[inset_0_0_0_1.5px_#171717]" },
  pass: { dot: "bg-[#22a355]", text: "text-[#166534]", tint: "bg-[#dcfce7]", ring: "shadow-[inset_0_0_0_1.5px_#166534]" },
  not_applicable: { dot: "bg-[#9e9e9e]", text: "text-[#6b6b6b]", tint: "bg-[#f4f4f5]", ring: "shadow-[inset_0_0_0_1.5px_#171717]" },
  delegated: { dot: "bg-transparent shadow-[inset_0_0_0_1.5px_#9e9e9e]", text: "text-[#6b6b6b]", tint: "bg-[#f4f4f5]", ring: "shadow-[inset_0_0_0_1.5px_#171717]" }
};
const barColors: Record<RuleStatus, string> = { fail: "#b91c1c", unverified: "#d9a520", pending: "#9e9e9e", pass: "#22a355", not_applicable: "#cfcfcf", delegated: "#e5e5e5" };

const Dot = ({ status }: { status: RuleStatus }) => <span aria-hidden="true" className={`inline-block h-2 w-2 shrink-0 rounded-full ${statusColors[status].dot}`} />;

function StatusPill({ status }: { status: RuleStatus }) {
  const color = statusColors[status];
  return <span className={`inline-flex h-[22px] shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs font-semibold ${color.tint} ${color.text}`}><span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${color.dot}`} />{statusShortLabels[status]}</span>;
}
const Pill = ({ children }: { children: ReactNode }) => <span className="inline-flex h-[22px] shrink-0 items-center rounded-lg bg-[#f0f0f0] px-2 text-xs font-medium">{children}</span>;
const SectionTitle = ({ children, aside }: { children: ReactNode; aside?: ReactNode }) => (
  <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1"><h3 className="text-[13px] font-semibold leading-5">{children}</h3>{aside && <span className={`text-xs ${secondaryText}`}>{aside}</span>}</div>
);
const Mono = ({ children, className = "" }: { children: ReactNode; className?: string }) => <code className={`bugspray-next-mono ${className}`}>{children}</code>;

/** A dark code block with a copy button. */
function CodeBlock({ code, label }: { code: string; label: string }) {
  const [copied, copy] = useCopy();
  return (
    <div className="relative rounded-lg bg-[#171717] py-3 pl-3.5 pr-20">
      <pre className="bugspray-next-mono overflow-x-auto whitespace-pre-wrap break-all text-xs leading-[19px] text-[#e5e5e5]">{code}</pre>
      <button type="button" aria-label={`Copy ${label}`} onClick={() => copy(code)} className="absolute right-2 top-2 inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs text-[#a3a3a3] hover:bg-white/10 hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-white">
        {copied ? <Check aria-hidden="true" className="h-3 w-3" /> : <Copy aria-hidden="true" className="h-3 w-3" />}{copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

function useCopy(): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false);
  useEffect(() => { if (!copied) return; const timer = setTimeout(() => setCopied(false), 1600); return () => clearTimeout(timer); }, [copied]);
  return [copied, (text) => { void navigator.clipboard?.writeText(text).then(() => setCopied(true)); }];
}

/** A rule ID linking to the exact revision a trace used, or plain text when the rule came from a manifest without a rule set. */
function RuleLink({ project, rule, revisionId = rule.revisionId, className = "" }: { project: string; rule: TraceRuleRef; revisionId?: string | null; className?: string }) {
  const path = ruleRevisionPath(project, { ...rule, revisionId });
  const style = `bugspray-next-mono break-all text-xs ${secondaryText} ${className}`;
  if (!path) return <span className={style} title={`From ${rule.source}; it has no rule set to open.`}>{rule.ruleId}</span>;
  return <Link to={path} className={`${style} underline-offset-2 hover:text-[#171717] hover:underline`} title={revisionId ? `Open revision ${revisionId} on the Rules page` : "Open on the Rules page"}>{rule.reference && `${rule.reference} · `}{rule.ruleId}</Link>;
}

/* ----------------------------------------------------------------------------------------------
 * Page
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
    body = <div className="px-7 py-6"><Callout tone="warning" title="This trace was not found." actions={<acorn-button variant="secondary" size="sm"><Link to={TRACES_PATH}>All rule traces</Link></acorn-button>}><p>It may have expired or the link is wrong.</p></Callout></div>;
  } else if (trace.error) {
    body = <div className="px-7 py-6"><Callout tone="critical" title="This trace could not be loaded." actions={<AcornButton onClick={trace.retry}>Retry</AcornButton>}><p>{trace.error}</p></Callout></div>;
  } else if (!data) {
    body = <div className="px-7 py-6"><LoadingRules label="Loading trace" /></div>;
  } else {
    body = <TraceBody trace={data} />;
  }
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <ShellHeader crumbs={tracesCrumbs([{ label: data ? screenName(data.screen) : "Trace" }])} />
      {body}
    </div>
  );
}

type Tab = "rules" | "change" | "skipped";
const TABS: Tab[] = ["rules", "change", "skipped"];

function TraceBody({ trace }: { trace: UiRuleTrace }) {
  const [params, setParams] = useSearchParams();
  const recommended = useMemo(() => orderedRules(trace.rules.filter((rule) => !isSkippedRule(rule))), [trace]);
  const skipped = useMemo(() => trace.rules.filter(isSkippedRule), [trace]);
  const why = params.get("why") ?? "";
  const whyRule = trace.rules.find((rule) => rule.key === why);
  // ?why= from the Rules page opens a recommended rule in place and a skipped rule on the Skipped tab.
  const requested = params.get("tab") as Tab | null;
  const tab: Tab = requested && TABS.includes(requested) ? requested : whyRule && !isSkippedRule(whyRule) ? "rules" : why ? "skipped" : "rules";
  const update = (edit: (next: URLSearchParams) => void) => setParams((current) => editedSearchParams(current, edit), { replace: true });
  const setTab = (next: Tab) => update((edited) => {
    edited.set("tab", next);
    // Leaving the explanation keeps a recommended rule selected when it came in through ?why=.
    if (next === "rules" && whyRule && !isSkippedRule(whyRule) && !edited.get("rule")) edited.set("rule", whyRule.key);
    if (next !== "skipped") edited.delete("why");
  });
  const explain = (key: string) => update((edited) => { edited.set("tab", "skipped"); edited.set("why", key); });
  // Lint rules are one step the agent runs once, so the tab counts them apart from the rules to review.
  const lintCount = recommended.filter((rule) => rule.enforcement === "lint").length;
  const componentCount = new Set([...(trace.change.components ?? []), ...(trace.change.detections ?? []).filter((detection) => detection.kind === "component").map((detection) => detection.name)]).size;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <TraceHeader trace={trace} rules={recommended} />
      <div role="tablist" aria-label="Trace sections" className="mx-7 flex shrink-0 items-center gap-6 overflow-x-auto border-b border-[#e5e5e5] text-[13px]">
        {([["rules", "Rules", lintCount ? `${recommended.length - lintCount} + ${lintCount} lint` : String(recommended.length)], ["change", "Change", `${componentCount} ${componentCount === 1 ? "component" : "components"}`], ["skipped", "Skipped", String(skipped.length)]] as const).map(([value, label, count]) => (
          <button key={value} type="button" role="tab" id={`trace-tab-${value}`} aria-selected={tab === value} aria-controls={`trace-panel-${value}`} onClick={() => setTab(value)}
            className={`-mb-px flex shrink-0 gap-1.5 border-b-2 py-2.5 ${tab === value ? "border-[#171717] font-medium text-[#171717]" : `border-transparent ${secondaryText} hover:text-[#171717]`}`}>
            <span>{label}</span><span className={`font-normal ${secondaryText}`}>{count}</span>
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`trace-panel-${tab}`} aria-labelledby={`trace-tab-${tab}`} className="flex min-h-0 flex-1 flex-col">
        {tab === "rules" && <RulesTab trace={trace} rules={recommended} onExplain={explain} />}
        {tab === "change" && <ChangeTab trace={trace} rules={recommended} />}
        {tab === "skipped" && <SkippedTab trace={trace} skipped={skipped} why={why} onChoose={(key) => update((edited) => { edited.set("tab", "skipped"); if (key) edited.set("why", key); else edited.delete("why"); })} />}
      </div>
    </div>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Header and the agent checklist
 * -------------------------------------------------------------------------------------------- */

function checklist(trace: UiRuleTrace, rules: TraceRule[]) {
  const lines = [`# Rule trace: ${screenName(trace.screen)}${trace.screen?.file ? ` (${trace.screen.file})` : ""}`, ""];
  const section = (title: string, entries: string[]) => { if (entries.length) lines.push(`## ${title}`, ...entries, ""); };
  section("Fix what failed", rules.filter((rule) => ruleStatus(rule) === "fail").map((rule) => `- [ ] ${rule.priority} ${rule.reference ? `${rule.reference} · ` : ""}${rule.ruleId}: ${rule.summary}${latestEvent(rule, "verdict")?.reason ? ` (${latestEvent(rule, "verdict")!.reason})` : ""}`));
  section("Finish the evidence", rules.filter((rule) => ruleStatus(rule) === "unverified").map((rule) => `- [ ] ${rule.priority} ${rule.reference ? `${rule.reference} · ` : ""}${rule.ruleId}: ${blocker(rule)?.detail ?? blocker(rule)?.title ?? rule.summary}`));
  const delegated = rules.filter((rule) => ruleStatus(rule) === "delegated");
  section("Run locally", lintBatches(delegated.filter((rule) => rule.enforcement === "lint")).map((batch) => `- [ ] \`${batch.command}\` (${batch.rules.length} lint ${batch.rules.length === 1 ? "rule" : "rules"})`));
  section("Agent checks", delegated.filter((rule) => rule.enforcement !== "lint").map((rule) => `- [ ] ${rule.priority} ${rule.reference ? `${rule.reference} · ` : ""}${rule.ruleId}: ${stringValue(instructionsOf(rule).check) ?? rule.summary}`));
  return lines.join("\n").trim();
}

function TraceHeader({ trace, rules }: { trace: UiRuleTrace; rules: TraceRule[] }) {
  const [copied, copy] = useCopy();
  return (
    <header className="flex shrink-0 flex-wrap items-end justify-between gap-x-6 gap-y-3 px-7 pb-3.5 pt-6">
      <div className="flex min-w-0 flex-[1_1_420px] flex-col gap-2">
        <h1 className="break-all text-[28px] font-bold leading-8 tracking-[-0.025em]">{screenName(trace.screen)}</h1>
        <p className={`flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] leading-[18px] ${secondaryText}`}>
          {trace.screen?.file && <Mono className="break-all text-xs text-[#171717]">{trace.screen.file.split("/").at(-1)}</Mono>}
          {trace.screen?.file && <span aria-hidden="true">·</span>}
          <span>{trace.project}</span>
          <span aria-hidden="true">·</span>
          <span>Recorded {formatDateTime(trace.createdAt)} · <TraceTime at={trace.createdAt} /></span>
          <span aria-hidden="true">·</span>
          <span>via {trace.origin === "review" ? "review_ui" : "select_ui_rules"}</span>
        </p>
      </div>
      <AcornButton icon={copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />} onClick={() => copy(checklist(trace, rules))}>{copied ? "Checklist copied" : "Copy agent checklist"}</AcornButton>
    </header>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Rules tab: outcome strip, list and detail
 * -------------------------------------------------------------------------------------------- */

const TILES: RuleStatus[] = ["fail", "unverified", "pass", "delegated"];

function countPhrase(entries: Array<[string, number]>) {
  return entries.filter(([, count]) => count).map(([label, count]) => `${count} ${label}`).join(" · ");
}
function tileNote(status: RuleStatus, rules: TraceRule[]) {
  if (!rules.length) return "None";
  const byKind = kinds.map((kind) => {
    const count = rules.filter((rule) => rule.enforcement === kind.value).length;
    return [kind.value === "agent" && count !== 1 ? "agent checks" : kind.label.toLowerCase(), count] as [string, number];
  });
  if (status === "fail") {
    const priorities = [...new Set(rules.map((rule) => rule.priority))];
    const methods = [...new Set(rules.map((rule) => kindLabel(rule.enforcement).toLowerCase()))];
    return `${priorities.length === 1 ? `${rules.length === 2 ? "Both" : rules.length === 1 ? "" : "All"} ${priorities[0]}`.trim() : priorities.join(", ")} · ${methods.join(", ")} ${rules.length === 1 ? "verdict" : "verdicts"}`;
  }
  if (status === "delegated") return `${countPhrase(byKind)}, not graded`;
  return countPhrase(byKind);
}

function OutcomeStrip({ rules, filter, onFilter }: { rules: TraceRule[]; filter: RuleStatus | ""; onFilter: (status: RuleStatus | "") => void }) {
  const counts = statusCounts(rules);
  const tiles = statusOrder.filter((status) => TILES.includes(status) || counts[status]);
  return (
    <div className="flex shrink-0 flex-col gap-3 border-b border-[#e5e5e5] px-7 pb-4 pt-[18px]">
      <div role="group" aria-label="Filter rules by outcome" className="grid grid-cols-[repeat(auto-fit,minmax(min(140px,100%),1fr))] gap-2 lg:flex">
        {tiles.map((status) => {
          const active = filter === status;
          const color = statusColors[status];
          return (
            <button key={status} type="button" aria-pressed={active} onClick={() => onFilter(active ? "" : status)} disabled={!counts[status] && !active}
              className={`flex min-w-0 flex-1 flex-col gap-0.5 rounded-lg px-3.5 py-2.5 text-left transition-colors disabled:cursor-default ${active ? `${color.tint} ${color.ring}` : "shadow-[inset_0_0_0_1px_#e5e5e5] hover:bg-[#f4f4f5] disabled:hover:bg-transparent"}`}>
              <span className="flex flex-wrap items-baseline gap-x-2">
                <span className={`text-2xl font-bold leading-7 tracking-[-0.02em] ${active && status === "fail" ? color.text : ""} ${!counts[status] ? "text-[#9e9e9e]" : ""}`}>{counts[status]}</span>
                <span className={`text-[13px] font-semibold ${color.text}`}>{statusLabels[status]}</span>
              </span>
              <span className={`truncate text-xs leading-4 ${active && status === "fail" ? color.text : secondaryText}`}>{tileNote(status, rules.filter((rule) => ruleStatus(rule) === status))}</span>
            </button>
          );
        })}
      </div>
      <div aria-hidden="true" className="flex h-1.5 gap-0.5 overflow-hidden rounded-full">
        {statusOrder.filter((status) => counts[status]).map((status) => <span key={status} style={{ flex: `${counts[status]} 1 0`, background: barColors[status] }} />)}
      </div>
    </div>
  );
}

type ListEntry = { key: string; rule?: TraceRule; batch?: LintBatch };

function RulesTab({ trace, rules, onExplain }: { trace: UiRuleTrace; rules: TraceRule[]; onExplain: (key: string) => void }) {
  const [params, setParams] = useSearchParams();
  const filter = (params.get("status") ?? "") as RuleStatus | "";
  const [query, setQuery] = useState("");
  const [method, setMethod] = useState("");
  const [priority, setPriority] = useState("");
  const update = (edit: (next: URLSearchParams) => void) => setParams((current) => editedSearchParams(current, edit), { replace: true });

  const needle = query.trim().toLowerCase();
  const visible = rules.filter((rule) => (!filter || ruleStatus(rule) === filter) && (!method || rule.enforcement === method) && (!priority || rule.priority === priority)
    && (!needle || rule.reference?.toLowerCase().includes(needle) || rule.ruleId.toLowerCase().includes(needle) || rule.summary.toLowerCase().includes(needle)));
  // Delegated lint rules share a handful of commands, so they collapse into one batch row.
  const groups = statusOrder.map((status) => {
    const members = visible.filter((rule) => ruleStatus(rule) === status);
    const lint = status === "delegated" ? members.filter((rule) => rule.enforcement === "lint") : [];
    const entries: ListEntry[] = [
      ...(lint.length > 1 ? [{ key: LINT_BATCH, batch: { tool: "lint", command: "", linterRules: [], rules: lint } }] : []),
      ...members.filter((rule) => lint.length <= 1 || !lint.includes(rule)).map((rule) => ({ key: rule.key, rule }))
    ];
    return { status, entries, count: members.length };
  }).filter((group) => group.entries.length);
  const entries = groups.flatMap((group) => group.entries);
  const why = params.get("why");
  const requested = params.get("rule") ?? (why && rules.some((rule) => rule.key === why) ? why : null);
  // A lint rule opened from the batch's "Rules covered" stays selected even though its row is collapsed into the batch.
  const holds = (entry: ListEntry, key: string | null) => entry.key === key || Boolean(entry.batch?.rules.some((rule) => rule.key === key));
  const selectedKey = requested && entries.some((entry) => holds(entry, requested)) ? requested : entries[0]?.key ?? null;
  const select = (key: string) => update((edited) => { edited.set("rule", key); edited.delete("why"); });
  const index = entries.findIndex((entry) => holds(entry, selectedKey));
  const selectedRule = rules.find((rule) => rule.key === selectedKey);
  const lintAll = rules.filter((rule) => ruleStatus(rule) === "delegated" && rule.enforcement === "lint");

  return (
    <>
      <OutcomeStrip rules={rules} filter={filter} onFilter={(status) => update((edited) => { if (status) edited.set("status", status); else edited.delete("status"); edited.delete("rule"); })} />
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <RuleList trace={trace} groups={groups} selectedKey={entries[index]?.key ?? null} onSelect={select} query={query} onQuery={setQuery} method={method} onMethod={setMethod} priority={priority} onPriority={setPriority} total={rules.length} />
        <section aria-label="Rule detail" className="flex min-w-0 flex-1 flex-col gap-6 px-5 py-6 [overflow-wrap:anywhere] lg:overflow-y-auto lg:px-8">
          {selectedKey === LINT_BATCH ? <LintBatchDetail rules={lintAll} onSelect={select} />
            : selectedRule ? <RuleDetail key={selectedRule.key} trace={trace} rule={selectedRule} position={{ index, total: entries.length, previous: entries[index - 1]?.key, next: entries[index + 1]?.key }} onSelect={select} onExplain={onExplain} />
            : <p className={`text-[13px] ${secondaryText}`}>{rules.length ? "No rules match these filters." : "No rule matched this change."}</p>}
        </section>
      </div>
    </>
  );
}

function NativeFilter({ label, value, options, onChange }: { label: string; value: string; options: Array<[string, string]>; onChange: (value: string) => void }) {
  return (
    <label className="relative inline-flex h-[30px] shrink-0 items-center gap-1 rounded-md border border-[#e0e0e0] px-2.5 text-[13px] focus-within:outline focus-within:outline-2 focus-within:outline-[#2563eb]">
      <span className={secondaryText}>{label}</span>
      <span>{options.find(([option]) => option === value)?.[1] ?? "All"}</span>
      <select aria-label={label} value={value} onChange={(event) => onChange(event.target.value)} className="absolute inset-0 cursor-pointer opacity-0">
        {options.map(([option, text]) => <option key={option} value={option}>{text}</option>)}
      </select>
    </label>
  );
}

function RuleList({ trace, groups, selectedKey, onSelect, query, onQuery, method, onMethod, priority, onPriority, total }: {
  trace: UiRuleTrace; groups: Array<{ status: RuleStatus; entries: ListEntry[]; count: number }>; selectedKey: string | null; onSelect: (key: string) => void;
  query: string; onQuery: (value: string) => void; method: string; onMethod: (value: string) => void; priority: string; onPriority: (value: string) => void; total: number;
}) {
  const list = useRef<HTMLDivElement>(null);
  const keys = groups.flatMap((group) => group.entries.map((entry) => entry.key));
  const usedKinds = kinds.filter((kind) => trace.rules.some((rule) => !isSkippedRule(rule) && rule.enforcement === kind.value));
  const usedPriorities = [...new Set(trace.rules.filter((rule) => !isSkippedRule(rule)).map((rule) => rule.priority))].sort();
  // Arrow keys move through the list the way a listbox would, keeping Tab for leaving it.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const current = keys.indexOf(selectedKey ?? "");
    const next = keys[Math.min(keys.length - 1, Math.max(0, current + (event.key === "ArrowDown" ? 1 : -1)))];
    if (!next) return;
    event.preventDefault();
    onSelect(next);
    requestAnimationFrame(() => list.current?.querySelector<HTMLButtonElement>(`[data-rule-key="${CSS.escape(next)}"]`)?.focus());
  };
  return (
    <div className="flex max-h-[45vh] min-h-0 shrink-0 flex-col border-b border-[#e5e5e5] lg:max-h-none lg:w-[400px] lg:border-b-0 lg:border-r">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[#e5e5e5] py-3 pl-7 pr-4">
        <div className="min-w-0 flex-[1_1_140px]"><SearchField className="w-full min-w-0" aria-label="Filter rules" placeholder="Filter rules…" value={query} onChange={(event) => onQuery(event.target.value)} /></div>
        <NativeFilter label="Method" value={method} onChange={onMethod} options={[["", "All"], ...usedKinds.map((kind) => [kind.value, kind.label] as [string, string])]} />
        <NativeFilter label="Pri" value={priority} onChange={onPriority} options={[["", "All"], ...usedPriorities.map((value) => [value, value] as [string, string])]} />
      </div>
      <div ref={list} onKeyDown={onKeyDown} className="min-h-0 flex-1 overflow-y-auto pb-4 pt-1">
        {!groups.length && <p className={`px-7 py-4 text-[13px] ${secondaryText}`}>No rules match these filters.</p>}
        {groups.map((group, groupIndex) => (
          <section key={group.status} aria-label={`${statusLabels[group.status]} rules`}>
            <ListGroupHeading label={statusLabels[group.status]} count={group.count} first={!groupIndex} tone={group.status === "fail" || group.status === "unverified" ? statusColors[group.status].text : secondaryText} />
            <ul>{group.entries.map((entry) => <li key={entry.key}><RuleRow entry={entry} status={group.status} selected={entry.key === selectedKey} onSelect={onSelect} /></li>)}</ul>
          </section>
        ))}
        {total > 0 && <p className="sr-only" aria-live="polite">{keys.length} of {total} shown</p>}
      </div>
    </div>
  );
}

/** One selectable row in the Rules and Skipped lists: status dot, name, a meta line and an optional trailing slot. */
function ListRow({ ruleKey, label, status, title, meta, selected, onClick, children }: {
  ruleKey: string; label?: string; status: RuleStatus; title: string; meta: string; selected: boolean; onClick: () => void; children?: ReactNode;
}) {
  return (
    <button type="button" data-rule-key={ruleKey} aria-label={label} aria-current={selected ? "true" : undefined} onClick={onClick}
      className={`flex w-full items-center gap-3 border-l-2 py-[9px] pl-[26px] pr-4 text-left outline-none focus-visible:bg-[#eef2ff] ${selected ? "border-[#171717] bg-[#f4f4f5]" : "border-transparent hover:bg-[#fafafa]"}`}>
      <Dot status={status} />
      <span className="flex min-w-0 flex-1 flex-col gap-px">
        <span className={`break-words text-[13px] leading-[18px] ${selected ? "font-semibold" : "font-medium"}`}>{title}</span>
        <span className={`truncate text-xs leading-4 ${secondaryText}`}>{meta}</span>
      </span>
      {children}
    </button>
  );
}

function ListGroupHeading({ label, count, first, tone = secondaryText }: { label: string; count: number; first: boolean; tone?: string }) {
  return (
    <h3 className={`flex items-center justify-between pb-1.5 pl-7 pr-4 text-[11px] font-semibold uppercase tracking-[0.06em] ${first ? "pt-3.5" : "pt-[18px]"} ${tone}`}>
      <span>{label}</span><span className={`bugspray-next-mono font-normal tracking-normal ${secondaryText}`}>{count}</span>
    </h3>
  );
}

function RuleRow({ entry, status, selected, onSelect }: { entry: ListEntry; status: RuleStatus; selected: boolean; onSelect: (key: string) => void }) {
  let title: string, meta: string, trailing: string, priorityMuted = false;
  if (entry.batch) {
    const batches = lintBatches(entry.batch.rules);
    title = "All lint rules for this change";
    meta = `${batches.map((batch) => `${batch.tool} ${batch.rules.length}`).join(" · ")} · ${batches.length} ${batches.length === 1 ? "command" : "commands"}`;
    trailing = String(entry.batch.rules.length);
    priorityMuted = true;
  } else {
    const rule = entry.rule!;
    const { namespace, name } = splitRuleId(rule.ruleId);
    title = name;
    meta = [rule.reference, namespace, kindLabel(rule.enforcement), blocker(rule)?.short].filter(Boolean).join(" · ");
    trailing = rule.priority;
    priorityMuted = rule.priority === "P2" || rule.priority === "P3";
  }
  return (
    <ListRow ruleKey={entry.key} status={status} title={title} meta={meta} selected={selected} onClick={() => onSelect(entry.key)}>
      <span className={`bugspray-next-mono w-[26px] shrink-0 text-right text-[11px] font-medium ${priorityMuted ? secondaryText : ""}`}>{trailing}</span>
    </ListRow>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Rule detail
 * -------------------------------------------------------------------------------------------- */

function RuleDetail({ trace, rule, position, onSelect, onExplain }: {
  trace: UiRuleTrace; rule: TraceRule; position: { index: number; total: number; previous?: string; next?: string }; onSelect: (key: string) => void; onExplain: (key: string) => void;
}) {
  const status = ruleStatus(rule);
  const block = blocker(rule);
  const verdict = latestEvent(rule, "verdict");
  return (
    <article aria-labelledby="rule-detail-heading" className="flex flex-col gap-6">
      <div className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-[min(240px,100%)] flex-[1_1_0] items-center gap-2 overflow-hidden">
            <StatusPill status={status} />
            <Pill>{rule.priority}</Pill>
            <Pill>{kindLabel(rule.enforcement)}{rule.enforcement === "judge" ? " · Clef" : ""}</Pill>
            {rule.explanation.outcome === "explicit" && <Pill>{outcomeLabels.explicit}</Pill>}
            {verdict?.reportedBy === "agent" && <Pill>Reported by the agent</Pill>}
            <RuleLink project={trace.project} rule={rule} className="block min-w-0 truncate pl-1" />
          </div>
          <div className="flex items-center gap-1.5">
            <AcornButton label={`Explain ${rule.ruleId}`} onClick={() => onExplain(rule.key)}>Explain</AcornButton>
            <span className="inline-flex items-center rounded-md border border-[#e0e0e0]">
              <button type="button" aria-label="Previous rule" disabled={!position.previous} onClick={() => position.previous && onSelect(position.previous)} className="grid h-7 w-7 place-items-center text-[#6b6b6b] hover:text-[#171717] disabled:opacity-40"><ChevronUp className="h-3.5 w-3.5" /></button>
              <span className={`px-1 text-xs font-medium ${secondaryText}`}>{position.index + 1} of {position.total}</span>
              <button type="button" aria-label="Next rule" disabled={!position.next} onClick={() => position.next && onSelect(position.next)} className="grid h-7 w-7 place-items-center text-[#6b6b6b] hover:text-[#171717] disabled:opacity-40"><ChevronDown className="h-3.5 w-3.5" /></button>
            </span>
          </div>
        </div>
        <h2 id="rule-detail-heading" className="max-w-[720px] text-xl font-semibold leading-[27px] tracking-[-0.015em]">{rule.summary}</h2>
        <RuleMeaning text={rule.ruleExplanation} />
      </div>
      {block && (
        <div role="status" className="flex flex-wrap items-start gap-3.5 rounded-lg bg-[#fef3c7] px-4 py-3.5">
          <span aria-hidden="true" className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-[#d9a520] text-xs font-bold text-white">!</span>
          <div className="flex min-w-0 flex-1 flex-col gap-1 text-[#854d0e]">
            <p className="text-sm font-semibold leading-5">{block.title}</p>
            {block.detail && <p className="text-[13px] leading-[19px]">{block.detail}</p>}
          </div>
        </div>
      )}
      {status === "fail" && verdict?.reason && <Callout tone="critical" title="Why it failed"><p>{verdict.reason}</p></Callout>}
      {rule.enforcement === "probe" && <ProbeEvidence rule={rule} />}
      {rule.enforcement === "judge" && <JudgeEvidence rule={rule} />}
      {rule.enforcement === "lint" && <LintCheck rule={rule} />}
      {rule.enforcement === "agent" && <AgentCheck rule={rule} />}
      <div className="flex flex-col gap-8 lg:flex-row lg:items-start">
        <WhyItApplied trace={trace} rule={rule} />
        {rule.enforcement === "probe" && <ProbeRerun rule={rule} />}
      </div>
      <MoreInstructions rule={rule} />
      <History trace={trace} rule={rule} />
    </article>
  );
}

/** The rule's plain-English explanation under its summary heading; a rule without one shows only the summary. */
function RuleMeaning({ text }: { text?: string }) {
  return text ? <p className="max-w-[720px] whitespace-pre-wrap break-words text-[15px] leading-[22px]">{text}</p> : null;
}

function ProbeEvidence({ rule }: { rule: TraceRule }) {
  const evidence = latestEvent(rule, "evidence");
  const instructions = instructionsOf(rule);
  const probe = evidence?.observations.find((observation) => observation.probe)?.probe;
  const expected = stringList(instructions.observations);
  const ids = [...new Set([...(evidence?.observations.map((observation) => observation.id) ?? []), ...expected])];
  return (
    <section aria-label="Evidence" className="flex flex-col gap-2.5">
      <SectionTitle aside={probe ? <>probe <Mono>{probe.id}@{probe.version}</Mono>{instructions.canonical === true ? " · canonical helper" : ""}</> : stringValue(instructions.probeId) ? <>probe <Mono>{String(instructions.probeId)}</Mono> · no stamped run</> : undefined}>Evidence</SectionTitle>
      {ids.length ? (
        <div className="overflow-x-auto rounded-lg border border-[#e5e5e5]"><div className="min-w-[420px]">
          <div className={`flex items-center gap-4 bg-[#f4f4f5] px-3.5 py-2 text-[11px] font-medium uppercase tracking-[0.04em] ${secondaryText}`}><span className="flex-1">Observation</span><span className="w-[160px] shrink-0">Probe</span><span className="w-[90px] shrink-0 text-right">Evidence</span></div>
          <ul aria-label="Observations">
            {ids.map((id) => {
              const observation = evidence?.observations.find((entry) => entry.id === id);
              return (
                <li key={id} className="flex items-center gap-4 border-t border-[#e5e5e5] px-3.5 py-2.5 text-[13px]">
                  <Mono className="min-w-0 flex-1 break-all text-xs">{id.replace(`${stringValue(instructions.probeId) ?? ""}.`, "") || id}</Mono>
                  <span className={`w-[160px] shrink-0 truncate text-xs ${secondaryText}`}>{observation?.probe ? <Mono>{observation.probe.id}@{observation.probe.version}</Mono> : "—"}</span>
                  <span className={`w-[90px] shrink-0 text-right text-xs ${observation ? (observation.stamped ? secondaryText : "text-[#854d0e]") : "text-[#854d0e]"}`}>{observation ? (observation.stamped ? "Stamped" : "Hand-written") : "Missing"}</span>
                </li>
              );
            })}
          </ul>
        </div></div>
      ) : <p className={`text-[13px] ${secondaryText}`}>No evidence was attached.</p>}
    </section>
  );
}

function ProbeRerun({ rule }: { rule: TraceRule }) {
  const instructions = instructionsOf(rule);
  const call = stringValue(instructions.call);
  const steps = stringValue(instructions.steps);
  if (!call && !steps) return null;
  return (
    <section aria-label="Re-run locally" className="flex min-w-0 flex-1 flex-col gap-2.5">
      <SectionTitle>Re-run locally</SectionTitle>
      {call && <CodeBlock code={call.replace(/\{ (.+) \}/, "{\n  $1\n}")} label="probe call" />}
      {steps && <p className={`text-[13px] leading-[19px] ${secondaryText}`}>{steps}</p>}
    </section>
  );
}

function JudgeEvidence({ rule }: { rule: TraceRule }) {
  const criterion = stringValue(instructionsOf(rule).criterion);
  const texts = judgeTexts(rule);
  const judge = latestEvent(rule, "verdict")?.judge;
  return (
    <div className="flex flex-col gap-8 lg:flex-row lg:items-start">
      <section aria-label="What Clef checks" className="flex min-w-0 flex-1 flex-col gap-2.5">
        <SectionTitle aside={judge ? <>Clef chose {judge.choice} at {judge.confidence.toFixed(2)} (threshold {judge.threshold.toFixed(2)}) · <Mono>{judge.model}</Mono></> : undefined}>What Clef checks</SectionTitle>
        <p className={`border-l-2 border-[#e5e5e5] py-0.5 pl-3.5 text-[13px] leading-5 ${secondaryText}`}>{criterion ?? rule.summary}</p>
      </section>
      {texts.length > 0 && (
        <section aria-label="Required text" className="flex w-full shrink-0 flex-col gap-2.5 lg:w-[280px]">
          <SectionTitle>Required text</SectionTitle>
          <ul className="overflow-hidden rounded-lg border border-[#e5e5e5]">
            {texts.map((text) => (
              <li key={text.id} className={`flex items-center justify-between gap-3 border-t border-[#e5e5e5] px-3 py-2.5 first:border-t-0 ${text.state === "missing" ? "bg-[#fef3c7] text-[#854d0e]" : ""}`}>
                <Mono className="break-all text-xs">{text.id}</Mono>
                <span className={`text-xs ${text.state === "missing" ? "font-semibold" : secondaryText}`}>{text.state === "missing" ? "Missing" : text.state === "captured" ? "Captured" : "Not submitted"}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function LintCheck({ rule }: { rule: TraceRule }) {
  const instructions = instructionsOf(rule);
  const command = stringValue(instructions.command);
  return (
    <section aria-label="How it's checked" className="flex flex-col gap-2.5">
      <SectionTitle aside={[stringValue(instructions.tool), stringList(instructions.rule).join(", ")].filter(Boolean).join(" · ")}>Run locally</SectionTitle>
      {command ? <CodeBlock code={command} label="lint command" /> : <p className={`text-[13px] ${secondaryText}`}>No command was recorded.</p>}
      {stringValue(instructions.check) && <p className={`text-[13px] leading-[19px] ${secondaryText}`}>{stringValue(instructions.check)}</p>}
    </section>
  );
}

function AgentCheck({ rule }: { rule: TraceRule }) {
  const instructions = instructionsOf(rule);
  return (
    <section aria-label="How it's checked" className="flex flex-col gap-2.5">
      <SectionTitle aside={stringValue(instructions.note)}>What the agent checks</SectionTitle>
      <p className={`border-l-2 border-[#e5e5e5] py-0.5 pl-3.5 text-[13px] leading-5 ${secondaryText}`}>{stringValue(instructions.check) ?? rule.summary}</p>
    </section>
  );
}

function WhyItApplied({ trace, rule }: { trace: UiRuleTrace; rule: TraceRule }) {
  const chips = triggers(rule);
  const file = trace.screen?.file?.split("/").at(-1);
  return (
    <section aria-label="Why it applied" className="flex min-w-0 flex-col gap-2.5 lg:w-[250px] lg:shrink-0">
      <SectionTitle>Why it applied</SectionTitle>
      <ul aria-label={`Why ${rule.ruleId} was recommended`} className="flex flex-wrap gap-2">
        {chips.map((chip, index) => (
          <li key={index} className="flex h-7 items-center gap-1.5 rounded-md border border-[#e5e5e5] px-2.5 text-[13px]">
            <span className="font-medium">{chip.label}</span>
            {chip.lines.length ? <Mono className={`text-[11px] ${secondaryText}`}>{chip.lines.map((line) => `:${line}`).join(" ")}</Mono> : chip.detail ? <span className={`text-xs ${secondaryText}`}>{chip.detail}</span> : null}
          </li>
        ))}
      </ul>
      <p className={`text-xs leading-[17px] ${secondaryText}`}>{[file && chips.some((chip) => chip.lines.length) ? `in ${file}` : "", setName(rule), rule.revisionId ? `rev ${rule.revisionId.slice(0, 8)}` : ""].filter(Boolean).join(" · ")}</p>
    </section>
  );
}

/** Instruction fields the sections above do not already show, kept one click away. */
function MoreInstructions({ rule }: { rule: TraceRule }) {
  const shown = new Set(["call", "steps", "observations", "criterion", "requiredText", "requiredImages", "command", "tool", "rule", "check", "note", "probeId", "canonical", "files"]);
  const rest = Object.entries(instructionsOf(rule)).filter(([key]) => !shown.has(key));
  if (!rest.length) return null;
  return (
    <details className="group text-[13px]">
      <summary className={`cursor-pointer select-none ${secondaryText} hover:text-[#171717]`}>All instructions sent to the agent ({rest.length} more)</summary>
      <dl className="mt-2 flex flex-col gap-1 rounded-lg border border-[#e5e5e5] p-3">
        {rest.map(([key, value]) => <div key={key} className="flex min-w-0 flex-wrap gap-x-2"><dt className={secondaryText}>{key}</dt><dd className="bugspray-next-mono min-w-0 break-all text-xs">{typeof value === "string" ? value : JSON.stringify(value)}</dd></div>)}
      </dl>
    </details>
  );
}

const eventTitles: Record<UiRuleTraceEvent["kind"], string> = { recommended: "Recommended", evidence: "Evidence submitted", verdict: "Verdict", delegated: "Delegated" };

function History({ trace, rule }: { trace: UiRuleTrace; rule: TraceRule }) {
  const events = sortedEvents(rule);
  if (!events.length) return <p className={`border-t border-[#e5e5e5] pt-4 text-xs ${secondaryText}`}>No events recorded yet.</p>;
  const sameMinute = events.every((event) => event.at.slice(0, 16) === events[0].at.slice(0, 16));
  const changed = events.find((event) => "revisionId" in event && event.revisionId !== rule.revisionId) as Extract<UiRuleTraceEvent, { revisionId: string | null }> | undefined;
  return (
    <div className="flex flex-col gap-2 border-t border-[#e5e5e5] pt-4 text-xs">
      <ol aria-label={`History for ${rule.ruleId}`} className={`flex flex-wrap items-center gap-x-2.5 gap-y-1 ${secondaryText}`}>
        <li className="font-medium text-[#171717]">History</li>
        {events.map((event, index) => {
          const label = event.kind === "verdict" ? `Verdict: ${statusShortLabels[event.verdict]}${event.reportedBy === "agent" ? " (reported by the agent)" : ""}` : event.kind === "delegated" ? `Delegated (${event.tier})` : event.kind === "evidence" && event.missing?.length ? "Evidence submitted (partial)" : eventTitles[event.kind];
          const tone = event.kind === "verdict" ? `font-semibold ${statusColors[event.verdict].text}` : "";
          return (
            <li key={index} data-event={event.kind} className="flex items-center gap-2.5">
              {index > 0 && <ArrowRight aria-hidden="true" className="h-3 w-3" />}
              <span className={tone}>{label}</span>
              {!sameMinute && <span>· <TraceTime at={event.at} /></span>}
            </li>
          );
        })}
        {sameMinute && <li className="ml-auto">all at {formatDateTime(events[0].at)} by review_ui</li>}
      </ol>
      {changed && <p className="text-[#854d0e]">Graded against revision <Mono>{changed.revisionId ?? "unknown"}</Mono>, not {rule.revisionId ?? "the recorded one"}; the rule was edited in between.</p>}
    </div>
  );
}

function LintBatchDetail({ rules, onSelect }: { rules: TraceRule[]; onSelect: (key: string) => void }) {
  const batches = lintBatches(rules);
  const [all, setAll] = useState(false);
  const sorted = [...rules].sort((a, b) => a.priority.localeCompare(b.priority));
  const priorities = [...new Set(sorted.map((rule) => rule.priority))].map((value) => `${sorted.filter((rule) => rule.priority === value).length} ${value}`).join(" · ");
  return (
    <article aria-labelledby="lint-batch-heading" className="flex flex-col gap-6">
      <div className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill status="delegated" />
          <Pill>Lint</Pill>
          <span className={`pl-1 text-xs ${secondaryText}`}>Handed back by review_ui · Bugspray records the rule, the agent runs it</span>
        </div>
        <h2 id="lint-batch-heading" className="text-xl font-semibold leading-[27px] tracking-[-0.015em]">Run {batches.length} {batches.length === 1 ? "command" : "commands"} to cover {rules.length} lint rules</h2>
      </div>
      <div className="grid gap-3 lg:grid-cols-2">
        {batches.map((batch) => (
          <section key={batch.command} aria-label={batch.tool} className="flex min-w-0 flex-col gap-3 rounded-lg border border-[#e5e5e5] p-3.5">
            <h3 className="text-[13px] font-semibold">{batch.tool} <span className={`font-normal ${secondaryText}`}>· {batch.rules.length} {batch.rules.length === 1 ? "rule" : "rules"}</span></h3>
            {batch.command ? <CodeBlock code={batch.command} label={`${batch.tool} command`} /> : <p className={`text-[13px] ${secondaryText}`}>No command was recorded.</p>}
            {batch.linterRules.length > 0 && (
              <p className={`text-xs leading-[17px] ${secondaryText}`}>Passes when these report nothing: <Mono className="text-[#171717]">{batch.linterRules.slice(0, 3).join(", ")}</Mono>{batch.linterRules.length > 3 ? ` +${batch.linterRules.length - 3}` : ""}</p>
            )}
          </section>
        ))}
      </div>
      <section aria-label="Rules covered" className="flex flex-col gap-2.5">
        <SectionTitle aside={`Sorted by priority · ${priorities}`}>Rules covered</SectionTitle>
        <ul className="border-t border-[#e5e5e5]">
          {(all ? sorted : sorted.slice(0, 5)).map((rule) => (
            <li key={rule.key} className="border-b border-[#e5e5e5]">
              <button type="button" onClick={() => onSelect(rule.key)} className="flex w-full items-center gap-4 py-2 text-left text-[13px] hover:bg-[#fafafa]">
                <span className={`bugspray-next-mono w-[26px] shrink-0 text-[11px] font-medium ${rule.priority === "P2" || rule.priority === "P3" ? secondaryText : ""}`}>{rule.priority}</span>
                <span className="min-w-0 flex-1">{rule.summary}</span>
                <Mono className={`hidden w-[240px] shrink-0 truncate text-xs sm:block ${secondaryText}`}>{stringList(instructionsOf(rule).rule).join(", ")}</Mono>
              </button>
            </li>
          ))}
        </ul>
        {sorted.length > 5 && <button type="button" onClick={() => setAll(!all)} className={`self-start text-xs ${secondaryText} hover:text-[#171717]`}>{all ? "Show fewer" : `Show all ${sorted.length}`}</button>}
      </section>
    </article>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Change tab
 * -------------------------------------------------------------------------------------------- */

function outcomeSummary(rules: TraceRule[]) {
  const counts = statusCounts(rules);
  const parts = statusOrder.filter((status) => counts[status]).map((status) => ({ status, text: `${counts[status]} ${statusShortLabels[status].toLowerCase()}${status === "fail" ? "ed" : ""}` }));
  return parts.map((part, index) => <span key={part.status}>{index > 0 && " · "}<span className={part.status === "fail" ? "font-semibold text-[#b91c1c]" : ""}>{part.text}</span></span>);
}

function ChangeTab({ trace, rules }: { trace: UiRuleTrace; rules: TraceRule[] }) {
  const files = splitChangedFiles(trace);
  const stats = componentStats(trace, rules);
  const used = stats.filter((stat) => stat.rules.length);
  const unused = stats.filter((stat) => !stat.rules.length);
  const reasons = [...rules.reduce((tally, rule) => tally.set(selectionReason(rule), (tally.get(selectionReason(rule)) ?? 0) + 1), new Map<string, number>())];
  const order = ["Matched an app map region", "Matched a component", "Matched a surface only", "Matched the file path", "Matched a style change", "Apply to every change", "Requested by ID"];
  reasons.sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
  const detections = trace.change.detections?.length ?? 0;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-10 px-7 py-6 lg:flex-row lg:overflow-y-auto">
      <aside aria-label="Change facts" className="flex w-full shrink-0 flex-col gap-7 lg:w-[300px]">
        <section className="flex flex-col gap-2.5">
          <SectionTitle>Changed files</SectionTitle>
          <ul className="flex flex-col gap-2">
            {files.ui.map((file) => {
              const slash = file.lastIndexOf("/");
              return (
                <li key={file} className="flex items-center gap-2.5 rounded-lg border border-[#e5e5e5] px-3 py-2.5">
                  <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#2563eb]" />
                  <span className="flex min-w-0 flex-col gap-0.5"><Mono className="break-all text-xs font-medium">{file.slice(slash + 1)}</Mono>{slash > 0 && <Mono className={`break-all text-[11px] ${secondaryText}`}>{file.slice(0, slash + 1)}</Mono>}</span>
                </li>
              );
            })}
            {!files.ui.length && <li className={`text-[13px] ${secondaryText}`}>None recorded</li>}
          </ul>
          {files.other.length > 0 && <p className={`text-xs leading-[17px] ${secondaryText}`}>{files.other.length} more with no UI detected: {files.other.map((file, index) => <span key={file}>{index > 0 && ", "}<Mono>{file}</Mono></span>)}</p>}
        </section>
        <section className="flex flex-col gap-2.5">
          <SectionTitle>Surfaces</SectionTitle>
          {trace.change.surfaces?.length ? <ul className="flex flex-wrap gap-1.5">{trace.change.surfaces.map((surface) => <li key={surface} className="rounded-md bg-[#f0f0f0] px-2.5 py-1 text-[13px]">{surface}</li>)}</ul> : <p className={`text-[13px] ${secondaryText}`}>None detected</p>}
        </section>
        <section aria-label="App map regions" className="flex flex-col gap-2.5">
          <SectionTitle>App map regions</SectionTitle>
          {!trace.change.appMap ? <p className={`text-xs leading-[17px] ${secondaryText}`}>No app map was read, so rules that attach to regions were kept as if they had none.</p>
            : trace.change.targets?.length ? (
              <ul className="flex flex-col gap-2">
                {trace.change.targets.map((target) => (
                  <li key={`${target.region}#${target.mode?.id ?? ""}`} className="flex flex-col gap-0.5 rounded-lg border border-[#e5e5e5] px-3 py-2.5 text-[13px]">
                    <span className="font-medium">{target.name} <span className={`font-normal ${secondaryText}`}>· {target.kind}</span></span>
                    {target.mode && <span className={`text-xs ${secondaryText}`}>Mode: {target.mode.name}</span>}
                    <span className={`text-xs ${secondaryText}`}>{Object.entries(target.facts).map(([key, value]) => `${key} ${value}`).join(" · ") || "No facts"}</span>
                    {target.via && <span className={`text-xs ${secondaryText}`}>Reached through {target.via.name}</span>}
                  </li>
                ))}
              </ul>
            ) : <p className={`text-xs leading-[17px] ${secondaryText}`}>The app map covers none of the changed files.</p>}
        </section>
        <section className="flex flex-col gap-3">
          <SectionTitle>How the {rules.length} rules were chosen</SectionTitle>
          <dl className="flex flex-col gap-2 text-[13px]">
            {reasons.map(([reason, count]) => <div key={reason} className="flex justify-between gap-4"><dt>{reason}</dt><dd className="bugspray-next-mono text-xs">{count}</dd></div>)}
          </dl>
        </section>
        <div className="flex justify-between border-t border-[#e5e5e5] pt-3.5 text-[13px]"><span className={secondaryText}>Style change</span><span>{trace.change.styleChanged ? "Yes, a stylesheet changed" : "No"}</span></div>
      </aside>
      <section aria-label="Components detected" className="flex min-w-0 flex-1 flex-col gap-2.5">
        {trace.change.contextGaps?.length ? (
          <div className="pb-4">
            <Callout tone="warning" title={`${trace.change.contextGaps.length} ${trace.change.contextGaps.length === 1 ? "component has" : "components have"} no owner in the app map`}>
              <ul className="flex flex-col gap-1">
                {trace.change.contextGaps.map((gap) => (
                  <li key={`${gap.component}@${gap.file}:${gap.line}`}><span className="font-medium">{gap.component}</span> at <Mono>{gap.file.split("/").at(-1)}:{gap.line}</Mono>. {gap.missing}{gap.likelyOwner ? ` Likely owner: ${gap.likelyOwner}.` : ""}</li>
                ))}
              </ul>
            </Callout>
          </div>
        ) : null}
        <SectionTitle aside={stats.length ? "Sorted by rules triggered" : undefined}>Components detected <span className={`font-normal ${secondaryText}`}>· {stats.length} {stats.length === 1 ? "component" : "components"}, {detections} {detections === 1 ? "detection" : "detections"}</span></SectionTitle>
        {stats.length ? (
          <div className="overflow-x-auto">
            <table aria-label="Components detected" className="w-full min-w-[640px] border-collapse text-[13px]">
              <thead>
                <tr className={`border-b border-[#e5e5e5] text-left text-[11px] font-medium uppercase tracking-[0.04em] ${secondaryText}`}>
                  <th scope="col" className="w-[170px] py-2 pr-4 font-medium">Component</th>
                  <th scope="col" className="py-2 pr-4 font-medium">Used at{trace.screen?.file ? ` · ${trace.screen.file.split("/").at(-1)}` : ""}</th>
                  <th scope="col" className="w-[50px] py-2 pr-4 text-right font-medium">Rules</th>
                  <th scope="col" className="w-[260px] py-2 font-medium">Outcome</th>
                </tr>
              </thead>
              <tbody>
                {used.map((stat) => (
                  <tr key={stat.name} className="border-b border-[#e5e5e5]">
                    <th scope="row" className="py-2.5 pr-4 text-left font-medium">{stat.name}</th>
                    <td className="py-2.5 pr-4">
                      <span className="flex flex-wrap items-center gap-1">
                        {stat.importLines.map((line) => <Mono key={`i${line}`} className={`rounded bg-[#f0f0f0] px-1.5 py-0.5 text-[11px] ${secondaryText}`}>import :{line}</Mono>)}
                        {stat.usageLines.map((line) => <Mono key={line} className="rounded bg-[#f0f0f0] px-1.5 py-0.5 text-[11px]">:{line}</Mono>)}
                        {stat.surfaces.map((surface) => <span key={surface} className={`px-1 text-xs ${secondaryText}`}>+ {surface} surface</span>)}
                      </span>
                    </td>
                    <td className="bugspray-next-mono py-2.5 pr-4 text-right text-xs">{stat.rules.length}</td>
                    <td className={`py-2.5 text-xs ${secondaryText}`}>{outcomeSummary(stat.rules)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className={`text-[13px] ${secondaryText}`}>No components were detected in this change.</p>}
        {unused.length > 0 && <p className={`pt-1 text-xs leading-[18px] ${secondaryText}`}>{unused.length} {unused.length === 1 ? "component" : "components"} triggered no rules: {unused.map((stat) => stat.name).join(", ")}</p>}
      </section>
    </div>
  );
}

/* ----------------------------------------------------------------------------------------------
 * Skipped tab and "Why not?"
 * -------------------------------------------------------------------------------------------- */

function SkippedTab({ trace, skipped, why, onChoose }: { trace: UiRuleTrace; skipped: TraceRule[]; why: string; onChoose: (key: string) => void }) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  // Search covers every considered rule, so "why did this apply?" works here too.
  const pool = needle ? trace.rules.filter((rule) => rule.ruleId.toLowerCase().includes(needle) || rule.summary.toLowerCase().includes(needle)) : skipped;
  const groups = [...pool.reduce((map, rule) => {
    const reason = isSkippedRule(rule) ? skipReason(rule) : "Recommended";
    return map.set(reason, [...(map.get(reason) ?? []), rule]);
  }, new Map<string, TraceRule[]>())].sort((a, b) => b[1].length - a[1].length);
  const rule = trace.rules.find((candidate) => candidate.key === why) ?? (!why ? groups[0]?.[1][0] : undefined);
  const searchId = useId();
  return (
    <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
      <div className="flex max-h-[45vh] min-h-0 shrink-0 flex-col border-b border-[#e5e5e5] lg:max-h-none lg:w-[400px] lg:border-b-0 lg:border-r">
        <div className="flex shrink-0 flex-col gap-1.5 border-b border-[#e5e5e5] pb-3.5 pl-7 pr-4 pt-4">
          <SearchField id={searchId} aria-label="Search considered rules" placeholder={`Why didn’t a rule apply? Search all ${trace.rules.length}…`} value={query} onChange={(event) => setQuery(event.target.value)} />
          <p className={`text-xs leading-[17px] ${secondaryText}`}>{skipped.length ? `${skipped.length} ${skipped.length === 1 ? "rule was" : "rules were"} considered and skipped because ${skipped.length === 1 ? "its" : "their"} conditions didn’t match this change.` : "Every considered rule was recommended."}</p>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto pb-4 pt-1">
          {!groups.length && <p className={`px-7 py-4 text-[13px] ${secondaryText}`}>{needle ? `No considered rule matches “${query.trim()}”.` : "No rules were skipped."}</p>}
          {groups.map(([reason, members], index) => (
            <section key={reason} aria-label={reason}>
              <ListGroupHeading label={reason} count={members.length} first={!index} />
              <ul>
                {members.map((member) => {
                  const { namespace, name } = splitRuleId(member.ruleId);
                  return (
                    <li key={member.key}>
                      <ListRow ruleKey={member.key} label={isSkippedRule(member) ? `Why not ${member.ruleId} from ${setName(member)}?` : `Why ${member.ruleId} from ${setName(member)} applied`} status={isSkippedRule(member) ? "delegated" : ruleStatus(member)} title={name}
                        meta={[namespace, isSkippedRule(member) ? skipNeed(member) : outcomeLabels[member.explanation.outcome].toLowerCase()].filter(Boolean).join(" · ")}
                        selected={member.key === rule?.key} onClick={() => onChoose(member.key)} />
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      </div>
      <section aria-label="Why not?" className="flex min-w-0 flex-1 flex-col gap-6 px-5 py-6 [overflow-wrap:anywhere] lg:overflow-y-auto lg:px-8">
        {why && !rule ? <Callout tone="warning" title="This trace did not consider that rule."><p><Mono>{why}</Mono> is not among its {trace.rules.length} rules.</p></Callout>
          : rule ? <Explanation key={rule.key} trace={trace} rule={rule} onChoose={onChoose} />
          : <p className={`text-[13px] ${secondaryText}`}>Every considered rule was recommended. Search above to see why any rule applied.</p>}
      </section>
    </div>
  );
}

const conditionLabels: Record<ConditionCheck["kind"], string> = { global: "Everywhere", component: "Component", surface: "Surface", path: "File", css: "Styles", region: "Region" };
const missLabels: Record<ConditionCheck["kind"], string> = { global: "Not matched", component: "Not rendered", surface: "Not present", path: "No file matched", css: "No style change", region: "Region not touched" };

function Explanation({ trace, rule, onChoose }: { trace: UiRuleTrace; rule: TraceRule; onChoose: (key: string) => void }) {
  const loaded = useLoad((signal) => orMissing(traceApi.explain(trace.id, rule.ruleId, traceSetKey(rule), signal)), [trace.id, rule.key]);
  if (loaded.data === null) return <Callout tone="warning" title="No explanation was recorded for this rule."><p>The trace no longer has a row for {rule.ruleId} in {setName(rule)}.</p></Callout>;
  if (loaded.error) return <Callout tone="critical" title="The explanation could not be loaded." actions={<AcornButton onClick={loaded.retry}>Retry</AcornButton>}><p>{loaded.error}</p></Callout>;
  const data = loaded.data;
  if (!data) return <acorn-skeleton role="status" aria-label="Loading explanation" style={{ inlineSize: "100%", blockSize: "160px" }}></acorn-skeleton>;
  const { explanation } = data;
  const skipped = explanation.outcome === "no_match" || explanation.outcome === "duplicate";
  const hiddenBy = explanation.hiddenBy;
  const winner = hiddenBy ? ruleRevisionPath(trace.project, { ...data.rule, ruleSet: hiddenBy.ruleSet, revisionId: hiddenBy.revisionId }) : null;
  const rulePath = ruleRevisionPath(trace.project, data.rule);
  const matched = explanation.conditions.filter((condition) => condition.matched).length;
  return (
    <article role="region" aria-label={`Explanation for ${data.rule.ruleId}`} className="flex flex-col gap-6">
      <div className="flex flex-col gap-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="inline-flex h-[22px] items-center rounded-lg bg-[#f0f0f0] px-2 text-xs font-semibold text-[#6b6b6b]">{skipped ? `Skipped · ${outcomeLabels[explanation.outcome].toLowerCase()}` : outcomeLabels[explanation.outcome]}</span>
          <Pill>{kindLabel(data.rule.enforcement)}</Pill>
          <span className={`bugspray-next-mono break-all pl-1 text-xs ${secondaryText}`}>{data.rule.ruleId} · {setName(data.rule)}</span>
        </div>
        <h2 tabIndex={-1} className="max-w-[720px] text-xl font-semibold leading-[27px] tracking-[-0.015em] outline-none">{data.rule.summary}</h2>
        <RuleMeaning text={data.rule.ruleExplanation} />
      </div>
      <div className="flex flex-col gap-1.5 rounded-lg bg-[#f4f4f5] px-[18px] py-4">
        <span className={`text-[11px] font-semibold uppercase tracking-[0.06em] ${secondaryText}`}>{skipped ? "Why it didn’t apply" : "Why it applied"}</span>
        <p className="text-[15px] leading-[22px]">{skipped ? skipSentence(rule, trace) : explanation.summary}</p>
      </div>
      {hiddenBy && (
        <Callout tone="warning" title={`Hidden by ${hiddenBy.ruleSet?.name ?? "an earlier set"}${hiddenBy.revisionId ? ` revision ${hiddenBy.revisionId}` : ""}.`}
          actions={winner ? <acorn-button variant="secondary" size="sm"><Link to={winner}>Open the winning rule</Link></acorn-button> : undefined}>
          <p>A rule with the same ID in a set earlier in precedence order was used instead.</p>
        </Callout>
      )}
      {explanation.outcome === "explicit" ? <p className="text-[13px]">Requested by ID in review_ui, so its conditions were not checked.</p>
        : explanation.outcome === "duplicate" && !explanation.conditions.length ? <p className="text-[13px]">Its conditions were not checked because the earlier rule took its place.</p>
        : explanation.conditions.length ? (
          <section className="flex flex-col gap-2.5">
            <SectionTitle aside={`${matched} of ${explanation.conditions.length} matched`}>Conditions checked{skipped && <span className={`font-normal ${secondaryText}`}> · {matched ? "every kind must match" : "any one would match"}</span>}</SectionTitle>
            <ul aria-label="Conditions checked" className="overflow-hidden rounded-lg border border-[#e5e5e5]">
              {explanation.conditions.map((condition, index) => (
                <li key={index} className="flex flex-col gap-1 border-t border-[#e5e5e5] px-3.5 py-3 text-[13px] first:border-t-0">
                  <span className="flex items-center gap-4">
                    <span className={`w-[90px] shrink-0 ${secondaryText}`}>{conditionLabels[condition.kind]}</span>
                    <span className="min-w-0 flex-1 break-all font-medium">{condition.value}</span>
                    <span className={`shrink-0 text-xs ${condition.matched ? "font-medium text-[#166534]" : secondaryText}`}>{condition.matched ? "Matched" : missLabels[condition.kind]}</span>
                  </span>
                  {condition.matched && condition.evidence.length > 0 && <ul aria-label={`Evidence for ${condition.value}`} className="pl-[106px]">{condition.evidence.map((entry, item) => <li key={item} className={`bugspray-next-mono break-all text-xs ${secondaryText}`}>{entry.text}</li>)}</ul>}
                  {!condition.matched && condition.checked && !(condition.kind === "component" && trace.change.components?.length) && <p className={`pl-[106px] text-xs ${secondaryText}`}>{condition.checked}</p>}
                </li>
              ))}
            </ul>
          </section>
        ) : <p className="text-[13px]">It has no conditions, so it applies to every change.</p>}
      {skipped && (trace.change.components?.length ?? 0) > 0 && explanation.conditions.some((condition) => condition.kind === "component") && (
        <section className="flex flex-col gap-2.5">
          <SectionTitle>What the change renders <span className={`font-normal ${secondaryText}`}>· {trace.change.components!.length} components</span></SectionTitle>
          <ul className="flex flex-wrap gap-1.5">{trace.change.components!.map((component) => <li key={component} className="rounded-md bg-[#f0f0f0] px-2 py-[3px] text-xs">{component}</li>)}</ul>
        </section>
      )}
      {data.others.length > 0 && <OtherSets trace={trace} ruleId={data.rule.ruleId} others={data.others} onChoose={onChoose} />}
      {rulePath && (
        <p className={`flex flex-wrap items-center gap-2 border-t border-[#e5e5e5] pt-4 text-xs ${secondaryText}`}>
          <span>{skipped ? "Think this should have applied?" : "Want to change when it applies?"}</span>
          <Link to={rulePath} className="inline-flex items-center gap-1 font-medium text-[#171717] hover:underline">Open rule conditions in Design rules<ArrowRight aria-hidden="true" className="h-3 w-3" /></Link>
        </p>
      )}
    </article>
  );
}

/** The same rule ID in other sets this trace considered, e.g. a duplicate hidden by an earlier set. */
function OtherSets({ trace, ruleId, others, onChoose }: { trace: UiRuleTrace; ruleId: string; others: RuleTraceExplanation["others"]; onChoose: (key: string) => void }) {
  return (
    <section className="flex flex-col gap-2.5">
      <SectionTitle>Same rule ID elsewhere in this trace</SectionTitle>
      <ul className="flex flex-col gap-1.5 text-[13px]">
        {others.map((other) => {
          const name = other.ruleSet?.name ?? other.key;
          const explainable = trace.rules.some((candidate) => candidate.key === other.key);
          return (
            <li key={other.key} className="flex flex-wrap items-center gap-2">
              <span>{name}</span>
              <Pill>{outcomeLabels[other.outcome]}</Pill>
              {explainable && <AcornButton variant="ghost" label={`Explain ${ruleId} from ${name}`} onClick={() => onChoose(other.key)}>Explain</AcornButton>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
