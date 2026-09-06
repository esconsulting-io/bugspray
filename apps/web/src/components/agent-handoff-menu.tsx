import { Bot, Check } from "lucide-react";
import { copyText } from "./clipboard";
import { useEffect, useId, useRef, useState } from "react";
import type { buildAgentHandoff } from "../agent-handoff";
import { AFButton } from "@useagentflow/ui/react/primitives";
import { MenuChevron } from "./ui";

export function AgentHandoffMenu({
  handoff,
  onError
}: {
  handoff: ReturnType<typeof buildAgentHandoff>;
  onError: (message: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const menuId = `agent-handoff-${useId().replaceAll(":", "")}`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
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
    if (await copyText(handoff.prompt)) {
      setCopied(true);
      onError("");
      return;
    }
    onError("Could not copy the agent prompt. Check browser clipboard permissions and try again.");
  }

  function positionMenu() {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;
    const triggerRect = trigger.getBoundingClientRect();
    const width = 240;
    const height = actions.length * 40 + 10;
    const left = Math.min(Math.max(8, triggerRect.right - width), window.innerWidth - width - 8);
    const below = triggerRect.bottom + 4;
    const opensBelow = below + height <= window.innerHeight - 8;
    menu.style.left = `${left}px`;
    menu.style.top = `${opensBelow ? below : Math.max(8, triggerRect.top - height - 4)}px`;
    menu.dataset.placement = opensBelow ? "bottom" : "top";
  }

  const actionClassName = "mb-1 flex h-9 w-full items-center rounded-md px-2.5 text-left text-sm font-medium text-slate-700 outline-none last:mb-0 hover:bg-slate-50 focus-visible:ring-2 focus-visible:ring-slate-300";

  return (
    <div className="menu-select-root">
      <AFButton
        ref={triggerRef}
        type="button"
        variant="secondary"
        className="menu-select-trigger !gap-1 !border-slate-200 !px-2 !text-sm !text-slate-700 outline-none focus-visible:ring-2 focus-visible:ring-slate-200"
        popoverTarget={menuId}
        onClick={positionMenu}
        title={copied ? "Agent prompt copied" : "Fix with agent"}
        aria-label={copied ? "Agent prompt copied" : "Fix this finding with an agent"}
        aria-haspopup="menu"
      >
        {copied ? <Check className="h-4 w-4" aria-hidden="true" /> : <Bot className="h-4 w-4" aria-hidden="true" />}
        <MenuChevron className="h-4 w-4 opacity-60" />
      </AFButton>
      <div
        ref={menuRef}
        id={menuId}
        popover="auto"
        role="menu"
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
