// The machine-readable line the "Bugspray / merge risk" check carries, and the words its title and
// summary use for what Bugspray did about auto-merge.
//
// The broker merges only a head this App has already published as eligible (see merge-risk-merge.ts), so
// it must read that decision back from GitHub rather than take the tenant's word for it. The check's
// external id binds the run to one pull request and head; this marker, always the last line of the check
// text, carries the decision. The whole text is rendered by the broker from structured data at publish
// time (merge-risk-github.ts), and every other line of it is a table row, prose or blank, so no
// tenant-supplied value can forge a line that starts with the marker.

export const AUTO_MERGE_PERMISSION_MISSING = "auto_merge_permission_missing";
export const AUTO_MERGE_REQUIRES_BRANCH_PROTECTION = "auto_merge_requires_branch_protection";

export const MERGE_RISK_AUTO_MERGE_STATUSES = ["enabled", "already_enabled", "merged", "already_merged", "failed"] as const;
export type MergeRiskAutoMergeStatus = (typeof MERGE_RISK_AUTO_MERGE_STATUSES)[number];
export type MergeRiskAutoMergeOutcome = { status: MergeRiskAutoMergeStatus; code?: string };

/** A GitHub user login: 1-39 letters, digits or single hyphens. Bots (`name[bot]`) never match. */
export const GITHUB_USER_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

export type MergeRiskMarker = { pr: number; candidate: string; mode: "shadow" | "enforce"; eligible: boolean; override: string | null };

const MARKER = /^<!-- bugspray:merge-risk v1 pr=([1-9][0-9]{0,15}) head=([a-f0-9]{40}) mode=(shadow|enforce) eligible=(true|false) override=(-|[A-Za-z0-9-]{1,39}) -->$/;

export function renderMergeRiskMarker(marker: MergeRiskMarker): string {
  if (marker.override !== null && !GITHUB_USER_LOGIN.test(marker.override)) throw new Error("merge_risk_override_login_invalid");
  return `<!-- bugspray:merge-risk v1 pr=${marker.pr} head=${marker.candidate} mode=${marker.mode} eligible=${marker.eligible} override=${marker.override ?? "-"} -->`;
}

/** The marker on the last line of a check's text, or null when there is none or it does not parse exactly. */
export function parseMergeRiskMarker(text: string | null | undefined): MergeRiskMarker | null {
  const last = (text ?? "").trimEnd().split("\n").at(-1) ?? "";
  const match = MARKER.exec(last);
  if (!match) return null;
  const override = match[5] === "-" ? null : match[5];
  if (override !== null && !GITHUB_USER_LOGIN.test(override)) return null;
  const pr = Number(match[1]);
  if (!Number.isSafeInteger(pr)) return null;
  return { pr, candidate: match[2], mode: match[3] as "shadow" | "enforce", eligible: match[4] === "true", override };
}

/** What Bugspray did, for an eligible head: the end of the check title. */
export function autoMergeHeadline(mode: "shadow" | "enforce", outcome: MergeRiskAutoMergeOutcome | undefined): string {
  if (mode === "shadow") return "eligible (shadow)";
  if (!outcome) return "eligible, enabling auto-merge";
  switch (outcome.status) {
    case "enabled": case "already_enabled": return "auto-merge enabled";
    case "merged": case "already_merged": return "merged";
    case "failed": return `eligible, but auto-merge failed: ${outcome.code ?? "unexpected_error"}`;
  }
}

/** The summary's closing line: the mode, and what Bugspray did or will do. */
export function autoMergeSummary(mode: "shadow" | "enforce", eligible: boolean, outcome: MergeRiskAutoMergeOutcome | undefined): string {
  const informational = "This check itself is informational and never blocks a merge.";
  if (mode === "shadow") return `Shadow mode: nothing merges automatically. ${informational}`;
  if (!eligible) return `Enforce mode: this commit is not eligible, so Bugspray does not merge it. ${informational}`;
  if (!outcome) return `Enforce mode: eligible, so Bugspray is enabling GitHub auto-merge (squash) for this commit. ${informational}`;
  switch (outcome.status) {
    case "enabled": return `Enforce mode: Bugspray enabled GitHub auto-merge (squash) for this commit. GitHub merges it once branch protection is satisfied. ${informational}`;
    case "already_enabled": return `Enforce mode: GitHub auto-merge was already enabled for this pull request, so Bugspray changed nothing. ${informational}`;
    case "merged": return `Enforce mode: Bugspray merged this commit (squash). ${informational}`;
    case "already_merged": return `Enforce mode: the pull request was already merged, so Bugspray changed nothing. ${informational}`;
    case "failed": return outcome.code === AUTO_MERGE_PERMISSION_MISSING
      ? `Eligible, but Bugspray lacks permission to merge: an org owner must grant the GitHub App Contents: write. ${informational}`
      : outcome.code === AUTO_MERGE_REQUIRES_BRANCH_PROTECTION
        ? `Eligible, but this repository's default branch has no required status checks, so Bugspray will not merge it: protect the branch with required checks. ${informational}`
      : `Enforce mode: eligible, but auto-merge failed (cause \`${outcome.code ?? "unexpected_error"}\`). Bugspray does not retry it for this commit; merge by hand or push a new commit. ${informational}`;
  }
}
