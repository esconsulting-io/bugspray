import { cn } from "./class-names";

export { cn };

/**
 * Split chevron used by the agent handoff trigger. AgentFlow's own dropdown
 * chevron is internal to AFDropdown, so this stays host-owned.
 */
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
