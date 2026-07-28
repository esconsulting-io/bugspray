import type { ReproRun } from "./types.js";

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

export function shouldRetainReproVideo(
  current: ReproVideoResult,
  previous: ReproVideoResult | null,
  previousVideo: ReproVideoResult | null
) {
  return !previous ||
    !previousVideo ||
    Boolean(current.validationPurpose === "replacement" || current.verificationPullRequestUrl) ||
    reproVideoIdentity.some((field) =>
      current[field] !== previous[field] || current[field] !== previousVideo[field]
    );
}

export function nextVideoPlaybackRate(current: number, delta: number) {
  return Math.min(3, Math.max(0.5, Math.round((current + delta) * 4) / 4));
}
