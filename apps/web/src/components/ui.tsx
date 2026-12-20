import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import {
  AFBadge,
  AFButton,
  AFCardTitle,
  AFDropdown,
  AFEmpty,
  AFEmptyDescription,
  AFMetricTile,
  AFTable,
  type AFTableColumn
} from "@useagentflow/ui/react/primitives";

export {
  AFCard as Card,
  AFCardContent as CardContent,
  AFCardDescription as CardDescription,
  AFCardHeader as CardHeader,
  AFCheckbox as Checkbox,
  AFTextInput as Input,
  AFTextArea as TextArea,
  AFToggle as Toggle
} from "@useagentflow/ui/react/primitives";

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

export function Button({ variant = "primary", ...props }: ComponentProps<typeof AFButton>) {
  return <AFButton variant={variant} labelClassName="inline-flex items-center justify-center gap-2" {...props} />;
}

export const Badge = AFBadge;

export function CardTitle(props: ComponentProps<typeof AFCardTitle>) {
  return <AFCardTitle as="h2" {...props} />;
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
  return <AFMetricTile className={className} value={value} label={<>{label}{detail && <small className="mt-1 block">{detail}</small>}</>} />;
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
  triggerContent,
  disabled = false,
  "aria-label": ariaLabel,
  ...props
}: {
  value: string;
  options: readonly MenuSelectOption[];
  onValueChange: (value: string) => void;
  align?: "left" | "right";
  className?: string;
  triggerContent?: ReactNode;
  disabled?: boolean;
  showTriggerChevron?: boolean;
  "aria-label": string;
  "data-testid"?: string;
  id?: string;
}) {
  return (
    <div className="contents" onClick={(event) => event.stopPropagation()}>
      <AFDropdown
        {...props}
        aria-label={ariaLabel}
        title={ariaLabel}
        className={cn("bugspray-select", className)}
        align={align === "right" ? "end" : "start"}
        value={value}
        options={options.map(({ title, className, ...option }) => ({
          ...option,
          slug: title,
          icon: className ? <span className={cn("bugspray-option-dot", className)} /> : undefined
        }))}
        triggerLabel={<><span className="sr-only">{ariaLabel}: </span>{triggerContent ?? options.find((option) => option.value === value)?.label ?? value}</>}
        onValueChange={(nextValue) => { if (nextValue !== value) onValueChange(nextValue); }}
        disabled={disabled}
      />
    </div>
  );
}

// Activity tables contain already formatted cells and preserve the API's ordering.
export function Table({ columns, rows }: { columns: AFTableColumn[]; rows: Record<string, ReactNode>[] }) {
  return <AFTable className="bugspray-activity-table" searchable={false} paginated={false} columns={columns.map((column) => ({ ...column, sortable: false, cell: (value) => value as ReactNode }))} rows={rows} />;
}

export function Skeleton({ className }: { className?: string }) {
  return <div aria-busy="true" aria-label="Loading" className={cn("afui-skeleton-block", className)} />;
}

export function EmptyState({ children }: { children: ReactNode }) {
  return <AFEmpty variant="compact"><AFEmptyDescription>{children}</AFEmptyDescription></AFEmpty>;
}

export type CopyStatus = "idle" | "copied" | "failed";

/**
 * Copies text to the clipboard and reports the outcome. "copied" returns to "idle" after `resetMs`; "failed" stays
 * until the next copy unless `resetFailure` is set.
 */
export function useCopyStatus(resetMs: number, { resetFailure = false } = {}) {
  const [status, setStatus] = useState<CopyStatus>("idle");
  useEffect(() => {
    if (status === "idle" || (status === "failed" && !resetFailure)) return;
    const timer = window.setTimeout(() => setStatus("idle"), resetMs);
    return () => window.clearTimeout(timer);
  }, [status, resetMs, resetFailure]);
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setStatus("copied");
    } catch {
      setStatus("failed");
    }
  }
  return [status, copy] as const;
}
