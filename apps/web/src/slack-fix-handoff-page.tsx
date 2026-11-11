import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { buildAgentHandoff } from "./agent-handoff";
import { api, errorMessage } from "./api";
import { slackFixLabels, type SlackFixSettings } from "../../shared/slack-fix";
import { Button, Card } from "./components/ui";

type Handoff = { action: SlackFixSettings["action"]; title: string; findingNumber: number; handoff: ReturnType<typeof buildAgentHandoff> };

export function SlackFixHandoffPage() {
  const { id } = useParams();
  const request = useRef<AbortController | null>(null);
  const [data, setData] = useState<Handoff | null>(null), [error, setError] = useState(""), [copied, setCopied] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    setData(null); setError(""); setCopied(false);
    void api<Handoff>(`/api/slack-fix/handoff/${encodeURIComponent(id || "")}`, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setData(value); })
      .catch(err => { if (!controller.signal.aborted) setError(errorMessage(err)); });
    return () => controller.abort();
  }, [id]);
  async function copy() {
    if (!data) return;
    const signal = request.current!.signal;
    try { await navigator.clipboard.writeText(data.handoff.prompt); if (!signal.aborted) { setCopied(true); setError(""); } }
    catch (err) { if (!signal.aborted) setError(errorMessage(err)); }
  }
  const href = data && ({ "codex-local": data.handoff.codexUrl, "cursor-local": data.handoff.cursorUrl, "claude-local": data.handoff.claudeCodeUrl } as Record<string, string>)[data.action];
  return <Card className="mx-auto max-w-2xl space-y-4 p-5">
    <h1 className="text-xl font-semibold">{data?.title || "Finding fix"}</h1>
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    {!data && !error && <p role="status">Loading handoff…</p>}
    {data && <>
      <div className="flex flex-wrap items-center gap-3">{href && <Button onClick={() => { window.location.href = href; }}>{slackFixLabels[data.action]}</Button>}
        <Button variant={href ? "secondary" : "primary"} onClick={() => void copy()}>{copied ? "Copied" : "Copy prompt"}</Button>
        <Link to={`/findings/${data.findingNumber}`} className="text-sm underline">Open finding</Link></div>
      <pre className="whitespace-pre-wrap break-words rounded-md bg-slate-50 p-4 text-sm">{data.handoff.prompt}</pre>
      {copied && <p role="status" className="text-sm text-emerald-700">Prompt copied.</p>}
    </>}
  </Card>;
}
