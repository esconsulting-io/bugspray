import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { automaticCheckCategoryLabels, explainAutomaticCheckCode, type AutomaticCheckExplanation } from "@shared/automatic-check-explanations";
import { api, errorMessage } from "./api";
import { Badge, Card, CardContent, CardHeader, CardTitle, EmptyState, Metric, Skeleton } from "./components/ui";
import { formatDateTime } from "./format";
import { SuiteOutcome } from "./pr-suite-report";

export type AutomaticCheck = {
  pullRequestNumber: number; candidate: string; repository: string; state: string; reason: string | null; createdAt: string; updatedAt: string; requestId: string | null;
  attempt: { status: string; blockers: string[]; suites: { suiteId: string; status: string }[]; runUrl: string | null; deliveryStatus: string } | null;
  attemptError: string | null;
};

const progress: Record<string, string> = {
  waiting_plan: "Choosing which registered suites to run for this commit.",
  waiting_preview: "Waiting for this commit's PR preview and PR Build Check to be ready.",
  dispatching: "Starting the registered suite run.",
  collecting: "The suites are running; Bugspray is waiting for their results."
};
const verdicts: Record<string, { label: string; tone: string }> = {
  passed: { label: "Passed", tone: "border-emerald-200 bg-emerald-50 text-emerald-800" },
  failed: { label: "Failed", tone: "border-red-200 bg-red-50 text-red-800" },
  blocked: { label: "Failed", tone: "border-red-200 bg-red-50 text-red-800" },
  superseded: { label: "Replaced", tone: "border-slate-200 bg-slate-50 text-slate-700" }
};

/** What the page leads with: the verdict in plain language, never a bare code. */
export function automaticCheckHeadline(check: AutomaticCheck): AutomaticCheckExplanation | { code: null; title: string; happened: string; next: string; category: null } {
  if (check.state === "passed") return { code: null, category: null, title: "All registered suites passed", happened: "Every registered suite ran against this exact commit's preview and passed with nothing skipped.", next: "Nothing to do." };
  if (check.state === "superseded") return { code: null, category: null, title: "A newer commit replaced this one", happened: "This commit is no longer the PR head, or the policy changed, so its check stopped.", next: "Open the check on the newest commit." };
  if (progress[check.state]) return { code: null, category: null, title: "Still running", happened: progress[check.state], next: "Nothing to do yet. This page and the GitHub check update when it finishes." };
  return explainAutomaticCheckCode(check.reason || (check.attempt ? `attempt_${check.attempt.status}` : "unexpected_error"));
}

export function AutomaticCheckReport({ check }: { check: AutomaticCheck }) {
  const headline = automaticCheckHeadline(check), verdict = verdicts[check.state] ?? { label: "Running", tone: "border-amber-200 bg-amber-50 text-amber-800" };
  const prUrl = `https://github.com/${check.repository}/pull/${check.pullRequestNumber}`;
  const blockers = [...new Set(check.attempt?.blockers ?? [])];
  return <div className="space-y-4" data-testid="automatic-check">
    <Card>
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle>{check.repository} #{check.pullRequestNumber} · registered suites</CardTitle>
        <Badge className={verdict.tone}>{verdict.label}</Badge>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <div className="space-y-2" data-testid="automatic-check-headline">
          <h2 className="text-lg font-semibold text-slate-900">{headline.title}</h2>
          {headline.category && <p className={headline.category === "your_pr" ? "font-medium text-red-700" : "font-medium text-slate-700"}>{automaticCheckCategoryLabels[headline.category]}</p>}
          <p className="text-slate-700">{headline.happened}</p>
          <p><strong>What to do:</strong> {headline.next}</p>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Metric label="Commit" value={check.candidate.slice(0, 7)} />
          <Metric label="First seen" value={formatDateTime(check.createdAt)} />
          <Metric label="Last update" value={formatDateTime(check.updatedAt)} />
          <Metric label="Suite run" value={check.attempt?.deliveryStatus?.replaceAll("_", " ") ?? "not started"} />
        </div>
        <div className="flex flex-wrap gap-3">
          <a className="text-blue-700 hover:underline" href={prUrl} target="_blank" rel="noreferrer">Pull request</a>
          <a className="text-blue-700 hover:underline" href={`${prUrl}/checks`} target="_blank" rel="noreferrer">GitHub checks</a>
          {check.attempt?.runUrl && <a className="text-blue-700 hover:underline" href={check.attempt.runUrl} target="_blank" rel="noreferrer">Suite run logs</a>}
        </div>
      </CardContent>
    </Card>
    {check.attempt && check.attempt.suites.length > 0 && <Card>
      <CardHeader><CardTitle>Suite results</CardTitle></CardHeader>
      <CardContent><ul className="divide-y divide-slate-100 text-sm">{check.attempt.suites.map(s =>
        <li className="flex items-center justify-between py-2" key={s.suiteId}><span className="font-mono">{s.suiteId}</span><SuiteOutcome status={s.status} /></li>)}</ul></CardContent>
    </Card>}
    {blockers.length > 0 && <Card>
      <CardHeader><CardTitle>Why the result was not accepted</CardTitle></CardHeader>
      <CardContent><ul className="space-y-3 text-sm">{blockers.map(code => { const b = explainAutomaticCheckCode(code); return <li key={code}>
        <p className="font-medium text-slate-900">{b.title}</p><p className="text-slate-700">{b.happened}</p><p className="font-mono text-xs text-slate-500">{code}</p>
      </li>; })}</ul></CardContent>
    </Card>}
    <details className="rounded-md border border-slate-200 p-3 text-sm"><summary className="cursor-pointer font-medium text-slate-700">Technical details</summary>
      <dl className="mt-3 grid gap-x-4 gap-y-1 break-all sm:grid-cols-[10rem_1fr]">
        <dt className="text-slate-500">State</dt><dd className="font-mono">{check.state}</dd>
        <dt className="text-slate-500">Cause code</dt><dd className="font-mono">{check.reason ?? "none"}</dd>
        <dt className="text-slate-500">Commit</dt><dd className="font-mono">{check.candidate}</dd>
        <dt className="text-slate-500">Request</dt><dd className="font-mono">{check.requestId ?? "none"}</dd>
        {check.attemptError && <><dt className="text-slate-500">Report read error</dt><dd className="font-mono">{check.attemptError}</dd></>}
      </dl>
    </details>
  </div>;
}

export function AutomaticCheckPage() {
  const { pr = "", candidate = "" } = useParams();
  const [check, setCheck] = useState<AutomaticCheck | null>(null), [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController(); setCheck(null); setError("");
    void api<AutomaticCheck>(`/api/automatic-checks/${encodeURIComponent(pr)}/${encodeURIComponent(candidate)}`, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setCheck(value); })
      .catch((err: unknown) => { if (!controller.signal.aborted) setError(errorMessage(err)); });
    return () => controller.abort();
  }, [pr, candidate]);
  if (error) return <EmptyState>{error}</EmptyState>;
  return check ? <AutomaticCheckReport check={check} /> : <Skeleton className="h-64 w-full" />;
}
