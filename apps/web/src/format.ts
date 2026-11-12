export function formatDateTime(value: string) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

const relativeTimeUnits: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ["year", 31_536_000],
  ["month", 2_592_000],
  ["week", 604_800],
  ["day", 86_400],
  ["hour", 3_600],
  ["minute", 60]
];

/** The largest unit, from years down to minutes, that `seconds` spans; weeks are skipped unless requested. */
function relativeTimeUnit(seconds: number, weeks: boolean) {
  return relativeTimeUnits.find(([unit, size]) => (weeks || unit !== "week") && Math.abs(seconds) >= size);
}

const relativeDateFormatter = new Intl.RelativeTimeFormat(undefined, { numeric: "always" });

export function formatRelativeDate(value: string, now = Date.now()) {
  const seconds = (Date.parse(value) - now) / 1000;
  const [unit, secondsPerUnit] = relativeTimeUnit(seconds, false) || ["second", 1];
  return relativeDateFormatter.format(Math.sign(seconds) * Math.round(Math.abs(seconds) / secondsPerUnit), unit);
}

const shortRelativeTimeFormatter = new Intl.RelativeTimeFormat(undefined, { numeric: "auto", style: "short" });

export function formatRelativeTime(value: string, now = Date.now()) {
  const seconds = Math.round((new Date(value).getTime() - now) / 1000);
  const match = relativeTimeUnit(seconds, true);
  if (!match) return "Just now";
  const [unit, size] = match;
  return shortRelativeTimeFormatter.format(Math.round(seconds / size), unit);
}
