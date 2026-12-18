import { z } from "zod";
import { githubPullRequestIdentity } from "../../shared/github-pull-request.js";
import { boundedBytes } from "./github-actions-artifact.js";
import { lookupGitHubRepository, type GitHubAppConfig } from "./github-app.js";
import { HttpError } from "./validation.js";

export type GitHubReviewOperation = { kind: "config" } | { kind: "exchange"; code: string; verifier: string; redirectUri: string }
  | { kind: "user"; token: string } | { kind: "approve"; installationId: number; token: string; url: string; sha: string; login: string };
export type GitHubReviewResult = { clientId?: string; token?: string; expiresIn?: number; login?: string; reviewUrl?: string };

/** Reject malformed caller input without logging OAuth codes or personal tokens in validation details. */
export function parseReviewInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, "Invalid GitHub review request.");
  return result.data;
}

/** User credentials never become installation credentials; GitHub enforces the user's repository permissions. */
export async function githubUserReview(config: { clientId: string; clientSecret: string; apiUrl: string; app?: GitHubAppConfig | null }, operation: GitHubReviewOperation): Promise<GitHubReviewResult> {
  if (!config.clientId || !config.clientSecret) throw new HttpError(409, "Personal GitHub authorization is not configured for this deployment.");
  if (operation.kind === "config") return { clientId: config.clientId };
  async function request(url: string, token?: string, body?: unknown) {
    const response = await fetch(url, { method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { Accept: "application/json", "User-Agent": "Bugspray", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!response.ok) throw new HttpError(response.status === 401 ? 401 : response.status === 403 ? 403 : 409,
      response.status === 401 ? "Reconnect your GitHub account." : "GitHub refused this review. Check your repository permissions and review requirements.");
    return JSON.parse(new TextDecoder().decode(await boundedBytes(response, 128 * 1024))) as unknown;
  }
  if (operation.kind === "exchange") {
    const result = z.object({ access_token: z.string().min(1).max(2000), expires_in: z.number().positive().optional() }).safeParse(await request("https://github.com/login/oauth/access_token", undefined,
      { client_id: config.clientId, client_secret: config.clientSecret, code: operation.code, code_verifier: operation.verifier, redirect_uri: operation.redirectUri }));
    if (!result.success) throw new HttpError(401, "GitHub authorization failed. Connect your account again.");
    return { token: result.data.access_token, expiresIn: Math.min(result.data.expires_in ?? 3600, 3600) };
  }
  const user = z.object({ login: z.string().min(1).max(100) }).parse(await request(`${config.apiUrl}/user`, operation.token));
  if (operation.kind === "user") return user;
  if (user.login !== operation.login) throw new HttpError(409, "The GitHub reviewer changed. Reconnect your account.");
  const identity = githubPullRequestIdentity(operation.url);
  if (!identity) throw new HttpError(400, "Invalid linked GitHub pull request.");
  if (!config.app) throw new HttpError(409, "Connect the GitHub installation before approving.");
  await lookupGitHubRepository(config.app, operation.installationId, identity.repository);
  const base = `${config.apiUrl}/repos/${identity.repository}/pulls/${identity.number}`;
  const pr = z.object({ state: z.string(), draft: z.boolean(), head: z.object({ sha: z.string() }), user: z.object({ login: z.string() }) }).parse(await request(base, operation.token));
  if (pr.state !== "open" || pr.draft) throw new HttpError(409, "Only open pull requests ready for review can be approved.");
  if (pr.user.login.toLowerCase() === user.login.toLowerCase()) throw new HttpError(409, "You cannot approve your own pull request.");
  if (pr.head.sha !== operation.sha) throw new HttpError(409, "The PR commit changed. Refresh before approving.");
  const review = z.object({ state: z.literal("APPROVED"), commit_id: z.literal(operation.sha), user: z.object({ login: z.literal(user.login) }), html_url: z.string().url() })
    .parse(await request(`${base}/reviews`, operation.token, { event: "APPROVE", commit_id: operation.sha }));
  return { login: user.login, reviewUrl: review.html_url };
}
