import { traceSetKey, type RuleOutcome, type RuleTraceExplanation, type TraceRule, type TraceScreen, type UiRuleTrace, type UiRuleTraceList, type UiRuleTraceQuery } from "@shared/ui-rule-traces";
import { ArrowRight } from "lucide-react";
import { Link } from "react-router-dom";
import { api } from "../api";
import { formatDateTime } from "../format";
import { AcornButton, Callout, StatusBadge, Tag, formatRelativeTime, secondaryText, useLoad, type BadgeTone } from "./shared";

/* ----------------------------------------------------------------------------------------------
 * API (contract: apps/shared/ui-rule-traces.ts)
 * -------------------------------------------------------------------------------------------- */

const tracePath = (traceId: string) => `/api/ui-review/traces/${encodeURIComponent(traceId)}`;

export const traceApi = {
  list: (query: UiRuleTraceQuery, signal?: AbortSignal) => {
    const params = new URLSearchParams(Object.entries(query).filter(([, value]) => value !== undefined && value !== "").map(([key, value]) => [key, String(value)]));
    return api<UiRuleTraceList>(`/api/ui-review/traces${params.size ? `?${params}` : ""}`, { signal });
  },
  trace: (traceId: string, signal?: AbortSignal) => api<UiRuleTrace>(tracePath(traceId), { signal }),
  // Rule IDs contain "/", so they are always encoded as a single path segment.
  explain: (traceId: string, ruleId: string, setKey: string, signal?: AbortSignal) =>
    api<RuleTraceExplanation>(`${tracePath(traceId)}/rules/${encodeURIComponent(ruleId)}?${new URLSearchParams({ ruleSet: setKey })}`, { signal })
};

/** The trace detail page, optionally opened on one rule's explanation. */
export function traceDetailPath(traceId: string, why?: string) {
  return `/next/rules/traces/${encodeURIComponent(traceId)}${why ? `?${new URLSearchParams({ why })}` : ""}`;
}

/* ----------------------------------------------------------------------------------------------
 * Presentation shared by the trace pages and the Rules page
 * -------------------------------------------------------------------------------------------- */

export type Verdict = NonNullable<TraceRule["verdict"]>;
const verdicts: Record<Verdict, { label: string; tone: BadgeTone }> = {
  pass: { label: "Pass", tone: "success" },
  fail: { label: "Fail", tone: "danger" },
  unverified: { label: "Unverified", tone: "warning" },
  not_applicable: { label: "Not applicable", tone: "neutral" }
};

export function VerdictBadge({ verdict }: { verdict: Verdict | null }) {
  return verdict ? <StatusBadge tone={verdicts[verdict].tone} label={verdicts[verdict].label} /> : <StatusBadge tone="neutral" label="Not graded" />;
}

export const outcomeLabels: Record<RuleOutcome, string> = { recommended: "Recommended", explicit: "Requested", no_match: "No match", duplicate: "Duplicate" };
export const isSkipped = (outcome: RuleOutcome) => outcome === "no_match" || outcome === "duplicate";
export const OutcomeTag = ({ outcome }: { outcome: RuleOutcome }) => <Tag tone={outcome === "duplicate" ? "warning" : isSkipped(outcome) ? "neutral" : "info"}>{outcomeLabels[outcome]}</Tag>;

export const screenName = (screen: TraceScreen) => screen?.name ?? "Unnamed screen";

/** Relative time with the absolute time on hover and for assistive technology. */
export function TraceTime({ at }: { at: string }) {
  return <time dateTime={at} title={formatDateTime(at)}>{formatRelativeTime(at)}<span className="sr-only"> ({formatDateTime(at)})</span></time>;
}

/* ----------------------------------------------------------------------------------------------
 * Rules page: recent traces that considered one rule
 * -------------------------------------------------------------------------------------------- */

type RecentTrace = { id: string; screen: TraceScreen; createdAt: string; rule: TraceRule | null };

async function loadRecent(ruleId: string, setKey: string, signal: AbortSignal): Promise<RecentTrace[]> {
  const list = await traceApi.list({ rule: ruleId, ruleSet: setKey, limit: 5 }, signal);
  // Treat anything but the contract's list as a failure, so an unexpected reply never breaks the rule page.
  if (!Array.isArray(list?.items)) throw new Error("Rule traces returned an unexpected response.");
  // Summaries carry counts only; each trace's own rule row says how this rule fared.
  return Promise.all(list.items.slice(0, 5).map(async (summary) => {
    const trace = await traceApi.trace(summary.id, signal).catch(() => null);
    const rule = trace?.rules?.find((entry) => entry.ruleId === ruleId && traceSetKey(entry) === setKey) ?? null;
    return { id: summary.id, screen: summary.screen, createdAt: summary.createdAt, rule };
  }));
}

/** The latest traces that considered this rule, each with its outcome and verdict and a link to the explanation. */
export function RecentTraces({ ruleId, setKey }: { ruleId: string; setKey: string }) {
  const recent = useLoad((signal) => loadRecent(ruleId, setKey, signal), [ruleId, setKey]);
  const all = `/next/rules/traces?${new URLSearchParams({ rule: ruleId, ruleSet: setKey })}`;
  return (
    <section aria-labelledby="recent-traces-heading" className="relative flex flex-col gap-3 border-t border-[#e5e5e5] pt-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-1">
          <h2 id="recent-traces-heading" className="text-sm font-medium leading-5">Recent traces</h2>
          <p className={`text-[13px] leading-[18px] ${secondaryText}`}>Screens where select_ui_rules considered this rule, and what review_ui decided.</p>
        </div>
        <acorn-button variant="ghost" size="sm"><Link to={all}>All traces for this rule<ArrowRight aria-hidden="true" className="h-3.5 w-3.5" /></Link></acorn-button>
      </div>
      {recent.error ? (
        <Callout tone="warning" title="Recent traces are unavailable." actions={<AcornButton onClick={recent.retry}>Retry traces</AcornButton>}><p>{recent.error}</p></Callout>
      ) : !recent.data ? (
        <acorn-skeleton role="status" aria-label="Loading recent traces" style={{ inlineSize: "100%", blockSize: "96px" }}></acorn-skeleton>
      ) : !recent.data.length ? (
        <p className={`text-[13px] ${secondaryText}`}>No traces have considered this rule yet.</p>
      ) : (
        <ul aria-label="Recent traces" className="flex flex-col divide-y divide-[#e5e5e5] rounded-lg border border-[#e5e5e5]">
          {recent.data.map((trace) => (
            <li key={trace.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 py-2">
              <span className="flex min-w-0 flex-col">
                <Link to={traceDetailPath(trace.id, trace.rule?.key)} className="truncate text-sm font-medium text-[#171717] hover:underline">{screenName(trace.screen)}</Link>
                <span className={`text-xs ${secondaryText}`}>{trace.screen?.file ? <span className="bugspray-next-mono break-all">{trace.screen.file} · </span> : null}<TraceTime at={trace.createdAt} /></span>
              </span>
              <span className="flex items-center gap-2">
                {trace.rule ? <><OutcomeTag outcome={trace.rule.explanation.outcome} />{!isSkipped(trace.rule.explanation.outcome) && <VerdictBadge verdict={trace.rule.verdict} />}</> : <span className={`text-xs ${secondaryText}`}>Outcome unavailable</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
