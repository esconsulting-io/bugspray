export const DESCRIPTION_SECTION_LABELS = [
  "What happened",
  "Expected behavior",
  "Actual behavior",
  "User impact",
  "Evidence"
] as const;

type DescriptionSectionLabel = typeof DESCRIPTION_SECTION_LABELS[number];

export function descriptionSectionLabel(line: string): DescriptionSectionLabel | null {
  const normalized = line.trimStart().toLowerCase();
  return DESCRIPTION_SECTION_LABELS.find((label) => normalized.startsWith(`${label.toLowerCase()}:`)) || null;
}

export function descriptionDisplayLines(description: string) {
  const lines: string[] = [];
  for (const line of description.split(/\r?\n/)) {
    const previousLine = lines.at(-1) || "";
    const label = descriptionSectionLabel(previousLine);
    if (!line.trim() && label && !previousLine.trimStart().slice(label.length + 1).trim()) continue;
    lines.push(line);
  }
  return lines;
}

export function missingDescriptionSections(description: string) {
  const found = new Set(description.split(/\r?\n/).map(descriptionSectionLabel).filter(Boolean));
  return DESCRIPTION_SECTION_LABELS.filter((label) => !found.has(label));
}
