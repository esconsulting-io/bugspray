import { useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../api";
import { applyWhileActive, createActionGate } from "../request-guards";
import { slackFixActions, slackFixLabels, type CursorModel, type SlackFixSettings, type SlackFixSettingsResponse } from "../../../shared/slack-fix";
import { Button, Card, Input, MenuSelect, TextArea } from "./ui";

export function SlackFixSettingsCard() {
  const [data, setData] = useState<SlackFixSettingsResponse | null>(null);
  const [models, setModels] = useState<CursorModel[]>([]);
  const [cursorApiKey, setCursorApiKey] = useState(""), [claudeToken, setClaudeToken] = useState("");
  const [error, setError] = useState(""), [modelError, setModelError] = useState(""), [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false), [loadingModels, setLoadingModels] = useState(false);
  const gate = useRef(createActionGate()).current;
  const modelRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void api<SlackFixSettingsResponse>("/api/slack-fix/settings", { signal: controller.signal })
      .then(value => applyWhileActive(controller.signal, () => setData(value)))
      .catch(err => { if (!controller.signal.aborted) setError(errorMessage(err)); });
    return () => { controller.abort(); modelRequest.current?.abort(); };
  }, []);

  useEffect(() => {
    if (data?.cursorConnected) void loadModels();
  }, [data?.cursorConnected]);

  async function loadModels() {
    modelRequest.current?.abort();
    const controller = new AbortController(); modelRequest.current = controller;
    setLoadingModels(true);
    try {
      const response = await api<{ items: CursorModel[] }>("/api/slack-fix/models", {
        method: "POST", body: JSON.stringify(cursorApiKey ? { cursorApiKey } : {}), signal: controller.signal
      });
      applyWhileActive(controller.signal, () => { setModels(response.items); setModelError(""); });
    } catch (err) { if (!controller.signal.aborted) setModelError(errorMessage(err)); }
    finally { applyWhileActive(controller.signal, () => setLoadingModels(false)); }
  }

  async function save() {
    if (!data || !gate.start()) return;
    setBusy(true); setNotice("");
    try {
      const response = await api<SlackFixSettingsResponse>("/api/slack-fix/settings", { method: "PUT", body: JSON.stringify({
        ...data.settings, ...(cursorApiKey ? { cursorApiKey } : {}), ...(claudeToken ? { claudeToken } : {})
      }) });
      setData(response); setCursorApiKey(""); setClaudeToken(""); setError(""); setNotice("Slack Fix settings saved.");
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); gate.finish(); }
  }

  const settings = data?.settings;
  const patch = (value: Partial<SlackFixSettings>) => {
    if (data) { setData({ ...data, settings: { ...data.settings, ...value } }); setNotice(""); }
  };
  const model = models.find(item => item.id === settings?.model.id);
  return <Card id="slack-fix" className="space-y-4 p-5">
    <div><h2 className="text-base font-semibold text-slate-950">Slack Fix button</h2>
      <p className="mt-1 text-sm text-slate-600">Choose what Fix does for this workspace. Owners and admins manage this setting.</p></div>
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    {notice && <p role="status" className="text-sm text-emerald-700">{notice}</p>}
    {!settings ? !error && <p role="status">Loading Slack Fix settings…</p> : <fieldset disabled={busy || !data?.canManage} className="space-y-4">
      <label className="block space-y-2 text-sm">Fix action<MenuSelect aria-label="Slack Fix action" value={settings.action}
        options={slackFixActions.map(value => ({ value, label: slackFixLabels[value] }))} onValueChange={action => patch({ action: action as SlackFixSettings["action"] })} /></label>
      {settings.action === "cursor" && <>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="space-y-2 text-sm">Repository<Input aria-label="Fix repository" value={settings.repository} placeholder="https://github.com/your-org/your-repo" onChange={e => patch({ repository: e.target.value })} /></label>
          <label className="space-y-2 text-sm">Base branch<Input aria-label="Fix base branch" value={settings.branch} onChange={e => patch({ branch: e.target.value })} /></label>
          <label className="space-y-2 text-sm">Cursor API key<Input aria-label="Cursor API key" type="password" autoComplete="new-password" value={cursorApiKey} placeholder={data?.cursorConnected ? "Configured · enter a replacement" : "Enter API key"} onChange={e => {
            modelRequest.current?.abort(); setLoadingModels(false); setModels([]); setModelError(""); setCursorApiKey(e.target.value);
          }} /></label>
          <div className="flex items-end"><Button variant="secondary" disabled={loadingModels || (!cursorApiKey && !data?.cursorConnected)} onClick={() => void loadModels()}>{loadingModels ? "Loading models…" : "Load model options"}</Button></div>
          <label className="space-y-2 text-sm">Model<MenuSelect aria-label="Fix model" value={settings.model.id} disabled={!models.length}
            options={[...(!model ? [{ value: settings.model.id, label: settings.model.id }] : []), ...models.map(item => ({ value: item.id, label: item.displayName }))]}
            onValueChange={id => {
              const selected = models.find(item => item.id === id)!;
              const defaults = selected.variants?.find(variant => variant.isDefault)?.params || [];
              patch({ model: { id, params: (selected.parameters || []).map(parameter => ({ id: parameter.id,
                value: settings.model.params.find(param => param.id === parameter.id && parameter.values.some(value => value.value === param.value))?.value
                  || defaults.find(param => param.id === parameter.id)?.value || parameter.values[0].value })) } });
            }} /></label>
          {model?.parameters?.map(parameter => <label key={parameter.id} className="space-y-2 text-sm">{parameter.displayName || parameter.id}
            <MenuSelect aria-label={`Fix ${parameter.displayName || parameter.id}`} value={settings.model.params.find(param => param.id === parameter.id)?.value || ""}
              options={[{ value: "", label: "Model default" }, ...parameter.values.map(value => ({ value: value.value, label: value.displayName || value.value }))]}
              onValueChange={value => patch({ model: { ...settings.model, params: [...settings.model.params.filter(param => param.id !== parameter.id), ...(value ? [{ id: parameter.id, value }] : [])] } })} />
          </label>)}
        </div>
        {modelError && <p role="alert" className="text-sm text-amber-800">{modelError}</p>}
      </>}
      {settings.action === "claude" && <>
        <label className="block space-y-2 text-sm">Routine fire URL<Input aria-label="Claude routine fire URL" value={settings.claudeRoutineUrl} placeholder="https://api.anthropic.com/v1/claude_code/routines/trig_…/fire" onChange={e => patch({ claudeRoutineUrl: e.target.value })} /></label>
        <label className="block space-y-2 text-sm">Routine token<Input aria-label="Claude routine token" type="password" autoComplete="new-password" value={claudeToken} placeholder={data?.claudeConnected ? "Saved · enter a replacement" : "Enter routine token"} onChange={e => setClaudeToken(e.target.value)} /></label>
        <p className="text-sm text-slate-500">Create an API trigger in Claude Code’s routine settings. Runs use the routine owner’s subscription. Bugspray returns the session link. This provider API is experimental.</p>
      </>}
      {settings.action !== "cursor" && settings.action !== "claude" && <p className="text-sm text-slate-500">Fix sends the person a private link to the finding’s handoff page, where they can {settings.action === "copy-prompt" ? "copy the prompt" : "open their local agent with the prompt"}.</p>}
      <label className="block space-y-2 text-sm">Additional instructions<TextArea aria-label="Fix additional instructions" value={settings.instructions} onChange={e => patch({ instructions: e.target.value })} placeholder="Workspace guidance for fixing and testing findings" /></label>
      <Button disabled={busy} onClick={() => void save()}>{busy ? "Saving…" : "Save Fix settings"}</Button>
    </fieldset>}
  </Card>;
}
