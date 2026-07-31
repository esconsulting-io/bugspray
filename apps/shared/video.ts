import type { ReproRun, ReproStepTiming } from "./types.js";

export function formatVideoTime(value: number) {
  const seconds = Math.max(0, Number.isFinite(value) ? Math.floor(value) : 0);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = String(seconds % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${remainder}` : `${minutes}:${remainder}`;
}

const videoShortcuts: Record<string, number | "toggle" | "theater" | "fullscreen" | "mute" | "speed-down" | "speed-up"> = {
  " ": "toggle",
  d: "speed-up",
  f: "fullscreen",
  j: -10,
  k: "toggle",
  l: 10,
  m: "mute",
  s: "speed-down",
  t: "theater",
  arrowleft: -5,
  arrowright: 5
};

export function videoShortcut(key: string) {
  return videoShortcuts[key.toLowerCase()] ?? null;
}

type ReproVideoResult = Pick<
  ReproRun,
  | "outcome"
  | "summary"
  | "error"
  | "reproScriptArtifactId"
  | "validationPurpose"
  | "verificationPullRequestUrl"
  | "verificationCommitSha"
  | "verificationTargetUrl"
>;

const reproVideoIdentity = [
  "outcome",
  "summary",
  "error",
  "reproScriptArtifactId",
  "validationPurpose",
  "verificationPullRequestUrl",
  "verificationCommitSha",
  "verificationTargetUrl"
] as const;

export const REPEATED_INCONCLUSIVE_REPRO_MESSAGE =
  "The canonical repro is paused after two consecutive identical inconclusive results. Replace the drifted script before running it again.";

export function shouldPauseCanonicalRepro(
  current: ReproVideoResult | null | undefined,
  previous: ReproVideoResult | null | undefined
) {
  return current?.outcome === "inconclusive" &&
    previous?.outcome === "inconclusive" &&
    Boolean(current.error?.trim()) &&
    reproVideoIdentity.every((field) => current[field] === previous[field]);
}

export function shouldRetainReproVideo(
  current: ReproVideoResult,
  previousVideo: ReproVideoResult | null
) {
  return !previousVideo ||
    Boolean(current.verificationPullRequestUrl) ||
    reproVideoIdentity.some((field) => current[field] !== previousVideo[field]);
}

export function nextVideoPlaybackRate(current: number, delta: number) {
  return Math.min(3, Math.max(0.5, Math.round((current + delta) * 4) / 4));
}

export function parseReproStepTimingArtifact(value: unknown): ReproStepTiming[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const input = value as { version?: unknown; steps?: unknown };
  if (input.version !== 1 || !Array.isArray(input.steps)) return [];
  let previousStart = -1;
  const steps: ReproStepTiming[] = [];
  for (const [offset, candidate] of input.steps.entries()) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return [];
    const { index, startMs } = candidate as Record<string, unknown>;
    if (index !== offset + 1 || typeof startMs !== "number" || !Number.isFinite(startMs) ||
      startMs < 0 || startMs < previousStart) return [];
    previousStart = startMs;
    steps.push({ index: Number(index), startMs });
  }
  return steps;
}

export function activeReproStepIndex(timings: ReproStepTiming[], currentTimeSeconds: number) {
  const currentTimeMs = currentTimeSeconds * 1000;
  for (let offset = timings.length - 1; offset >= 0; offset -= 1) {
    if (timings[offset].startMs <= currentTimeMs) return timings[offset].index;
  }
  return null;
}
