import type { FormEvent, ReactNode } from "react";
import { memo, useRef, useState } from "react";
import type { FindingActivity, FindingActivityKind, TenantMember } from "@shared/types";
import { findingSeverityScoreLabel } from "@shared/severity";
import { ArrowRight, ArrowRightLeft, Gauge, MessageSquareText, UserRoundCheck } from "lucide-react";
import { findingSeverityPresentation } from "../finding-severity";
import { findingStatusPresentation } from "../finding-status";
import { runFormSubmissionOnce, submitFormOnCommandOrControlEnter } from "../form-shortcuts";
import { AFButton, AFCard, AFCardContent, AFCardHeader, AFCardTitle, AFEmpty, AFEmptyDescription, AFPill } from "@useagentflow/ui/react/primitives";
import { cn } from "./class-names";

function severityValuePresentation(value: string | null) {
  const severity = Number(value);
  if (!Number.isFinite(severity) || severity < 1 || severity > 10) {
    return {
      label: value || "Unknown severity",
      className: "border-slate-200 bg-slate-50 text-slate-700"
    };
  }
  const { level, classes } = findingSeverityPresentation(severity);
  return {
    label: `${level} (${findingSeverityScoreLabel(severity)})`,
    className: classes
  };
}

const activityRelativeTimeFormatter = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const activityExactTimeFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const commentUrlPattern = /https?:\/\/[^\s<>"']+/gi;
const trailingCommentUrlPunctuation = /[,.!?;:]+$/;
const commentUrlDelimiterPairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

const activityMarkerMetadata = {
  status_changed: { Icon: ArrowRightLeft, className: "bg-blue-50 text-blue-700" },
  severity_changed: { Icon: Gauge, className: "bg-amber-50 text-amber-700" },
  assignee_changed: { Icon: UserRoundCheck, className: "bg-violet-50 text-violet-700" }
} satisfies Record<Exclude<FindingActivityKind, "comment">, { Icon: typeof ArrowRightLeft; className: string }>;

function trimTrailingCommentUrlPunctuation(candidate: string) {
  let href = candidate.replace(trailingCommentUrlPunctuation, "");

  while (true) {
    const closingDelimiter = href.at(-1);
    if (!closingDelimiter) return href;

    const openingDelimiter = commentUrlDelimiterPairs[closingDelimiter];
    if (!openingDelimiter) return href;

    const openingCount = href.split(openingDelimiter).length - 1;
    const closingCount = href.split(closingDelimiter).length - 1;
    if (closingCount <= openingCount) return href;

    href = href.slice(0, -1).replace(trailingCommentUrlPunctuation, "");
  }
}

export function findingActivityDescription(activity: FindingActivity) {
  if (activity.kind === "comment") return null;
  if (activity.kind === "status_changed") {
    return `changed status from ${findingStatusPresentation(activity.fromValue).label} to ${findingStatusPresentation(activity.toValue).label}`;
  }
  if (activity.kind === "severity_changed") {
    return `changed severity from ${severityValuePresentation(activity.fromValue).label} to ${severityValuePresentation(activity.toValue).label}`;
  }
  if (!activity.toValue) return `unassigned ${activity.fromValue || "the finding"}`;
  if (!activity.fromValue) return `assigned ${activity.toValue}`;
  return `reassigned from ${activity.fromValue} to ${activity.toValue}`;
}

function formatActivityTimestamp(timestamp: number, now: number) {
  const elapsed = timestamp - now;
  const absoluteElapsed = Math.abs(elapsed);
  if (absoluteElapsed < 60_000) return "just now";

  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ["day", 86_400_000],
    ["hour", 3_600_000],
    ["minute", 60_000]
  ];
  const [unit, milliseconds] = units.find(([, size]) => absoluteElapsed >= size) || units.at(-1)!;
  return activityRelativeTimeFormatter.format(Math.round(elapsed / milliseconds), unit);
}

export function formatActivityTime(value: string, now = Date.now()) {
  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp)) return value;
  return formatActivityTimestamp(timestamp, now);
}

function ActivityMarker({ item }: { item: FindingActivity }) {
  if (item.kind === "comment") {
    return (
      <span className="relative z-10 flex h-9 w-9 shrink-0 items-center justify-center rounded-full border-2 border-white bg-slate-900 text-xs font-semibold uppercase text-white shadow-sm" aria-hidden="true">
        {item.actorName.slice(0, 2)}
      </span>
    );
  }

  const { Icon, className } = activityMarkerMetadata[item.kind];
  return (
    <span
      className={cn(
        "relative z-10 flex h-9 w-9 shrink-0 items-center justify-center rounded-full border-2 border-white shadow-sm",
        className
      )}
      aria-hidden="true"
    >
      <Icon className="h-4 w-4" />
    </span>
  );
}

function ActivityValueChange({
  label,
  fromValue,
  toValue,
  fromValueClassName,
  toValueClassName
}: {
  label: string;
  fromValue: string;
  toValue: string;
  fromValueClassName: string;
  toValueClassName: string;
}) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5 text-slate-600">
      <span>{label}</span>
      <AFPill className={fromValueClassName} label={fromValue} />
      <ArrowRight className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
      <AFPill className={toValueClassName} label={toValue} />
    </span>
  );
}

function ActivityAction({ item }: { item: FindingActivity }) {
  if (item.kind === "status_changed") {
    const fromStatus = findingStatusPresentation(item.fromValue);
    const toStatus = findingStatusPresentation(item.toValue);
    return (
      <ActivityValueChange
        label="changed status"
        fromValue={fromStatus.label}
        toValue={toStatus.label}
        fromValueClassName={fromStatus.classes}
        toValueClassName={toStatus.classes}
      />
    );
  }
  if (item.kind === "severity_changed") {
    const fromSeverity = severityValuePresentation(item.fromValue);
    const toSeverity = severityValuePresentation(item.toValue);
    return (
      <ActivityValueChange
        label="changed severity"
        fromValue={fromSeverity.label}
        toValue={toSeverity.label}
        fromValueClassName={fromSeverity.className}
        toValueClassName={toSeverity.className}
      />
    );
  }

  if (!item.toValue) {
    return <span className="text-slate-600">unassigned <span className="font-medium text-slate-800">{item.fromValue || "the finding"}</span></span>;
  }
  if (!item.fromValue) {
    return <span className="text-slate-600">assigned <span className="font-medium text-slate-800">{item.toValue}</span></span>;
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5 text-slate-600">
      <span>reassigned</span>
      <span className="font-medium text-slate-800">{item.fromValue}</span>
      <ArrowRight className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
      <span className="font-medium text-slate-800">{item.toValue}</span>
    </span>
  );
}

function ActivityTime({ value }: { value: string }) {
  const timestamp = Date.parse(value);
  const validTimestamp = !Number.isNaN(timestamp);
  return (
    <time
      className="shrink-0 text-xs text-slate-500"
      dateTime={value}
      title={validTimestamp ? activityExactTimeFormatter.format(timestamp) : value}
    >
      {validTimestamp ? formatActivityTimestamp(timestamp, Date.now()) : value}
    </time>
  );
}

const CommentBody = memo(function CommentBody({ body }: { body: string }) {
  const content: ReactNode[] = [];
  let cursor = 0;

  for (const match of body.matchAll(commentUrlPattern)) {
    const candidate = match[0];
    const href = trimTrailingCommentUrlPunctuation(candidate);
    let isLink = false;
    try {
      const url = new URL(href);
      isLink = ["http:", "https:"].includes(url.protocol) && Boolean(url.hostname);
    } catch {
      // Invalid URL-like text remains an escaped text node below.
    }
    if (!isLink) continue;

    if (match.index > cursor) content.push(body.slice(cursor, match.index));
    content.push(
      <a
        key={`${match.index}-${href}`}
        href={href}
        target="_blank"
        rel="noreferrer noopener"
        className="rounded-sm font-medium text-blue-700 underline decoration-blue-300 underline-offset-2 hover:text-blue-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-1"
      >
        {href}
      </a>
    );
    content.push(candidate.slice(href.length));
    cursor = match.index + candidate.length;
  }

  if (cursor < body.length) content.push(body.slice(cursor));
  return <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-slate-800">{content}</p>;
});

export function FindingCollaborationCard({
  activity,
  members,
  assigneeEmail,
  canContribute,
  onAssign,
  onComment
}: {
  activity: FindingActivity[];
  members: TenantMember[];
  assigneeEmail: string | null;
  canContribute: boolean;
  onAssign: (email: string | null) => Promise<void>;
  onComment: (body: string) => Promise<void>;
}) {
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState<"assign" | "comment" | null>(null);
  const [error, setError] = useState("");
  const operationInFlightRef = useRef(false);
  const assignableMembers = members.filter(({ role }) => role !== "read_only");
  const unavailableAssignee = assigneeEmail &&
    !assignableMembers.some(({ email }) => email.toLowerCase() === assigneeEmail.toLowerCase())
    ? assigneeEmail
    : null;

  async function perform(action: "assign" | "comment", run: () => Promise<void>) {
    await runFormSubmissionOnce(operationInFlightRef, async () => {
      setBusy(action);
      setError("");
      try {
        await run();
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        setBusy(null);
      }
    });
  }

  async function assign(value: string) {
    await perform("assign", () => onAssign(value || null));
  }

  async function submitComment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const body = comment.trim();
    if (!body) return;
    await perform("comment", async () => {
      await onComment(body);
      setComment("");
    });
  }

  return (
    <AFCard data-testid="finding-collaboration-card">
      <AFCardHeader className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <MessageSquareText className="h-4 w-4 text-slate-500" aria-hidden="true" />
          <AFCardTitle>Activity</AFCardTitle>
        </div>
        <label className="flex items-center gap-2 text-sm font-medium text-slate-700">
          <span>Assignee</span>
          <select
            data-testid="finding-assignee-select"
            aria-label="Finding assignee"
            className="h-9 min-w-52 rounded-md border border-slate-200 bg-white px-3 text-sm outline-none focus:border-slate-400 focus:ring-2 focus:ring-slate-200 disabled:cursor-not-allowed disabled:opacity-60"
            value={assigneeEmail || ""}
            disabled={!canContribute || busy !== null}
            onChange={(event) => void assign(event.target.value)}
          >
            <option value="">Unassigned</option>
            {unavailableAssignee && <option value={unavailableAssignee}>{unavailableAssignee} (not assignable)</option>}
            {assignableMembers.map(({ email }) => <option key={email} value={email}>{email}</option>)}
          </select>
        </label>
      </AFCardHeader>
      <AFCardContent className="space-y-5">
        {canContribute && (
          <form className="space-y-2" onSubmit={(event) => void submitComment(event)}>
            <label htmlFor="finding-comment" className="text-sm font-medium text-slate-900">Add a comment</label>
            <textarea
              id="finding-comment"
              data-testid="finding-comment-input"
              value={comment}
              disabled={busy !== null}
              maxLength={10_000}
              rows={3}
              placeholder="Share an update, question, or decision…"
              className="block w-full resize-y rounded-md border border-slate-200 bg-white px-3 py-2 text-sm leading-6 outline-none placeholder:text-slate-400 focus:border-slate-400 focus:ring-2 focus:ring-slate-200"
              onChange={(event) => setComment(event.target.value)}
              onKeyDown={submitFormOnCommandOrControlEnter}
              aria-keyshortcuts="Control+Enter Meta+Enter"
            />
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs text-slate-500">{comment.length.toLocaleString()} / 10,000</span>
              <AFButton data-testid="finding-comment-submit" type="submit" disabled={!comment.trim() || busy !== null} variant="primary">
                {busy === "comment" ? "Posting…" : "Comment"}
              </AFButton>
            </div>
          </form>
        )}
        {error && <p role="alert" className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</p>}
        <section className={cn(canContribute && "border-t border-slate-100 pt-4")} aria-labelledby="finding-activity-history-title">
          <div className="mb-3">
            <h3 id="finding-activity-history-title" className="text-sm font-semibold text-slate-900">Activity history</h3>
          </div>
          {activity.length === 0 ? <AFEmpty><AFEmptyDescription>No activity yet.</AFEmptyDescription></AFEmpty> : (
            <ol
              className="relative space-y-1 before:absolute before:bottom-5 before:left-[17px] before:top-5 before:w-px before:bg-slate-200"
              aria-label="Finding activity"
              data-testid="finding-activity-timeline"
            >
              {activity.map((item) => (
                <li
                  key={item.id}
                  className="relative grid grid-cols-[36px_minmax(0,1fr)] gap-3 py-2"
                  data-activity-kind={item.kind}
                >
                  <ActivityMarker item={item} />
                  {item.kind === "comment" ? (
                    <article className="min-w-0 rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-3 shadow-sm [overflow-wrap:anywhere]">
                      <header className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="text-sm font-semibold text-slate-950">{item.actorName}</span>
                        <span className="text-xs font-medium text-slate-500">commented</span>
                        <span className="ml-auto"><ActivityTime value={item.createdAt} /></span>
                      </header>
                      <CommentBody body={item.body || ""} />
                    </article>
                  ) : (
                    <div
                      className="min-w-0 self-center rounded-md px-1 py-1.5 [overflow-wrap:anywhere]"
                      aria-label={`${item.actorName} ${findingActivityDescription(item)}`}
                    >
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                        <span className="font-semibold text-slate-950">{item.actorName}</span>
                        <ActivityAction item={item} />
                        <span className="sm:ml-auto"><ActivityTime value={item.createdAt} /></span>
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ol>
          )}
        </section>
      </AFCardContent>
    </AFCard>
  );
}
