import { Bot, Check } from "lucide-react";
import { useEffect, useState } from "react";
import type { Finding } from "@shared/types";
import { buildAgentHandoff } from "../agent-handoff";
import { Button, MenuChevron } from "./ui";
import { useNativePopover } from "../use-native-popover";

export function AgentHandoffMenu({
  finding,
  repository,
  onError
}: {
  finding: Pick<Finding, "publicNumber" | "title">;
  repository?: string;
  onError: (message: string) => void;
}) {
  const handoff = buildAgentHandoff({
    findingNumber: finding.publicNumber,
    findingTitle: finding.title,
    bugsprayOrigin: window.location.origin,
    repository
  });
  const [copied, setCopied] = useState(false);
  const actions: Array<{ label: string; href?: string; onClick?: () => void }> = [
    { label: "Open in Codex", href: handoff.codexUrl },
    { label: "Open in Cursor", href: handoff.cursorUrl },
    { label: "Open in Claude Code", href: handoff.claudeCodeUrl },
    { label: "Copy prompt", onClick: copyPrompt }
  ];

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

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
    idPrefix: "agent-handoff", width: 240, height: actions.length * 40 + 10
  });

  const actionClassName = "mb-1 flex h-9 w-full items-center rounded-md px-2.5 text-left text-sm font-medium text-slate-700 outline-none last:mb-0 hover:bg-slate-50 focus-visible:ring-2 focus-visible:ring-slate-300";

  return (
    <div className="menu-select-root">
      <Button
        {...triggerProps}
        className="menu-select-trigger !gap-1 !border-slate-200 !px-2 !text-slate-700 outline-none focus-visible:ring-2 focus-visible:ring-slate-200"
        title={copied ? "Agent prompt copied" : "Fix with agent"}
        aria-label={copied ? "Agent prompt copied" : "Fix this finding with an agent"}
      >
        {copied ? <Check className="h-4 w-4" aria-hidden="true" /> : <Bot className="h-4 w-4" aria-hidden="true" />}
        <MenuChevron className="h-4 w-4 opacity-60" />
      </Button>
      <div
        {...contentProps}
        aria-label="Fix with agent"
        className="menu-select-popover fixed m-0 w-60 rounded-md border border-slate-200 bg-white p-1.5 shadow-xl"
      >
        {actions.map((action) => action.href ? (
          <a
            key={action.label}
            href={action.href}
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
            className={actionClassName}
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
