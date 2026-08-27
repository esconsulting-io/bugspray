import { Check, Copy, ExternalLink } from "lucide-react";
import { type MouseEvent, useEffect, useRef, useState } from "react";
import { Button, Card, CardContent, CardHeader, CardTitle } from "./ui";

const mcpClients = ["Codex", "Claude Code", "Cursor", "Gemini CLI", "OpenCode"] as const;
export type McpClient = typeof mcpClients[number];
export type McpAuthentication = "oauth" | "service_token";
type CopyStatus = "idle" | "copied" | "failed";
type ClipboardWriter = Pick<Clipboard, "writeText">;

export function defaultMcpAuthentication(oauthAvailable: boolean): McpAuthentication {
  return oauthAvailable ? "oauth" : "service_token";
}

export async function copyText(content: string, clipboard: ClipboardWriter = navigator.clipboard): Promise<CopyStatus> {
  try {
    await clipboard.writeText(content);
    return "copied";
  } catch {
    return "failed";
  }
}

function useClipboardStatus() {
  const [status, setStatus] = useState<CopyStatus>("idle");
  const copyGeneration = useRef(0);
  const resetTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => {
      copyGeneration.current += 1;
      clearResetTimer();
    };
  }, []);

  function clearResetTimer() {
    if (resetTimer.current === undefined) return;
    window.clearTimeout(resetTimer.current);
    resetTimer.current = undefined;
  }

  async function copy(content: string) {
    const generation = ++copyGeneration.current;
    const nextStatus = await copyText(content);
    if (generation !== copyGeneration.current) return false;

    clearResetTimer();
    setStatus(nextStatus);
    if (nextStatus === "copied") {
      resetTimer.current = window.setTimeout(() => {
        if (generation === copyGeneration.current) setStatus("idle");
        resetTimer.current = undefined;
      }, 2000);
    }
    return nextStatus === "copied";
  }

  function reset() {
    copyGeneration.current += 1;
    clearResetTimer();
    setStatus("idle");
  }

  return { status, copy, reset };
}

export function McpSetupCard({
  oauthAvailable,
  reportMissingFeatures,
  onReportMissingFeaturesChange
}: {
  oauthAvailable: boolean;
  reportMissingFeatures: boolean;
  onReportMissingFeaturesChange: (enabled: boolean) => void;
}) {
  const [client, setClient] = useState<McpClient>("Codex");
  const [authentication, setAuthentication] = useState<McpAuthentication>(() => defaultMcpAuthentication(oauthAvailable));
  const setupClipboard = useClipboardStatus();
  const actionClipboard = useClipboardStatus();
  const endpoint = `${window.location.origin}/mcp`;
  const setup = mcpClientSetup(client, endpoint, authentication);
  const primaryAction = setup.action;

  function resetClipboardStatuses() {
    setupClipboard.reset();
    actionClipboard.reset();
  }

  async function openPrimaryAction(event: MouseEvent<HTMLAnchorElement>) {
    event.preventDefault();
    if (!primaryAction || !await actionClipboard.copy(primaryAction.copyContent)) return;
    window.location.assign(primaryAction.url);
  }

  return (
    <Card data-testid="mcp-setup-card">
      <CardHeader>
        <CardTitle>Agent configuration</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Connect an agent</h3>
        <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-end">
          <div className="min-w-0 space-y-1">
            <p className="text-sm text-slate-700">
              Connect once to give an agent the current bugspray tools, reporting rules, and submission schema.
            </p>
            <p className="text-xs leading-5 text-slate-500">
              {authentication === "oauth"
                ? "Your agent opens Bugspray so you can review and authorize the connection. No service token needs to be copied into the client."
                : <>Headless agents authenticate with a dedicated <code className="rounded bg-slate-100 px-1 py-0.5">BUGSPRAY_MCP_TOKEN</code> service token.</>}
            </p>
          </div>
          <div className="min-w-0 rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
            <span className="block font-medium text-slate-700">Remote endpoint</span>
            <code className="break-all">{endpoint}</code>
          </div>
        </div>

        {oauthAvailable && (
          <div className="flex flex-wrap gap-2" role="group" aria-label="Connection authentication">
            <Button
              type="button"
              variant={authentication === "oauth" ? "primary" : "secondary"}
              aria-pressed={authentication === "oauth"}
              onClick={() => {
                setAuthentication("oauth");
                resetClipboardStatuses();
              }}
            >
              Interactive OAuth
            </Button>
            <Button
              type="button"
              variant={authentication === "service_token" ? "primary" : "secondary"}
              aria-pressed={authentication === "service_token"}
              onClick={() => {
                setAuthentication("service_token");
                resetClipboardStatuses();
              }}
            >
              Automation token
            </Button>
          </div>
        )}

        <div className="flex flex-wrap gap-2" role="group" aria-label="Agent client">
          {mcpClients.map((candidate) => (
            <Button
              key={candidate}
              type="button"
              variant={client === candidate ? "primary" : "secondary"}
              aria-pressed={client === candidate}
              onClick={() => {
                setClient(candidate);
                resetClipboardStatuses();
              }}
            >
              {candidate}
            </Button>
          ))}
        </div>

        <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-950 p-3 text-slate-100">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium uppercase tracking-wide text-slate-400">{setup.kind}</span>
            <div className="flex flex-wrap gap-2">
              {setup.installUrl && (
                <a
                  className="inline-flex h-9 items-center justify-center rounded-md border border-white bg-white px-3 text-sm font-medium leading-none text-slate-950 transition hover:bg-slate-100"
                  href={setup.installUrl}
                >
                  Install in Cursor
                </a>
              )}
              {primaryAction && (
                <a
                  data-testid="mcp-primary-action"
                  className="inline-flex h-9 items-center justify-center gap-2 rounded-md border border-white bg-white px-3 text-sm font-medium leading-none text-slate-950 transition hover:bg-slate-100"
                  href={primaryAction.url}
                  onClick={(event) => void openPrimaryAction(event)}
                >
                  {actionClipboard.status === "copied" ? <Check className="h-4 w-4" /> : <ExternalLink className="h-4 w-4" />}
                  {actionClipboard.status === "copied" ? "MCP URL copied" : primaryAction.label}
                </a>
              )}
              <Button
                type="button"
                variant="secondary"
                className="w-9 px-0"
                aria-label={setupClipboard.status === "copied" ? "Copied" : setup.copyLabel}
                onClick={() => void setupClipboard.copy(setup.content)}
              >
                {setupClipboard.status === "copied" ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
              </Button>
            </div>
          </div>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs leading-5"><code>{setup.content}</code></pre>
          <p className="text-xs leading-5 text-slate-400">{setup.help}</p>
          {actionClipboard.status === "failed" && <p role="alert" className="text-xs text-red-300">Could not copy the MCP URL. Copy it from the Remote endpoint above before adding the server in Codex.</p>}
          {setupClipboard.status === "failed" && <p role="alert" className="text-xs text-red-300">Could not copy. Select the text above manually.</p>}
        </div>

        <p className="text-xs leading-5 text-slate-500">
          Hosted submissions encode artifacts inline: files may be up to 25 MB each and the complete encoded request may be up to 40 MB. Use the local stdio MCP for larger videos. Restart or reconnect the client to pick up server tool changes.
        </p>

        <label className="flex cursor-pointer items-center justify-between gap-4 px-3 py-3">
          <span className="min-w-0">
            <span className="block text-sm font-medium text-slate-800">Report missing features</span>
            <span className="mt-0.5 block text-xs font-normal leading-5 text-slate-500">
              Allow material unimplemented capabilities as <code>[Feature gap]</code> findings. When off, agents report only violations of shipped behavior or documented contracts.
            </span>
          </span>
          <input
            data-testid="report-missing-features"
            type="checkbox"
            role="switch"
            className="relative h-6 w-11 shrink-0 cursor-pointer appearance-none rounded-full bg-slate-300 transition-colors after:absolute after:left-1 after:top-1 after:h-4 after:w-4 after:rounded-full after:bg-white after:transition-transform after:content-[''] checked:bg-slate-900 checked:after:translate-x-5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400 focus-visible:ring-offset-2"
            checked={reportMissingFeatures}
            onChange={(event) => onReportMissingFeaturesChange(event.target.checked)}
          />
        </label>
      </CardContent>
    </Card>
  );
}

export function mcpClientSetup(client: McpClient, endpoint: string, authentication: McpAuthentication) {
  if (client === "Codex") {
    if (authentication === "oauth") {
      return {
        kind: "Terminal fallback",
        copyLabel: "Copy commands",
        content: `codex mcp add bugspray --url ${endpoint}\ncodex mcp login bugspray`,
        help: "Copy URL & open Codex puts the MCP URL on your clipboard and opens Settings; it does not authenticate yet. In Codex, open Plugins → Manage → MCPs, choose Add → Add MCP server, name it Bugspray, select Streamable HTTP, paste the URL, save, then Authenticate. If your build shows MCP servers directly, use that page. The commands above are a fallback.",
        action: {
          label: "Copy URL & open Codex",
          url: "codex://settings",
          copyContent: endpoint
        }
      };
    }
    return {
      kind: "Terminal command",
      copyLabel: "Copy command",
      content: `codex mcp add bugspray --url ${endpoint} --bearer-token-env-var BUGSPRAY_MCP_TOKEN`,
      help: "Create a dedicated mcp-scoped service token in Tenant access, expose it as BUGSPRAY_MCP_TOKEN, then restart Codex."
    };
  }
  if (client === "Claude Code") {
    if (authentication === "oauth") {
      return {
        kind: "Terminal command",
        copyLabel: "Copy command",
        content: `claude mcp add --transport http --scope user bugspray ${endpoint}`,
        help: "Open /mcp in Claude Code, select Bugspray, and complete OAuth in the browser."
      };
    }
    const config = JSON.stringify({
      type: "http",
      url: endpoint,
      headers: { Authorization: "Bearer ${BUGSPRAY_MCP_TOKEN}" }
    });
    return {
      kind: "Terminal command",
      copyLabel: "Copy command",
      content: `claude mcp add-json --scope user bugspray '${config}'`,
      help: "The single quotes preserve the BUGSPRAY_MCP_TOKEN environment-variable reference."
    };
  }
  if (client === "Cursor") {
    const cursorConfig = {
      url: endpoint,
      ...(authentication === "service_token"
        ? { headers: { Authorization: "Bearer ${env:BUGSPRAY_MCP_TOKEN}" } }
        : {})
    };
    const content = JSON.stringify({ mcpServers: { bugspray: cursorConfig } }, null, 2);
    return {
      kind: "~/.cursor/mcp.json",
      copyLabel: "Copy config",
      content,
      help: authentication === "oauth"
        ? "The install button adds the server. Reconnect it from Tools & Integrations and complete OAuth when prompted."
        : "Ensure Cursor can see BUGSPRAY_MCP_TOKEN, then reconnect it from Tools & Integrations.",
      installUrl: `https://cursor.com/en/install-mcp?name=bugspray&config=${encodeURIComponent(btoa(JSON.stringify(cursorConfig)))}`
    };
  }
  if (client === "Gemini CLI") {
    return {
      kind: "Terminal command",
      copyLabel: "Copy command",
      content: authentication === "oauth"
        ? `gemini mcp add bugspray ${endpoint} --transport http --scope user`
        : `gemini mcp add bugspray ${endpoint} --transport http --scope user --header 'Authorization: Bearer $BUGSPRAY_MCP_TOKEN'`,
      help: authentication === "oauth"
        ? "Run /mcp auth bugspray in Gemini CLI and complete OAuth in the browser."
        : "The single quotes preserve Gemini CLI's BUGSPRAY_MCP_TOKEN environment-variable reference."
    };
  }
  return {
    kind: "opencode.json",
    copyLabel: "Copy config",
    content: JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      mcp: {
        bugspray: {
          type: "remote",
          url: endpoint,
          enabled: true,
          ...(authentication === "service_token"
            ? { oauth: false, headers: { Authorization: "Bearer {env:BUGSPRAY_MCP_TOKEN}" } }
            : {})
        }
      }
    }, null, 2),
    help: authentication === "oauth"
      ? "Merge this entry into your OpenCode configuration, then run opencode mcp auth bugspray."
      : "Merge this entry into your OpenCode configuration, then run opencode mcp list to verify it."
  };
}
