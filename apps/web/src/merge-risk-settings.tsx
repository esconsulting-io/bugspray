import { useEffect, useId, useState } from "react";
import { Check, GitPullRequestArrow, Plus } from "lucide-react";
import {
  AI_REVIEW_LINKS,
  AI_REVIEW_MODES,
  DEFAULT_MERGE_RISK_THRESHOLD,
  MERGE_RISK_MODES,
  defaultMergeRiskSettings,
  type AiReviewLink,
  type AiReviewMode,
  mergeRiskIssues,
  mergeRiskRepositorySchema,
  mergeRiskSettingsSchema,
  type MergeRiskMode,
  type MergeRiskRepositorySettings,
  type MergeRiskSettings,
  type MergeRiskSettingsList,
  type MergeRiskSettingsUpdate
} from "../../shared/merge-risk-settings.js";
import { api, errorMessage } from "./api";
import { Badge, Button, Card, CardDescription, CardHeader, CardTitle, Input, MenuSelect, Skeleton, TextArea, Toggle } from "./components/ui";

export const mergeRiskModeOptions: ReadonlyArray<{ value: MergeRiskMode; label: string; description: string }> = [
  { value: "off", label: "Off", description: "Bugspray does not post the merge risk check." },
  { value: "shadow", label: "Shadow", description: "Post the check for information only. It never blocks or merges." },
  { value: "enforce", label: "Enforce", description: "Auto-merges a pull request that passes every gate. Needs the GitHub App granted Contents: write; until then it reports that and merges nothing." }
];

export const aiReviewModeOptions: ReadonlyArray<{ value: AiReviewMode; label: string; description: string }> = [
  { value: "off", label: "Off", description: "No model review." },
  { value: "shadow", label: "Shadow", description: "Post a “Bugspray / AI review” check on every pull request and show its risk signals on the merge risk check without counting them. It never affects merging." },
  { value: "on", label: "On", description: "Post the same check, and apply the link below." }
];

export const aiReviewLinkOptions: ReadonlyArray<{ value: AiReviewLink; label: string; description: string }> = [
  { value: "independent", label: "Independent", description: "The review never changes the merge risk score." },
  { value: "block_on_critical", label: "Block on critical", description: "In enforce mode with the review on, a critical finding lifts the score above the threshold so a human decides." },
  { value: "score_signals", label: "Score risk signals", description: "Block on critical, and the review's risk signals (auth, data, payments, deploy, contract, concurrency changes the path rules missed) raise the merge risk score. They can only raise it." }
];

export type MergeRiskDraft = {
  mode: MergeRiskMode;
  threshold: string;
  teamKeys: string;
  useDefaultAreaRules: boolean;
  areaRulesJson: string;
  aiMode: AiReviewMode;
  aiLink: AiReviewLink;
  aiSmallModel: string;
  aiLargeModel: string;
};

export function mergeRiskDraft(settings: MergeRiskSettings): MergeRiskDraft {
  return {
    mode: settings.mode,
    threshold: String(settings.threshold),
    teamKeys: settings.allowedLinearTeamKeys.join(", "),
    useDefaultAreaRules: settings.areaRules === null,
    areaRulesJson: JSON.stringify(settings.areaRules ?? [], null, 2),
    aiMode: settings.aiReview.mode,
    aiLink: settings.aiReview.link,
    aiSmallModel: settings.aiReview.smallModel ?? "",
    aiLargeModel: settings.aiReview.largeModel ?? ""
  };
}

/** The PUT body for a draft, or a message naming the first field to fix. Mirrors the server's validation. */
export function mergeRiskUpdate(draft: MergeRiskDraft, expectedVersion: number): { body: MergeRiskSettingsUpdate } | { error: string } {
  let areaRules: unknown = null;
  if (!draft.useDefaultAreaRules) {
    try { areaRules = JSON.parse(draft.areaRulesJson); }
    catch { return { error: "Area rules must be valid JSON: an array of { id, pattern, impact, floor?, reason }." }; }
  }
  const candidate = {
    mode: draft.mode,
    threshold: draft.threshold.trim() === "" ? Number.NaN : Number(draft.threshold),
    allowedLinearTeamKeys: draft.teamKeys.split(/[\s,]+/).filter(Boolean),
    areaRules,
    aiReview: {
      mode: draft.aiMode,
      link: draft.aiLink,
      ...(draft.aiSmallModel.trim() ? { smallModel: draft.aiSmallModel.trim() } : {}),
      ...(draft.aiLargeModel.trim() ? { largeModel: draft.aiLargeModel.trim() } : {})
    }
  };
  const parsed = mergeRiskSettingsSchema.safeParse(candidate);
  if (!parsed.success) return { error: mergeRiskIssues(parsed.error) };
  return { body: { ...parsed.data, expectedVersion } };
}

function draftsEqual(left: MergeRiskDraft, right: MergeRiskDraft) {
  return left.mode === right.mode && left.threshold === right.threshold && left.teamKeys === right.teamKeys &&
    left.useDefaultAreaRules === right.useDefaultAreaRules && (left.useDefaultAreaRules || left.areaRulesJson === right.areaRulesJson) &&
    left.aiMode === right.aiMode && left.aiLink === right.aiLink && left.aiSmallModel === right.aiSmallModel && left.aiLargeModel === right.aiLargeModel;
}

function blankRepository(repository: string): MergeRiskRepositorySettings {
  return {
    repository,
    settings: defaultMergeRiskSettings(),
    source: "default", version: 0, updatedAt: null, updatedBy: null, gated: false
  };
}

function repositoryPath(repository: string) {
  return `/api/merge-risk-settings/${repository.split("/").map(encodeURIComponent).join("/")}`;
}

export function MergeRiskRepositoryForm({ initial, canManage }: { initial: MergeRiskRepositorySettings; canManage: boolean }) {
  const uid = useId();
  const [current, setCurrent] = useState(initial);
  const [draft, setDraft] = useState(() => mergeRiskDraft(initial.settings));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const dirty = !draftsEqual(draft, mergeRiskDraft(current.settings)) || current.version === 0;
  const editable = canManage && !busy;
  const slug = current.repository.replace(/[^a-z0-9]+/g, "-");
  const edit = (patch: Partial<MergeRiskDraft>) => { setDraft({ ...draft, ...patch }); setSaved(false); };

  async function save() {
    const update = mergeRiskUpdate(draft, current.version);
    if ("error" in update) { setError(update.error); return; }
    setBusy(true); setError("");
    try {
      const next = await api<MergeRiskRepositorySettings>(repositoryPath(current.repository), { method: "PUT", body: JSON.stringify(update.body) });
      setCurrent(next); setDraft(mergeRiskDraft(next.settings)); setSaved(true);
    } catch (err) {
      setError(errorMessage(err));
    } finally { setBusy(false); }
  }

  async function reload() {
    setBusy(true); setError("");
    try {
      const next = await api<MergeRiskRepositorySettings>(repositoryPath(current.repository));
      setCurrent(next); setDraft(mergeRiskDraft(next.settings)); setSaved(false);
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  }

  const mode = mergeRiskModeOptions.find(option => option.value === draft.mode);
  const aiMode = aiReviewModeOptions.find(option => option.value === draft.aiMode);
  const aiLink = aiReviewLinkOptions.find(option => option.value === draft.aiLink);
  return (
    <section className="space-y-4 border-t border-slate-200 pt-5" data-testid={`merge-risk-repository-${slug}`} aria-labelledby={`${uid}-title`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={`${uid}-title`} className="flex items-center gap-2 text-sm font-semibold text-slate-950">
          <GitPullRequestArrow aria-hidden="true" className="h-4 w-4 text-slate-500" /> {current.repository}
        </h3>
        <div className="flex flex-wrap gap-2">
          {!current.gated && <Badge className="border-amber-200 bg-amber-50 text-amber-800">Not gated</Badge>}
          <Badge className={current.source === "saved" ? "border-emerald-200 bg-emerald-50 text-emerald-700" : "border-slate-200 bg-slate-50 text-slate-600"}>
            {current.source === "saved" ? `Saved · v${current.version}` : current.version ? `Unreadable · v${current.version}` : "Defaults"}
          </Badge>
        </div>
      </div>
      <div className="grid gap-4 sm:grid-cols-[12rem_10rem_minmax(0,1fr)]">
        <div className="space-y-2">
          <span id={`${uid}-mode-label`} className="block text-sm font-medium text-slate-700">Mode</span>
          <MenuSelect
            data-testid="merge-risk-mode"
            aria-label={`Merge risk mode for ${current.repository}`}
            className="w-full"
            value={draft.mode}
            disabled={!editable}
            options={mergeRiskModeOptions.map(({ value, label }) => ({ value, label }))}
            onValueChange={value => edit({ mode: MERGE_RISK_MODES.find(candidate => candidate === value) ?? draft.mode })}
          />
          <span className="block text-xs leading-5 text-slate-500">{mode?.description}</span>
        </div>
        <label className="block space-y-2" htmlFor={`${uid}-threshold`}>
          <span className="block text-sm font-medium text-slate-700">Threshold</span>
          <Input id={`${uid}-threshold`} data-testid="merge-risk-threshold" className="w-full" type="number" inputMode="numeric"
            min="0" max="100" step="1" value={draft.threshold} disabled={!editable}
            aria-describedby={`${uid}-threshold-hint`} onChange={event => edit({ threshold: event.target.value })} />
          <span id={`${uid}-threshold-hint`} className="block text-xs leading-5 text-slate-500">
            Scores 0–100; a score above the threshold needs a human. {DEFAULT_MERGE_RISK_THRESHOLD} is provisional until the backtest tunes it.
          </span>
        </label>
        <label className="block space-y-2" htmlFor={`${uid}-teams`}>
          <span className="block text-sm font-medium text-slate-700">Allowed Linear team keys</span>
          <Input id={`${uid}-teams`} data-testid="merge-risk-team-keys" className="w-full" placeholder="Any team" value={draft.teamKeys}
            disabled={!editable} maxLength={240} aria-describedby={`${uid}-teams-hint`} onChange={event => edit({ teamKeys: event.target.value })} />
          <span id={`${uid}-teams-hint`} className="block text-xs leading-5 text-slate-500">Comma-separated, such as ES, OPS. Leave empty to accept a ticket from any team.</span>
        </label>
      </div>
      <div className="space-y-2">
        <Toggle data-testid="merge-risk-default-area-rules" className="grid w-fit" label="Use default area rules"
          description="The score engine's built-in rules for which paths raise risk."
          checked={draft.useDefaultAreaRules} disabled={!editable}
          onCheckedChange={checked => edit({ useDefaultAreaRules: checked })} />
        {!draft.useDefaultAreaRules && (
          <label className="block space-y-2" htmlFor={`${uid}-rules`}>
            <span className="block text-sm font-medium text-slate-700">Area rules (JSON)</span>
            <TextArea id={`${uid}-rules`} data-testid="merge-risk-area-rules" className="w-full font-mono text-xs" rows={8} spellCheck={false}
              value={draft.areaRulesJson} disabled={!editable} aria-describedby={`${uid}-rules-hint`}
              onChange={event => edit({ areaRulesJson: event.target.value })} />
            <span id={`${uid}-rules-hint`} className="block text-xs leading-5 text-slate-500">
              An array of {"{ id, pattern, impact, floor?, reason }"}. pattern is a regular expression matched against repository-relative paths; impact and floor are 0–100.
            </span>
          </label>
        )}
      </div>
      <div className="grid gap-4 sm:grid-cols-[12rem_12rem_minmax(0,1fr)_minmax(0,1fr)]" data-testid="ai-review-settings">
        <div className="space-y-2">
          <span className="block text-sm font-medium text-slate-700">AI review</span>
          <MenuSelect
            data-testid="ai-review-mode"
            aria-label={`AI review mode for ${current.repository}`}
            className="w-full"
            value={draft.aiMode}
            disabled={!editable}
            options={aiReviewModeOptions.map(({ value, label }) => ({ value, label }))}
            onValueChange={value => edit({ aiMode: AI_REVIEW_MODES.find(candidate => candidate === value) ?? draft.aiMode })}
          />
          <span className="block text-xs leading-5 text-slate-500">{aiMode?.description}</span>
        </div>
        <div className="space-y-2">
          <span className="block text-sm font-medium text-slate-700">Link to merge risk</span>
          <MenuSelect
            data-testid="ai-review-link"
            aria-label={`AI review link for ${current.repository}`}
            className="w-full"
            value={draft.aiLink}
            disabled={!editable}
            options={aiReviewLinkOptions.map(({ value, label }) => ({ value, label }))}
            onValueChange={value => edit({ aiLink: AI_REVIEW_LINKS.find(candidate => candidate === value) ?? draft.aiLink })}
          />
          <span className="block text-xs leading-5 text-slate-500">{aiLink?.description}</span>
        </div>
        <label className="block space-y-2" htmlFor={`${uid}-ai-small`}>
          <span className="block text-sm font-medium text-slate-700">Small-diff model</span>
          <Input id={`${uid}-ai-small`} data-testid="ai-review-small-model" className="w-full font-mono text-xs" placeholder="Default"
            value={draft.aiSmallModel} disabled={!editable} maxLength={120} onChange={event => edit({ aiSmallModel: event.target.value })} />
        </label>
        <label className="block space-y-2" htmlFor={`${uid}-ai-large`}>
          <span className="block text-sm font-medium text-slate-700">Large or sensitive-diff model</span>
          <Input id={`${uid}-ai-large`} data-testid="ai-review-large-model" className="w-full font-mono text-xs" placeholder="Default"
            value={draft.aiLargeModel} disabled={!editable} maxLength={120} onChange={event => edit({ aiLargeModel: event.target.value })} />
        </label>
      </div>
      {error && (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">
          <span>{error}</span>
          <Button type="button" variant="ghost" disabled={busy} onClick={reload}>Reload current settings</Button>
        </div>
      )}
      {canManage && (
        <div className="flex items-center gap-3">
          <Button type="button" data-testid="merge-risk-save" disabled={busy || !dirty} onClick={save}>
            {busy ? "Saving…" : `Save ${current.repository}`}
          </Button>
          {saved && <span role="status" className="inline-flex items-center gap-1 text-sm text-emerald-700"><Check aria-hidden="true" className="h-4 w-4" /> Saved</span>}
          {current.updatedAt && !saved && <span className="text-xs text-slate-500">Last changed by {current.updatedBy} · {new Date(current.updatedAt).toLocaleString()}</span>}
        </div>
      )}
    </section>
  );
}

export function MergeRiskSettingsCard() {
  const uid = useId();
  const [data, setData] = useState<MergeRiskSettingsList | null>(null);
  const [error, setError] = useState("");
  const [added, setAdded] = useState<MergeRiskRepositorySettings[]>([]);
  const [newRepository, setNewRepository] = useState("");
  const [addError, setAddError] = useState("");

  useEffect(() => {
    void api<MergeRiskSettingsList>("/api/merge-risk-settings").then(setData).catch(err => setError(errorMessage(err)));
  }, []);

  function addRepository() {
    const parsed = mergeRiskRepositorySchema.safeParse(newRepository.trim());
    if (!parsed.success) { setAddError("Use a GitHub repository full name such as owner/name."); return; }
    if ([...(data?.repositories ?? []), ...added].some(repository => repository.repository === parsed.data)) {
      setAddError(`${parsed.data} is already listed.`); return;
    }
    setAdded([...added, blankRepository(parsed.data)]); setNewRepository(""); setAddError("");
  }

  const repositories = [...(data?.repositories ?? []), ...added];
  return (
    <Card className="space-y-4 p-5" data-testid="merge-risk-settings">
      <CardHeader className="p-0">
        <CardTitle>Merge risk</CardTitle>
        <CardDescription className="mt-1 text-sm leading-6 text-slate-600">
          Bugspray scores each pull request from 0 to 100 and posts a “Bugspray / merge risk” check. Settings apply per repository, and every change is recorded in the audit log.
        </CardDescription>
      </CardHeader>
      {error ? <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</div>
        : !data ? <Skeleton className="h-40" />
        : <>
          {!data.canManage && <p className="text-sm text-slate-600">Only a workspace administrator can change merge risk settings.</p>}
          {!repositories.length && <p className="text-sm text-slate-600">No gated repositories yet. Connect GitHub and select a repository, or add one below.</p>}
          {repositories.map(repository => <MergeRiskRepositoryForm key={repository.repository} initial={repository} canManage={data.canManage} />)}
          {data.canManage && (
            <div className="space-y-2 border-t border-slate-200 pt-5">
              <label className="block text-sm font-medium text-slate-700" htmlFor={`${uid}-add`}>Add a repository</label>
              <div className="flex flex-wrap gap-2">
                <Input id={`${uid}-add`} data-testid="merge-risk-add-repository" className="w-72 max-w-full" placeholder="owner/name" value={newRepository}
                  aria-invalid={Boolean(addError)} aria-describedby={addError ? `${uid}-add-error` : undefined}
                  onChange={event => { setNewRepository(event.target.value); setAddError(""); }}
                  onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); addRepository(); } }} />
                <Button type="button" variant="secondary" onClick={addRepository}><Plus aria-hidden="true" className="h-4 w-4" /> Add repository</Button>
              </div>
              {addError && <p id={`${uid}-add-error`} role="alert" className="text-sm text-red-700">{addError}</p>}
            </div>
          )}
        </>}
    </Card>
  );
}
