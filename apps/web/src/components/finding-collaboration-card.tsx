import type { FormEvent } from "react";
import { useState } from "react";
import type { FindingActivity, FindingStatus, TenantMember } from "@shared/types";
import { MessageSquareText } from "lucide-react";
import { statusLabel as findingStatusLabel } from "../finding-status";
import { Button, Card, CardContent, CardHeader, CardTitle, EmptyState } from "./ui";

function statusLabel(value: string | null) {
  return value ? findingStatusLabel(value as FindingStatus) : "Unassigned";
}

export function findingActivityDescription(activity: FindingActivity) {
  if (activity.kind === "comment") return null;
  if (activity.kind === "status_changed") {
    return `changed status from ${statusLabel(activity.fromValue)} to ${statusLabel(activity.toValue)}`;
  }
  if (!activity.toValue) return `unassigned ${activity.fromValue || "the finding"}`;
  if (!activity.fromValue) return `assigned ${activity.toValue}`;
  return `reassigned from ${activity.fromValue} to ${activity.toValue}`;
}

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
  const assignableMembers = members.filter(({ role }) => role !== "read_only");
  const unavailableAssignee = assigneeEmail &&
    !assignableMembers.some(({ email }) => email.toLowerCase() === assigneeEmail.toLowerCase())
    ? assigneeEmail
    : null;

  async function perform(action: "assign" | "comment", run: () => Promise<void>) {
    setBusy(action);
    setError("");
    try {
      await run();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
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
    <Card data-testid="finding-collaboration-card">
      <CardHeader className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <MessageSquareText className="h-4 w-4 text-slate-500" aria-hidden="true" />
          <CardTitle>Activity</CardTitle>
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
      </CardHeader>
      <CardContent className="space-y-5">
        {canContribute && (
          <form className="space-y-2" onSubmit={(event) => void submitComment(event)}>
            <label htmlFor="finding-comment" className="text-sm font-medium text-slate-900">Add a comment</label>
            <textarea
              id="finding-comment"
              data-testid="finding-comment-input"
              value={comment}
              maxLength={10_000}
              rows={3}
              placeholder="Share an update, question, or decision…"
              className="block w-full resize-y rounded-md border border-slate-200 bg-white px-3 py-2 text-sm leading-6 outline-none placeholder:text-slate-400 focus:border-slate-400 focus:ring-2 focus:ring-slate-200"
              onChange={(event) => setComment(event.target.value)}
            />
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs text-slate-500">{comment.length.toLocaleString()} / 10,000</span>
              <Button data-testid="finding-comment-submit" type="submit" disabled={!comment.trim() || busy !== null}>
                {busy === "comment" ? "Posting…" : "Comment"}
              </Button>
            </div>
          </form>
        )}
        {error && <p role="alert" className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</p>}
        {activity.length === 0 ? <EmptyState>No activity yet.</EmptyState> : (
          <ol className="divide-y divide-slate-100" aria-label="Finding activity">
            {activity.map((item) => {
              const description = findingActivityDescription(item);
              return (
                <li key={item.id} className="py-4 first:pt-0 last:pb-0">
                  <div className="flex items-start gap-3">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-slate-100 text-xs font-semibold uppercase text-slate-600" aria-hidden="true">
                      {item.actorName.slice(0, 2)}
                    </span>
                    <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm">
                        <span className="font-semibold text-slate-950">{item.actorName}</span>
                        {description && <span className="text-slate-600">{description}</span>}
                        <time className="text-xs text-slate-400" dateTime={item.createdAt} title={item.createdAt}>
                          {new Date(item.createdAt).toLocaleString()}
                        </time>
                      </div>
                      {item.body && <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-slate-700">{item.body}</p>}
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </CardContent>
    </Card>
  );
}
