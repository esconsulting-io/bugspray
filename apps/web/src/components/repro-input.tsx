import { Check, Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "./ui";

export function ReproInput({ text }: { text: string }) {
  const [status, setStatus] = useState<"idle" | "copied" | "error">("idle");

  useEffect(() => {
    if (status !== "copied") return;
    const timer = window.setTimeout(() => setStatus("idle"), 2000);
    return () => window.clearTimeout(timer);
  }, [status]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setStatus("copied");
    } catch {
      setStatus("error");
    }
  }

  return (
    <span data-testid="repro-input" className="group/repro-input pointer-events-auto inline-block max-w-full align-top rounded bg-slate-200 px-1 py-0.5 text-slate-950 ring-1 ring-inset ring-slate-300">
      <code className="whitespace-pre-wrap font-mono text-[0.9em]">{text}</code>
      {/* Keep the overlay at the text end without adding width when the value wraps. */}
      <span className="relative inline-block">
        <Button
          type="button"
          variant="ghost"
          data-testid="repro-input-copy"
          className="!absolute -bottom-1 right-0 z-10 !h-5 !w-5 !min-h-0 !min-w-0 !bg-slate-200 !p-0 opacity-0 group-hover/repro-input:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
          aria-label="Copy input text"
          title={status === "copied" ? "Copied" : "Copy input text"}
          onClick={(event) => { event.stopPropagation(); void copy(); }}
          onKeyDown={(event) => { if (event.key === " " || event.key === "Enter") event.stopPropagation(); }}
        >
          {status === "copied" ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
        </Button>
      </span>
      <span role="status" className={status === "error" ? "ml-1 text-xs text-red-700" : "sr-only"}>
        {status === "copied" ? "Copied" : status === "error" ? "Could not copy. Check clipboard permissions and try again." : ""}
      </span>
    </span>
  );
}
