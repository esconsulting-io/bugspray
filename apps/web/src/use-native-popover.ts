import { useId, useRef } from "react";

export function useNativePopover({ idPrefix, width, height, align = "end", role = "menu" }: {
  idPrefix: string;
  width: number;
  height: number;
  align?: "start" | "end";
  role?: "menu" | "dialog";
}) {
  const id = `${idPrefix}-${useId().replaceAll(":", "")}`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  function positionMenu() {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;
    const rect = trigger.getBoundingClientRect();
    const left = Math.min(Math.max(8, align === "end" ? rect.right - width : rect.left), window.innerWidth - width - 8);
    const below = rect.bottom + 4;
    const opensBelow = below + height <= window.innerHeight - 8;
    menu.style.left = `${left}px`;
    menu.style.top = `${opensBelow ? below : Math.max(8, rect.top - height - 4)}px`;
    menu.dataset.placement = opensBelow ? "bottom" : "top";
  }

  return {
    menuRef,
    triggerProps: {
      ref: triggerRef, type: "button" as const, variant: "secondary" as const,
      className: "menu-select-trigger", popoverTarget: id, "aria-haspopup": role, onClick: positionMenu
    },
    contentProps: { ref: menuRef, id, popover: "auto" as const, role }
  };
}
