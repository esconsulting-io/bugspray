import { descriptionDisplayLines, descriptionSectionLabel } from "@shared/descriptions";
import { parseReproInputs } from "@shared/repro-inputs";
import { ReproInput } from "./components/repro-input";

const defaultCodeClassName = "rounded bg-slate-200 px-1 py-0.5 font-mono text-[0.9em] text-slate-950 ring-1 ring-inset ring-slate-300";

/** Renders agent-written text with `backtick` spans as code and terminal colour escapes removed. */
export function InlineCodeText({ children, codeClassName = defaultCodeClassName }: { children: string; codeClassName?: string }) {
  return <span className="[overflow-wrap:anywhere]">{children.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").split(/(`[^`\n]+`)/g).map((part, index) => part.startsWith("`") && part.endsWith("`")
    ? <code key={index} className={codeClassName}>{part.slice(1, -1)}</code>
    : part)}</span>;
}

export function ReproStepText({ children, codeClassName }: { children: string; codeClassName?: string }) {
  return <span className="[overflow-wrap:anywhere]">{parseReproInputs(children).map((part, index) => part.kind === "input"
    ? <ReproInput key={index} text={part.text} />
    : <InlineCodeText key={index} codeClassName={codeClassName}>{part.text}</InlineCodeText>)}</span>;
}

export function FindingDescription({
  description,
  className = "whitespace-pre-wrap text-sm leading-6 text-slate-700",
  labelClassName = "font-semibold text-slate-950",
  codeClassName
}: {
  description: string;
  className?: string;
  labelClassName?: string;
  codeClassName?: string;
}) {
  return (
    <p className={className}>
      {descriptionDisplayLines(description).map((line, index) => {
        const label = descriptionSectionLabel(line);
        const sectionStart = line.length - line.trimStart().length;
        const sectionEnd = sectionStart + (label?.length || 0) + 1;
        return (
          <span key={index}>
            {index > 0 && "\n"}
            {label ? (
              <>
                {line.slice(0, sectionStart)}
                <strong className={labelClassName}>{line.slice(sectionStart, sectionEnd)}</strong>
                <InlineCodeText codeClassName={codeClassName}>{line.slice(sectionEnd)}</InlineCodeText>
              </>
            ) : <InlineCodeText codeClassName={codeClassName}>{line}</InlineCodeText>}
          </span>
        );
      })}
    </p>
  );
}
