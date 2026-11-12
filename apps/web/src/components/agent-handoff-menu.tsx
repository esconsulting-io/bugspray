import { Bot, Check, ChevronDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Finding, FindingFixState } from "@shared/types";
import { buildAgentHandoff } from "../agent-handoff";
import { api, errorMessage } from "../api";
import { Button, MenuChevron } from "./ui";
import { useNativePopover } from "../use-native-popover";

export function AgentHandoffMenu({
  finding,
  repository,
  appearance = "classic",
  canContribute,
  onStarted,
  onError
}: {
  finding: Pick<Finding, "id" | "publicNumber" | "title" | "status">;
  repository?: string;
  appearance?: "classic" | "acorn";
  canContribute: boolean;
  onStarted: () => void;
  onError: (message: string) => void;
}) {
  const handoff = buildAgentHandoff({
    findingNumber: finding.publicNumber,
    findingTitle: finding.title,
    bugsprayOrigin: window.location.origin,
    repository
  });
  const [copied, setCopied] = useState(false);
  const [cloud, setCloud] = useState<FindingFixState | null>(null);
  const [cloudError, setCloudError] = useState("");
  const [launching, setLaunching] = useState(false);
  const mounted = useRef(true);
  const fixPath = `/api/findings/${encodeURIComponent(finding.id)}/fix`;
  useEffect(() => {
    mounted.current = true;
    setCloud(null);
    setCloudError("");
    const controller = new AbortController();
    void api<FindingFixState>(fixPath, { signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) setCloud(result);
    }).catch((error) => {
      if (!controller.signal.aborted) setCloudError(errorMessage(error));
    });
    return () => { mounted.current = false; controller.abort(); };
  }, [fixPath, finding.status]);

  const active = cloud?.run && ["starting", "running", "ready", "unknown"].includes(cloud.run.status);
  let cloudUnavailable = "";
  if (!canContribute) cloudUnavailable = "Reviewer access is required to launch a cloud fix.";
  else if (cloudError) cloudUnavailable = cloudError;
  else if (!cloud) cloudUnavailable = "Loading Cursor Cloud availability…";
  else if (!cloud.available) cloudUnavailable = "A workspace admin must configure the fix agent and repository before using Fix.";
  else if (!cloud.eligible) cloudUnavailable = "This finding is already closed.";
  else if (active) cloudUnavailable = cloud.run?.status === "unknown"
    ? "Launch status is unknown. Check Cursor before retrying." : "A Cursor Cloud fix has already been requested.";
  const actions: Array<{ label: string; href?: string; onClick?: () => void; disabled?: boolean; title?: string; external?: boolean }> = [
    { label: "Open in Codex", href: handoff.codexUrl },
    { label: "Open in Cursor", href: handoff.cursorUrl },
    { label: "Open in Claude Code", href: handoff.claudeCodeUrl },
    { label: launching ? "Starting Cursor Cloud fix…" : "Fix in Cursor Cloud", onClick: launchCloudFix, disabled: launching || Boolean(cloudUnavailable), title: cloudUnavailable },
    ...(cloud?.run?.agentUrl ? [{ label: "View Cursor Cloud fix", href: cloud.run.agentUrl, external: true }] : []),
    { label: "Copy prompt", onClick: copyPrompt }
  ];

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function launchCloudFix() {
    setLaunching(true);
    onError("");
    try {
      const result = await api<FindingFixState>(fixPath, { method: "POST" });
      if (mounted.current) { setCloud(result); onStarted(); }
    } catch (error) {
      if (mounted.current) {
        setCloudError("Reload to check Cursor Cloud launch status before trying again.");
        onError(errorMessage(error));
      }
    } finally {
      if (mounted.current) setLaunching(false);
    }
  }

  async function copyPrompt() {
    try {
      await navigator.clipboard.writeText(handoff.prompt);
      setCopied(true);
      onError("");
    } catch {
      onError("Could not copy the agent prompt. Check browser clipboard permissions and try again.");
    }
  }

  const { triggerProps, contentProps, menuRef } = useNativePopover({
    idPrefix: "agent-handoff", width: 240, height: actions.length * (appearance === "acorn" ? 32 : 40) + 10
  });
  const { variant, ...nativeTriggerProps } = triggerProps;
  const buttonProps = {
    ...nativeTriggerProps,
    title: copied ? "Agent prompt copied" : "Fix with agent",
    "aria-label": copied ? "Agent prompt copied" : "Fix this finding with an agent"
  };
  const triggerIcon = copied ? <Check className="h-4 w-4" aria-hidden="true" /> : <Bot className="h-4 w-4" aria-hidden="true" />;

  const actionClassName = "mb-1 flex h-9 w-full items-center rounded-md px-2.5 text-left text-sm font-medium text-slate-700 outline-none last:mb-0 hover:bg-slate-50 focus-visible:ring-2 focus-visible:ring-slate-300";

  return (
    <div className="menu-select-root" onKeyDownCapture={(event) => {
      if (event.key === "Escape" && menuRef.current?.matches(":popover-open")) {
        event.preventDefault();
        event.stopPropagation();
        menuRef.current.hidePopover();
      }
    }}>
      {appearance === "acorn" ? (
        <acorn-button variant="secondary" size="sm">
          <button {...buttonProps}>
            <span data-acorn-button-icon="start" aria-hidden="true">{triggerIcon}</span>
            <span data-acorn-button-icon="end" aria-hidden="true"><ChevronDown className="h-3 w-3" /></span>
          </button>
        </acorn-button>
      ) : <Button
        {...buttonProps}
        variant={variant}
        className="menu-select-trigger !gap-1 !border-slate-200 !px-2 !text-slate-700 outline-none focus-visible:ring-2 focus-visible:ring-slate-200"
      >
        {triggerIcon}
        <MenuChevron className="h-4 w-4 opacity-60" />
      </Button>}
      <div
        {...contentProps}
        aria-label="Fix with agent"
        className={appearance === "acorn" ? "menu-select-popover agent-handoff-popover" : "menu-select-popover fixed m-0 w-60 rounded-md border border-slate-200 bg-white p-1.5 shadow-xl"}
      >
        {actions.map((action) => action.href ? (
          <a
            key={action.label}
            href={action.href}
            target={action.external ? "_blank" : undefined}
            rel={action.external ? "noopener noreferrer" : undefined}
            role="menuitem"
            className={actionClassName}
            onClick={() => menuRef.current?.hidePopover()}
          >
            {action.label}
          </a>
        ) : (
          <button
            key={action.label}
            type="button"
            role="menuitem"
            className={`${actionClassName} disabled:cursor-not-allowed disabled:opacity-50`}
            disabled={action.disabled}
            title={action.title}
            onClick={() => {
              menuRef.current?.hidePopover();
              action.onClick?.();
            }}
          >
            {action.label}
          </button>
        ))}
      </div>
    </div>
  );
}
