export const GITHUB_MERGE_METHODS = ["squash", "merge", "rebase"] as const;
export type GitHubMergeMethod = (typeof GITHUB_MERGE_METHODS)[number];
export type GitHubMergeResult = { status: "pending" | "merged" | "enqueued" | "failed"; requestId?: string; message?: string };
export type GitHubMergeContext = { login: string; headSha: string; canMerge: boolean; canBypass: boolean; methods: GitHubMergeMethod[]; reason: string | null; queued: boolean };
export const EDITABLE_GITHUB_PR_STATES = ["open", "draft", "closed"] as const;
export type EditableGitHubPrState = (typeof EDITABLE_GITHUB_PR_STATES)[number];
export type GitHubPrStateChange = { expectedState: EditableGitHubPrState; state: EditableGitHubPrState };
export const GITHUB_REVIEW_BODY_MAX_LENGTH = 8000;
export type GitHubReviewEvent = "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
export type GitHubReviewSubmission = { event: GitHubReviewEvent; body: string };
export type LinkedPullRequestReviewContext = { login: string; headSha: string; isAuthor: boolean };

/** Resolve a GitHub PR, including links to its files or discussion, without trusting the URL as an API endpoint. */
export function githubPullRequestIdentity(value: string) {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.protocol !== "https:" || url.host !== "github.com" || url.username || url.password) return null;
  const match = /^\/([A-Za-z0-9.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)(?:\/|$)/.exec(url.pathname);
  if (!match) return null;
  const number = Number(match[2]);
  if (!Number.isSafeInteger(number)) return null;
  const repository = match[1]!;
  return { repository, number, url: `https://github.com/${repository}/pull/${number}` };
}
