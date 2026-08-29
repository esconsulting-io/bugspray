import { Check } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { useId, useRef } from "react";

export function cn(...classes: Array<string | false | null | undefined>) {
  return classes.filter(Boolean).join(" ");
}

export function MenuChevron({ className }: { className?: string }) {
  return (
    <svg
      className={cn("menu-select-chevron", className)}
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path className="menu-select-chevron-left" d="M 12 12 H 3.5" />
      <path className="menu-select-chevron-right" d="M 12 12 H 20.5" />
    </svg>
  );
}

export function Button({
  className,
  variant = "primary",
  ...props
}: ComponentProps<"button"> & { variant?: "primary" | "secondary" | "ghost" | "danger" }) {
  return (
    <button
      className={cn(
        "inline-flex h-9 shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-md border px-3 text-sm font-medium leading-none transition disabled:cursor-not-allowed disabled:opacity-50",
        variant === "primary" && "border-slate-900 bg-slate-900 text-white hover:bg-slate-800",
        variant === "secondary" && "border-slate-300 bg-white text-slate-900 hover:bg-slate-50",
        variant === "ghost" && "border-transparent text-slate-700 hover:bg-slate-100",
        variant === "danger" && "border-red-600 bg-red-600 text-white hover:bg-red-700",
        className
      )}
      {...props}
    />
  );
}

export function Badge({ className, ...props }: ComponentProps<"span">) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium",
        className
      )}
      {...props}
    />
  );
}

export function Card({ className, ...props }: ComponentProps<"section">) {
  return <section className={cn("rounded-lg border border-slate-200 bg-white", className)} {...props} />;
}

export function CardHeader({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("border-b border-slate-200 px-4 py-3", className)} {...props} />;
}

export function CardTitle({ className, ...props }: ComponentProps<"h2">) {
  return <h2 className={cn("text-base font-semibold text-slate-950", className)} {...props} />;
}

export function CardContent({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("p-4", className)} {...props} />;
}

export function Metric({
  label,
  value,
  detail,
  className
}: {
  label: string;
  value: string;
  detail?: string;
  className?: string;
}) {
  return (
    <div className={cn("rounded-md border border-slate-200 bg-slate-50 p-3", className)}>
      <div className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</div>
      <div className="mt-1 text-xl font-semibold text-slate-950">{value}</div>
      {detail && <div className="mt-1 text-xs text-slate-500">{detail}</div>}
    </div>
  );
}

export function Input(props: ComponentProps<"input">) {
  return (
    <input
      {...props}
      className={cn(
        "h-9 rounded-md border border-slate-200 bg-white px-3 text-sm outline-none ring-offset-white placeholder:text-slate-400 focus:border-slate-400 focus:ring-2 focus:ring-slate-200",
        props.className
      )}
    />
  );
}

export type MenuSelectOption = {
  value: string;
  label: string;
  className?: string;
  disabled?: boolean;
  title?: string;
};

export function MenuSelect({
  value,
  options,
  onValueChange,
  align = "left",
  className,
  menuClassName,
  triggerContent,
  menuWidth,
  disabled = false,
  "aria-label": ariaLabel
}: {
  value: string;
  options: readonly MenuSelectOption[];
  onValueChange: (value: string) => void;
  align?: "left" | "right";
  className?: string;
  menuClassName?: string;
  triggerContent?: ReactNode;
  menuWidth?: number;
  disabled?: boolean;
  "aria-label": string;
}) {
  const menuId = `select-menu-${useId().replaceAll(":", "")}`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const selected = options.find((option) => option.value === value);

  function positionMenu() {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;

    const triggerRect = trigger.getBoundingClientRect();
    const positionedMenuWidth = menuWidth || triggerRect.width;
    const menuHeight = options.length * 40 + 10;
    const gap = 4;
    const viewportPadding = 8;
    const preferredLeft = align === "right" ? triggerRect.right - positionedMenuWidth : triggerRect.left;
    const left = Math.min(Math.max(viewportPadding, preferredLeft), window.innerWidth - positionedMenuWidth - viewportPadding);
    const below = triggerRect.bottom + gap;
    const opensBelow = below + menuHeight <= window.innerHeight - viewportPadding;
    const top = opensBelow ? below : Math.max(viewportPadding, triggerRect.top - menuHeight - gap);

    Object.assign(menu.style, {
      width: `${positionedMenuWidth}px`,
      left: `${left}px`,
      top: `${top}px`
    });
    menu.dataset.placement = opensBelow ? "bottom" : "top";
  }

  return (
    <div className="menu-select-root" onClick={(event) => event.stopPropagation()}>
      <button
        ref={triggerRef}
        type="button"
        popoverTarget={menuId}
        className={cn(
          "menu-select-trigger inline-flex h-9 items-center rounded-md border border-slate-200 bg-white text-sm font-medium text-slate-700 outline-none transition hover:bg-slate-50 focus-visible:border-slate-400 focus-visible:ring-2 focus-visible:ring-slate-200 disabled:cursor-not-allowed disabled:opacity-50",
          triggerContent ? "justify-center gap-1 px-2" : "min-w-36 justify-between gap-3 px-3",
          className
        )}
        disabled={disabled}
        onClick={positionMenu}
        aria-label={ariaLabel}
        aria-haspopup="menu"
        title={triggerContent ? ariaLabel : undefined}
      >
        {triggerContent ?? <span className="truncate">{selected?.label || value}</span>}
        <MenuChevron className="h-4 w-4 shrink-0 opacity-60" />
      </button>
      <div
        ref={menuRef}
        id={menuId}
        popover="auto"
        role="menu"
        aria-label={ariaLabel}
        className={cn("menu-select-popover fixed m-0 rounded-md border border-slate-200 bg-white p-1.5 shadow-xl", menuClassName)}
      >
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            role="menuitemradio"
            aria-checked={option.value === value}
            disabled={option.disabled}
            title={option.title || option.label}
            className={cn(
              "mb-1 flex h-9 w-full items-center gap-2 rounded-md border border-transparent px-2.5 text-left text-sm font-medium text-slate-700 outline-none transition last:mb-0 hover:bg-slate-50 hover:brightness-95 focus-visible:ring-2 focus-visible:ring-slate-300 disabled:cursor-not-allowed disabled:text-slate-400 disabled:hover:bg-transparent disabled:hover:brightness-100",
              option.className
            )}
            onClick={() => {
              if (option.value !== value) onValueChange(option.value);
              menuRef.current?.hidePopover();
            }}
          >
            <span className="truncate">{option.label}</span>
            {option.value === value && <Check className="ml-auto h-4 w-4 shrink-0" aria-hidden="true" />}
          </button>
        ))}
      </div>
    </div>
  );
}

export function Table({ className, ...props }: ComponentProps<"table">) {
  return <table className={cn("w-full border-collapse text-sm", className)} {...props} />;
}

export function Th(props: ComponentProps<"th">) {
  return <th {...props} className={cn("px-3 py-2 text-left font-medium text-slate-500", props.className)} />;
}

export function Td(props: ComponentProps<"td">) {
  return <td {...props} className={cn("border-t border-slate-100 px-3 py-3 align-top", props.className)} />;
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn("animate-pulse rounded-md bg-slate-200", className)} />;
}

export function EmptyState({ children }: { children: ReactNode }) {
  return <div className="rounded-md border border-dashed border-slate-300 p-6 text-sm text-slate-500">{children}</div>;
}
