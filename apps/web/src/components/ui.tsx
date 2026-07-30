import { Check, ChevronDown, X } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { useId, useRef, useState } from "react";

export function cn(...classes: Array<string | false | null | undefined>) {
  return classes.filter(Boolean).join(" ");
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

const menuTriggerClass = "menu-select-trigger inline-flex h-9 min-w-36 items-center gap-3 rounded-md border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 outline-none transition hover:bg-slate-50 focus-visible:border-slate-400 focus-visible:ring-2 focus-visible:ring-slate-200 disabled:cursor-not-allowed disabled:opacity-50";
const menuOptionClass = "mb-1 flex h-9 w-full items-center gap-2 rounded-md border border-transparent px-2.5 text-left text-sm font-medium text-slate-700 outline-none transition last:mb-0 hover:bg-slate-50 hover:brightness-95 focus-visible:ring-2 focus-visible:ring-slate-300 disabled:cursor-not-allowed disabled:text-slate-400 disabled:hover:bg-transparent disabled:hover:brightness-100";

export function MultiSelectMenu({
  label,
  options,
  selected,
  resetTo = [],
  searchable = false,
  className,
  onChange
}: {
  label: string;
  options: readonly MenuSelectOption[];
  selected: readonly string[];
  resetTo?: readonly string[];
  searchable?: boolean;
  className?: string;
  onChange: (selected: string[]) => void;
}) {
  const [search, setSearch] = useState("");
  const menuId = `multi-select-menu-${useId().replaceAll(":", "")}`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const visibleOptions = options.filter((option) => option.label.toLowerCase().includes(search.trim().toLowerCase()));
  const changedCount = options.filter((option) => selected.includes(option.value) !== resetTo.includes(option.value)).length;
  const triggerLabel = resetTo.length > 0 && changedCount === 0 ? `All ${label.toLowerCase()}` : label;

  function positionMenu() {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;

    const triggerRect = trigger.getBoundingClientRect();
    const menuWidth = Math.max(searchable ? 256 : 208, triggerRect.width);
    const menuHeight = (searchable ? 58 : 10) + Math.min(Math.max(visibleOptions.length, 1) * 40, 256);
    const gap = 4;
    const viewportPadding = 8;
    const left = Math.min(Math.max(viewportPadding, triggerRect.left), window.innerWidth - menuWidth - viewportPadding);
    const below = triggerRect.bottom + gap;
    const opensBelow = below + menuHeight <= window.innerHeight - viewportPadding;
    const top = opensBelow ? below : Math.max(viewportPadding, triggerRect.top - menuHeight - gap);

    menu.style.width = `${menuWidth}px`;
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    menu.dataset.placement = opensBelow ? "bottom" : "top";
  }

  function toggle(value: string) {
    onChange(selected.includes(value) ? selected.filter((item) => item !== value) : [...selected, value]);
  }

  return (
    <div className="menu-select-root relative" onClick={(event) => event.stopPropagation()}>
      <button
        ref={triggerRef}
        type="button"
        popoverTarget={menuId}
        className={cn(menuTriggerClass, "justify-between", className)}
        onClick={positionMenu}
        aria-label={label}
        aria-haspopup="dialog"
      >
        <span className="truncate">{triggerLabel}</span>
        <ChevronDown className="ml-auto h-4 w-4 shrink-0 opacity-60" aria-hidden="true" />
      </button>
      {changedCount > 0 && (
        <button
          type="button"
          className="group absolute right-9 top-1/2 inline-flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-md border border-slate-200 bg-slate-50 text-xs font-medium text-slate-700 outline-none hover:bg-slate-100 focus-visible:ring-2 focus-visible:ring-slate-200"
          onClick={() => onChange([...resetTo])}
          aria-label={`Reset ${label.toLowerCase()}`}
          title={`Reset ${label.toLowerCase()}`}
        >
          <span className="group-hover:hidden group-focus-visible:hidden">{changedCount}</span>
          <X className="hidden h-3 w-3 group-hover:block group-focus-visible:block" aria-hidden="true" />
        </button>
      )}
      <div
        ref={menuRef}
        id={menuId}
        popover="auto"
        role="dialog"
        aria-label={label}
        className="menu-select-popover fixed m-0 rounded-md border border-slate-200 bg-white p-1.5 shadow-xl"
        onToggle={(event) => {
          if (!event.currentTarget.matches(":popover-open")) return;
          (searchable ? searchRef.current : event.currentTarget.querySelector<HTMLElement>('[role="checkbox"]'))?.focus();
        }}
      >
        {searchable && (
          <div className="mb-2 flex gap-2">
            <Input
              ref={searchRef}
              className="min-w-0 flex-1"
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={`Search ${label.toLowerCase()}`}
              aria-label={`Search ${label.toLowerCase()}`}
            />
            {changedCount > 0 && (
              <button
                type="button"
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-slate-200 text-slate-500 outline-none hover:bg-slate-50 hover:text-slate-900 focus-visible:ring-2 focus-visible:ring-slate-200"
                onClick={() => onChange([...resetTo])}
                aria-label={`Reset ${label.toLowerCase()}`}
                title={`Reset ${label.toLowerCase()}`}
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
          </div>
        )}
        <div className="max-h-64 overflow-auto">
          {visibleOptions.map((option) => {
            const checked = selected.includes(option.value);
            return (
              <div key={option.value} className="group relative">
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  disabled={option.disabled}
                  title={option.title || option.label}
                  className={cn(menuOptionClass, "pr-12 group-hover:bg-slate-50 group-hover:brightness-95", option.className)}
                  onClick={() => toggle(option.value)}
                >
                  <span className={cn(
                    "flex h-4 w-4 shrink-0 items-center justify-center rounded border",
                    checked ? "border-slate-400 bg-slate-50 text-slate-700" : "border-slate-300 bg-white"
                  )}>
                    {checked && <Check className="h-3 w-3" aria-hidden="true" />}
                  </span>
                  <span className="truncate">{option.label}</span>
                </button>
                <button
                  type="button"
                  disabled={option.disabled}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded px-1.5 py-1 text-xs font-medium text-slate-500 opacity-0 outline-none transition hover:bg-white hover:text-slate-900 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-slate-300 group-hover:opacity-100 disabled:hidden"
                  onClick={() => onChange([option.value])}
                  aria-label={`Select only ${option.label}`}
                  title={`Select only ${option.label}`}
                >
                  Only
                </button>
              </div>
            );
          })}
          {visibleOptions.length === 0 && <p className="px-2 py-1.5 text-sm text-slate-500">No options match.</p>}
        </div>
      </div>
    </div>
  );
}

export function MenuSelect({
  value,
  options,
  onValueChange,
  align = "left",
  className,
  menuClassName,
  disabled = false,
  "aria-label": ariaLabel
}: {
  value: string;
  options: readonly MenuSelectOption[];
  onValueChange: (value: string) => void;
  align?: "left" | "right";
  className?: string;
  menuClassName?: string;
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
    const menuWidth = triggerRect.width;
    const menuHeight = options.length * 40 + 10;
    const gap = 4;
    const viewportPadding = 8;
    const preferredLeft = align === "right" ? triggerRect.right - menuWidth : triggerRect.left;
    const left = Math.min(Math.max(viewportPadding, preferredLeft), window.innerWidth - menuWidth - viewportPadding);
    const below = triggerRect.bottom + gap;
    const opensBelow = below + menuHeight <= window.innerHeight - viewportPadding;
    const top = opensBelow ? below : Math.max(viewportPadding, triggerRect.top - menuHeight - gap);

    menu.style.width = `${menuWidth}px`;
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    menu.dataset.placement = opensBelow ? "bottom" : "top";
  }

  return (
    <div className="menu-select-root" onClick={(event) => event.stopPropagation()}>
      <button
        ref={triggerRef}
        type="button"
        popoverTarget={menuId}
        className={cn(
          menuTriggerClass,
          "justify-between",
          className
        )}
        disabled={disabled}
        onClick={positionMenu}
        aria-label={ariaLabel}
        aria-haspopup="menu"
      >
        <span className="truncate">{selected?.label || value}</span>
        <ChevronDown className="h-4 w-4 shrink-0 opacity-60" aria-hidden="true" />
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
            className={cn(menuOptionClass, option.className)}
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
