export const reproInputGuidance =
  'In reproSteps, mark every exact value the user must type or paste as [`typed text`](copy). Mark only the input value, not the field label or surrounding instruction. Keep dropdown options, buttons, keys, routes used only for navigation, and observed output in ordinary backticks without (copy). Preserve the exact input, including whitespace and newlines; use a longer backtick delimiter when the value contains backticks. Never mark credentials or secrets.';

type ReproPart = { kind: "text"; text: string } | { kind: "input"; text: string; markdown: string };

/** Recognize explicit input markers while leaving ordinary code and unmarked steps intact. */
export function parseReproInputs(step: string): ReproPart[] {
  const parts: ReproPart[] = [];
  // Consume ordinary code too, so marker-looking text inside it remains literal.
  const pattern = /\[(`+)([\s\S]+?)\1\]\(copy\)|`[^`\n]+`/g;
  let end = 0;
  for (const match of step.matchAll(pattern)) {
    if (match.index > end) parts.push({ kind: "text", text: step.slice(end, match.index) });
    parts.push(match[1]
      ? { kind: "input", text: match[2], markdown: `${match[1]}${match[2]}${match[1]}` }
      : { kind: "text", text: match[0] });
    end = match.index + match[0].length;
  }
  if (end < step.length) parts.push({ kind: "text", text: step.slice(end) });
  return parts;
}

/** Export readable code to issue trackers without a Bugspray-only copy link. */
export function reproStepMarkdown(step: string): string {
  return parseReproInputs(step).map((part) => part.kind === "input" ? part.markdown : part.text).join("");
}
