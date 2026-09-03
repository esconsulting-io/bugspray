export function formatDuplicateDemo(label: string): string {
  const trimmedLabel = label.trim();
  const normalizedLabel = trimmedLabel.toLowerCase();
  const displayLabel = normalizedLabel || "unknown";

  return `Duplicate demo: ${displayLabel}`;
}
