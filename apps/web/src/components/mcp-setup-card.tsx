import { Check, Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { buildClaudeCodeMcpSetupHandoff, buildCodexMcpSetupHandoff } from "../agent-handoff";
import { Button, Card, CardContent, CardHeader, CardTitle } from "./ui";

export const featuredMcpClients = ["Codex", "Claude Desktop", "Claude Code", "Cursor", "VS Code", "Antigravity"] as const;
export const additionalMcpClients = ["OpenCode", "Windsurf (Cascade)", "Gemini CLI", "Other MCP client"] as const;
const mcpClients = [...featuredMcpClients, ...additionalMcpClients] as const;
const universalMcpEndpoint = "https://mcp.bugspray.io/mcp";
export type McpClient = typeof mcpClients[number];
export type McpAuthentication = "oauth" | "service_token";
export type McpClientSetup = {
  kind: string;
  copyLabel: string;
  content: string;
  help: string;
  action?: {
    label: string;
    url: string;
  };
};

export function clientRequiresOauth(client: McpClient) {
  return client === "Claude Desktop" || client === "Antigravity";
}

export function isMcpClientAvailable(client: McpClient, oauthAvailable: boolean) {
  return oauthAvailable || !clientRequiresOauth(client);
}

export function authenticationAfterClientSelection(
  client: McpClient,
  currentAuthentication: McpAuthentication
): McpAuthentication {
  return clientRequiresOauth(client) ? "oauth" : currentAuthentication;
}

function serviceTokenAuthorization(authentication: McpAuthentication, tokenReference: string) {
  return authentication === "service_token"
    ? { headers: { Authorization: `Bearer ${tokenReference}` } }
    : {};
}

function namedMcpServerConfig(server: Record<string, unknown>) {
  return JSON.stringify({ mcpServers: { bugspray: server } }, null, 2);
}

function oauthRequiredSetup(clientName: string, help: string): McpClientSetup {
  return {
    kind: "OAuth required",
    copyLabel: "Copy guidance",
    content: `Select Interactive OAuth to connect ${clientName}.`,
    help
  };
}

export function defaultMcpAuthentication(oauthAvailable: boolean): McpAuthentication {
  return oauthAvailable ? "oauth" : "service_token";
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
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const endpoint = authentication === "oauth" ? universalMcpEndpoint : `${window.location.origin}/mcp`;
  const setup = mcpClientSetup(client, endpoint, authentication);
  const visibleFeaturedClients = featuredMcpClients.filter((candidate) => isMcpClientAvailable(candidate, oauthAvailable));
  const visibleAdditionalClients = additionalMcpClients.filter((candidate) => isMcpClientAvailable(candidate, oauthAvailable));
  const additionalClientSelected = visibleAdditionalClients.some((candidate) => candidate === client);

  useEffect(() => {
    if (copyStatus !== "copied") return;
    const timer = window.setTimeout(() => setCopyStatus("idle"), 2000);
    return () => window.clearTimeout(timer);
  }, [copyStatus]);

  async function copySetup() {
    try {
      await navigator.clipboard.writeText(setup.content);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("failed");
    }
  }

  function selectClient(candidate: McpClient) {
    setClient(candidate);
    setAuthentication((current) => authenticationAfterClientSelection(candidate, current));
    setCopyStatus("idle");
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
                ? "Your agent opens Bugspray so you can choose a workspace, review the connection, and authorize it. No service token needs to be copied into the client."
                : <>Headless agents authenticate with a dedicated <code className="rounded bg-slate-100 px-1 py-0.5">BUGSPRAY_MCP_TOKEN</code> service token.</>}
            </p>
          </div>
          <div className="min-w-0 rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
            <span className="block font-medium text-slate-700">
              {authentication === "oauth" ? "Universal OAuth endpoint" : "Tenant automation endpoint"}
            </span>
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
                setCopyStatus("idle");
              }}
            >
              Interactive OAuth
            </Button>
            <Button
              type="button"
              variant={authentication === "service_token" ? "primary" : "secondary"}
              aria-pressed={authentication === "service_token"}
              disabled={clientRequiresOauth(client)}
              onClick={() => {
                setAuthentication("service_token");
                setCopyStatus("idle");
              }}
            >
              Automation token
            </Button>
          </div>
        )}

        <div className="space-y-2">
          <span className="block text-xs font-medium text-slate-600">Featured clients</span>
          <div className="flex flex-wrap gap-2" role="group" aria-label="Featured agent clients">
            {visibleFeaturedClients.map((candidate) => (
              <Button
                key={candidate}
                type="button"
                variant={client === candidate ? "primary" : "secondary"}
                aria-pressed={client === candidate}
                onClick={() => selectClient(candidate)}
              >
                {candidate}
              </Button>
            ))}
          </div>
          <label className="block max-w-xs space-y-1 text-xs font-medium text-slate-600">
            <span>More clients</span>
            <select
              data-testid="mcp-more-clients"
              className="block h-10 w-full rounded-md border border-slate-300 bg-white px-3 text-sm font-normal text-slate-800 shadow-sm focus:border-slate-500 focus:outline-none focus:ring-2 focus:ring-slate-300"
              aria-label="More MCP clients"
              value={additionalClientSelected ? client : ""}
              onChange={(event) => {
                const candidate = visibleAdditionalClients.find((item) => item === event.target.value);
                if (candidate) selectClient(candidate);
              }}
            >
              <option value="" disabled>Choose another client</option>
              {visibleAdditionalClients.map((candidate) => <option key={candidate} value={candidate}>{candidate}</option>)}
            </select>
          </label>
        </div>

        <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-950 p-3 text-slate-100">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium uppercase tracking-wide text-slate-400">{setup.kind}</span>
            <div className="flex flex-wrap gap-2">
              {setup.action && (
                <a
                  data-testid="mcp-setup-action"
                  className="inline-flex h-9 items-center justify-center rounded-md border border-white bg-white px-3 text-sm font-medium leading-none text-slate-950 transition hover:bg-slate-100"
                  href={setup.action.url}
                >
                  {setup.action.label}
                </a>
              )}
              <Button
                type="button"
                variant="secondary"
                className="w-9 px-0"
                aria-label={copyStatus === "copied" ? "Copied" : setup.copyLabel}
                onClick={() => void copySetup()}
              >
                {copyStatus === "copied" ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
              </Button>
            </div>
          </div>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs leading-5"><code>{setup.content}</code></pre>
          <p className="text-xs leading-5 text-slate-400">{setup.help}</p>
          {copyStatus === "failed" && <p role="alert" className="text-xs text-red-300">Could not copy. Select the text above manually.</p>}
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

export function mcpClientSetup(
  client: McpClient,
  endpoint: string,
  authentication: McpAuthentication
): McpClientSetup {
  if (client === "Codex") {
    if (authentication === "oauth") {
      const handoff = buildCodexMcpSetupHandoff(endpoint);
      return {
        kind: "Codex setup",
        copyLabel: "Copy commands",
        content: `codex mcp add bugspray --url ${endpoint} --oauth-resource ${endpoint}\ncodex mcp login bugspray --scopes mcp`,
        help: "Let Codex handle the commands for you, then complete OAuth in your browser. The commands remain available as a manual fallback.",
        action: {
          label: "Set up for me in Codex",
          url: handoff.url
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
  if (client === "Claude Desktop") {
    if (authentication !== "oauth") {
      return oauthRequiredSetup(
        "Claude Desktop",
        "Claude Desktop custom connectors do not use Bugspray service or QA tokens."
      );
    }
    return {
      kind: "Claude Desktop connector",
      copyLabel: "Copy server URL",
      content: endpoint,
      help: "In Claude, open Customize → Connectors, click +, choose Add custom connector, paste the server URL above, add it, then connect with OAuth.",
      action: {
        label: "Open Claude connectors",
        url: "https://claude.ai/customize/connectors"
      }
    };
  }
  if (client === "Claude Code") {
    if (authentication === "oauth") {
      const handoff = buildClaudeCodeMcpSetupHandoff(endpoint);
      return {
        kind: "Claude Code setup",
        copyLabel: "Copy commands",
        content: `claude mcp add --transport http --scope user bugspray ${endpoint}\n# Then, inside Claude Code:\n/mcp`,
        help: "Opens the Code workspace inside Claude Desktop with the setup request ready to send. Claude Code access is required; installing Claude Desktop alone is not enough. Press Enter there, then use /mcp to authorize Bugspray in your browser. The steps remain available as a manual fallback.",
        action: {
          label: "Set up for me in Claude Code",
          url: handoff.url
        }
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
      ...serviceTokenAuthorization(authentication, "${env:BUGSPRAY_MCP_TOKEN}")
    };
    const content = namedMcpServerConfig(cursorConfig);
    return {
      kind: "~/.cursor/mcp.json",
      copyLabel: "Copy config",
      content,
      help: authentication === "oauth"
        ? "The install button adds the server. Reconnect it from Tools & Integrations and complete OAuth when prompted."
        : "Ensure Cursor can see BUGSPRAY_MCP_TOKEN, then reconnect it from Tools & Integrations.",
      action: {
        label: "Install in Cursor",
        url: `https://cursor.com/en/install-mcp?name=bugspray&config=${encodeURIComponent(btoa(JSON.stringify(cursorConfig)))}`
      }
    };
  }
  if (client === "VS Code") {
    const serverConfig = {
      type: "http",
      url: endpoint,
      ...serviceTokenAuthorization(authentication, "${env:BUGSPRAY_MCP_TOKEN}")
    };
    const installConfig = { name: "bugspray", ...serverConfig };
    return {
      kind: "VS Code MCP server",
      copyLabel: "Copy config",
      content: JSON.stringify({ servers: { bugspray: serverConfig } }, null, 2),
      help: authentication === "oauth"
        ? "The install button opens VS Code's native MCP review prompt. Start the server there and complete OAuth when prompted."
        : "Ensure VS Code can see BUGSPRAY_MCP_TOKEN, then use the install button and start the server.",
      action: {
        label: "Install in VS Code",
        url: `vscode:mcp/install?${encodeURIComponent(JSON.stringify(installConfig))}`
      }
    };
  }
  if (client === "Antigravity") {
    if (authentication !== "oauth") {
      return oauthRequiredSetup(
        "Google Antigravity",
        "Bugspray's Antigravity setup uses its built-in OAuth flow, never a Bugspray service or QA token."
      );
    }
    return {
      kind: "~/.gemini/config/mcp_config.json",
      copyLabel: "Copy config",
      content: namedMcpServerConfig({ serverUrl: endpoint }),
      help: "Merge this entry into Antigravity's global MCP config, then open Settings → Customizations, refresh the server list, click Authenticate, and complete OAuth."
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
  if (client === "OpenCode") {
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
              ? { oauth: false, ...serviceTokenAuthorization(authentication, "{env:BUGSPRAY_MCP_TOKEN}") }
              : {})
          }
        }
      }, null, 2),
      help: authentication === "oauth"
        ? "Merge this entry into your OpenCode configuration, then run opencode mcp auth bugspray."
        : "Merge this entry into your OpenCode configuration, then run opencode mcp list to verify it."
    };
  }
  if (client === "Windsurf (Cascade)") {
    return {
      kind: "~/.codeium/windsurf/mcp_config.json",
      copyLabel: "Copy config",
      content: namedMcpServerConfig({
        serverUrl: endpoint,
        ...serviceTokenAuthorization(authentication, "${env:BUGSPRAY_MCP_TOKEN}")
      }),
      help: authentication === "oauth"
        ? "Merge this entry, then open Windsurf Settings → Cascade → MCP Servers, refresh the server, and complete OAuth when prompted."
        : "Ensure Windsurf can see BUGSPRAY_MCP_TOKEN, merge this entry, then refresh it under Windsurf Settings → Cascade → MCP Servers."
    };
  }
  if (client === "Other MCP client") {
    return {
      kind: "Connection details",
      copyLabel: "Copy connection details",
      content: authentication === "oauth"
        ? `Server name: bugspray\nTransport: Streamable HTTP\nURL: ${endpoint}\nAuthentication: OAuth 2.1 with dynamic client registration`
        : `Server name: bugspray\nTransport: Streamable HTTP\nURL: ${endpoint}\nCredential environment variable: BUGSPRAY_MCP_TOKEN\nHeader name: Authorization\nRuntime header value: Bearer plus the value read from BUGSPRAY_MCP_TOKEN\nSecurity: Configure runtime environment expansion; never paste the token into saved config, command arguments, or URLs.`,
      help: authentication === "oauth"
        ? "Use these values in any MCP client that supports remote Streamable HTTP and standard MCP OAuth."
        : "Use these values only for an unattended client that reads BUGSPRAY_MCP_TOKEN from its environment at runtime."
    };
  }
  const unsupportedClient: never = client;
  throw new Error(`Unsupported MCP client: ${unsupportedClient}`);
}
