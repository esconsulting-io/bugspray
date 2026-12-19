import { useEffect, useId, useRef, useState, type ReactNode } from "react";

/** A non-modal hover card opens on hover or focus; its link navigates while dismissing it. */
export function HoverCard({ label, href, trigger, children, className, testId }: {
  label: string; href: string; trigger: ReactNode; children: ReactNode; className?: string; testId?: string;
}) {
  const id = useId();
  const root = useRef<HTMLSpanElement>(null), link = useRef<HTMLAnchorElement>(null), panel = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const [open, setOpen] = useState(false);
  function position() {
    const card = panel.current, launcher = link.current;
    if (!card?.matches(":popover-open") || !launcher) return;
    const rect = launcher.getBoundingClientRect(), bounds = card.getBoundingClientRect();
    card.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - bounds.width - 8))}px`;
    card.style.top = `${rect.bottom + bounds.height + 8 <= window.innerHeight ? rect.bottom + 8 : Math.max(8, rect.top - bounds.height - 8)}px`;
  }
  function show() {
    window.clearTimeout(timer.current);
    panel.current?.showPopover(); position();
  }
  function leave() {
    window.clearTimeout(timer.current);
    // A short bridge lets the pointer cross the gap into the card without dismissing its links.
    timer.current = window.setTimeout(() => {
      if (!panel.current?.querySelector(":focus-visible")) panel.current?.hidePopover();
    }, 180);
  }
  useEffect(() => {
    const observer = new ResizeObserver(position);
    if (panel.current) observer.observe(panel.current);
    window.addEventListener("resize", position); window.addEventListener("scroll", position, true);
    return () => { observer.disconnect(); window.clearTimeout(timer.current); window.removeEventListener("resize", position); window.removeEventListener("scroll", position, true); };
  }, []);
  return <span ref={root} className="inline-flex" onPointerEnter={show} onPointerLeave={leave}
    onKeyDownCapture={event => {
      if (event.key === "Escape" && panel.current?.matches(":popover-open")) {
        event.preventDefault(); event.stopPropagation(); panel.current.hidePopover();
      }
    }}
    onFocusCapture={event => { if (!root.current?.contains(event.relatedTarget)) show(); }}
    onBlurCapture={event => { if (!root.current?.contains(event.relatedTarget) && !root.current?.matches(":hover")) panel.current?.hidePopover(); }}>
    <a ref={link} href={href} target="_blank" rel="noopener noreferrer" className={`${className ?? ""} outline-none focus-visible:ring-2 focus-visible:ring-slate-400`}
      data-testid={testId} aria-label={label} aria-haspopup="dialog" aria-expanded={open} aria-controls={id}
      onClick={() => panel.current?.hidePopover()}>{trigger}</a>
    <div ref={panel} id={id} popover="auto" data-reposition-on-scroll role="dialog" aria-label={label} onToggle={() => { setOpen(Boolean(panel.current?.matches(":popover-open"))); position(); }}
      className="fixed inset-auto m-0 hidden [&:popover-open]:flex max-h-[min(28rem,calc(100vh-16px))] w-96 max-w-[calc(100vw-16px)] flex-col overflow-hidden rounded-lg border border-slate-200 bg-white text-sm text-slate-700 shadow-xl">
      {children}
    </div>
  </span>;
}
