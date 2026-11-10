import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import type { CursorFixRun, CursorFixSettingsResponse, CursorModel } from "../../../shared/cursor-fixes";
import { api, errorMessage } from "../api";
import { applyWhileActive, createActionGate } from "../request-guards";
import { Badge, Button, Card, Input, MenuSelect } from "./ui";

const endpoint = "/api/cursor-fixes";

export function CursorFixesCard() {
  const [data, setData] = useState<CursorFixSettingsResponse | null>(null);
  const [saved, setSaved] = useState("");
  const [models, setModels] = useState<CursorModel[]>([]);
  const [runs, setRuns] = useState<CursorFixRun[]>([]);
  const [error, setError] = useState(""), [modelError, setModelError] = useState("");
  const [runError, setRunError] = useState(""), [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(""), [loadingRuns, setLoadingRuns] = useState(true);
  const gate = useRef(createActionGate()).current;
  const runRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void api<CursorFixSettingsResponse>(`${endpoint}/settings`, { signal: controller.signal }).then(value => {
      applyWhileActive(controller.signal, () => { setData(value); setSaved(JSON.stringify(value.settings)); });
    }).catch(err => { if (!controller.signal.aborted) setError(errorMessage(err)); });
    void api<{ items: CursorModel[] }>(`${endpoint}/models`, { signal: controller.signal })
      .then(value => applyWhileActive(controller.signal, () => setModels(value.items)))
      .catch(err => { if (!controller.signal.aborted) setModelError(errorMessage(err)); });
    void refreshRuns();
    return () => { controller.abort(); runRequest.current?.abort(); };
  }, []);

  async function refreshRuns() {
    runRequest.current?.abort();
    const controller = new AbortController(); runRequest.current = controller;
    setLoadingRuns(true);
    try {
      const value = await api<{ items: CursorFixRun[] }>(`${endpoint}/runs`, { signal: controller.signal });
      applyWhileActive(controller.signal, () => { setRuns(value.items); setRunError(""); });
    } catch (err) { if (!controller.signal.aborted) setRunError(errorMessage(err)); }
    finally { applyWhileActive(controller.signal, () => setLoadingRuns(false)); }
  }

  async function performAction(id: string, operation: () => Promise<void>) {
    if (!gate.start()) return;
    setBusy(id); setNotice("");
    try { await operation(); setError(""); }
    catch (err) { setError(errorMessage(err)); }
    finally { setBusy(""); gate.finish(); }
  }

  async function save() {
    if (!data) return;
    await performAction("save", async () => {
      const value = await api<CursorFixSettingsResponse>(`${endpoint}/settings`, { method: "PUT", body: JSON.stringify(data.settings) });
      setData(value); setSaved(JSON.stringify(value.settings)); setNotice("Cursor settings saved.");
    });
  }

  async function cancel(run: CursorFixRun) {
    await performAction(run.id, async () => {
      runRequest.current?.abort();
      await api(`${endpoint}/runs/${encodeURIComponent(run.id)}/cancel`, { method: "POST" });
      setNotice("Run cancelled. The finding is still available for review.");
      await refreshRuns();
    });
  }

  const settings = data?.settings;
  const selectedModel = models.find(model => model.id === settings?.model.id);
  const patch = (value: Partial<NonNullable<typeof settings>>) => {
    if (data) { setData({ ...data, settings: { ...data.settings, ...value } }); setNotice(""); }
  };

  return <Card className="space-y-5 p-5" id="cursor-fixes">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div><h2 className="text-base font-semibold text-slate-950">Cursor Cloud fixes</h2>
        <p className="mt-1 text-sm leading-6 text-slate-600">Choose how Slack’s Fix button runs. Changes apply to new fixes in this workspace.</p></div>
      {data && <Badge>{data.available ? settings?.enabled ? "Enabled" : "Paused" : "Not configured"}</Badge>}
    </div>
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    {notice && <p role="status" className="text-sm text-emerald-700">{notice}</p>}
    {!data ? !error && <p role="status">Loading Cursor settings…</p> : settings && <>
      {!data.available && <p className="text-sm text-slate-600">Ask a workspace operator to configure the Cursor API key. Keys stay on the server.</p>}
      {!data.canManage && <p className="text-sm text-slate-600">Workspace admins can change these settings and cancel runs.</p>}
      <fieldset disabled={!data.canManage || Boolean(busy)} className="space-y-4 disabled:opacity-70">
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={settings.enabled} disabled={!data.available && !settings.enabled}
          onChange={event => patch({ enabled: event.target.checked })} />Enable new Cursor fixes</label>
        <p className="text-sm text-slate-500">Turning this off pauses new launches. Existing runs continue until cancelled. Automatic PR checks and repro jobs use their own settings.</p>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="space-y-2 text-sm">Repository<Input aria-label="Cursor repository" value={settings.repository} placeholder="https://github.com/your-org/your-repo" onChange={event => patch({ repository: event.target.value })} /></label>
          <label className="space-y-2 text-sm">Base branch<Input aria-label="Cursor base branch" value={settings.branch} onChange={event => patch({ branch: event.target.value })} /></label>
          <label className="space-y-2 text-sm">Model<MenuSelect aria-label="Cursor model" value={settings.model.id} disabled={!models.length}
            options={[...(!selectedModel ? [{ value: settings.model.id, label: settings.model.id }] : []), ...models.map(model => ({ value: model.id, label: model.displayName }))]}
            onValueChange={id => {
              const model = models.find(item => item.id === id)!;
              const defaults = model.variants?.find(variant => variant.isDefault)?.params || [];
              patch({ model: { id, params: (model.parameters || []).map(parameter => ({ id: parameter.id,
                value: settings.model.params.find(param => param.id === parameter.id && parameter.values.some(option => option.value === param.value))?.value
                  || defaults.find(param => param.id === parameter.id)?.value || parameter.values[0].value })) } });
            }} /></label>
          {selectedModel?.parameters?.map(parameter => <label key={parameter.id} className="space-y-2 text-sm">{parameter.displayName || parameter.id}
            <MenuSelect aria-label={`Cursor ${parameter.displayName || parameter.id}`} value={settings.model.params.find(param => param.id === parameter.id)?.value || ""}
              options={[{ value: "", label: "Model default" }, ...parameter.values.map(option => ({ value: option.value, label: option.displayName || option.value }))]}
              onValueChange={value => patch({ model: { ...settings.model, params: [...settings.model.params.filter(param => param.id !== parameter.id), ...(value ? [{ id: parameter.id, value }] : [])] } })} />
          </label>)}
        </div>
        {modelError && <p role="alert" className="text-sm text-amber-800">Model options unavailable: {modelError} You can still pause new fixes or save other settings.</p>}
        {data.canManage && <Button onClick={() => void save()} disabled={Boolean(busy) || JSON.stringify(settings) === saved}>{busy === "save" ? "Saving…" : "Save Cursor settings"}</Button>}
      </fieldset>
    </>}
    <div className="space-y-3 border-t border-slate-200 pt-5">
      <div className="flex items-center justify-between gap-3"><h3 className="font-semibold">Recent fix runs</h3><Button variant="ghost" disabled={loadingRuns || Boolean(busy)} onClick={() => void refreshRuns()}>Refresh runs</Button></div>
      <p className="text-sm text-slate-500">Latest 30 runs started by Bugspray. Status updates automatically as background processing checks Cursor.</p>
      {runError && <p role="alert" className="text-sm text-red-700">{runError}</p>}
      {loadingRuns && <p role="status" className="text-sm">Loading runs…</p>}
      {!loadingRuns && !runError && !runs.length && <p className="text-sm text-slate-500">No Cursor fixes yet. Use Fix on a finding in Slack to start one.</p>}
      <ul className="divide-y divide-slate-200">{runs.map(run => <li key={run.id} className="space-y-2 py-3 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2"><Link className="font-medium underline" to={`/findings/${run.findingNumber}`}>{run.title}</Link><Badge>{run.status}</Badge></div>
        <p className="break-words text-slate-500">{run.configuration ? `${run.configuration.model.id} · ${run.configuration.repository} · ${run.configuration.branch}` : "Started before configuration history was recorded"}</p>
        {run.configuration && <p className="text-slate-500">{run.configuration.model.params.map(param => `${param.id}: ${param.value}`).join(" · ")}</p>}
        <p className="text-slate-500">{run.requestedBy} · {new Date(run.createdAt).toLocaleString("en-US", { timeZone: "America/New_York", timeZoneName: "short" })}</p>
        <div className="flex flex-wrap items-center gap-3">{run.agentUrl && <a href={run.agentUrl} target="_blank" rel="noopener noreferrer" className="underline">Open in Cursor</a>}{run.prUrl && <a href={run.prUrl} target="_blank" rel="noopener noreferrer" className="underline">Open PR</a>}
          {data?.canManage && run.canCancel && <Button variant="secondary" disabled={Boolean(busy)} onClick={() => void cancel(run)}>{busy === run.id ? "Cancelling…" : "Cancel run"}</Button>}</div>
      </li>)}</ul>
    </div>
  </Card>;
}
