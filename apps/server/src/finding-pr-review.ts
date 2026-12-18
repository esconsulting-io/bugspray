import type express from "express";
import { z } from "zod";
import { githubPullRequestIdentity } from "../../shared/github-pull-request.js";
import { encryptJson, decryptJson, hashToken } from "./cloudflare-storage.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import { parseReviewInput, reviewSubmissionSchema, type GitHubReviewOperation, type GitHubReviewResult } from "./github-user-review.js";
import { canManageSuiteDiscovery } from "./suite-discovery-routes.js";
import { auditCommand } from "./audit-events.js";
import { HttpError } from "./validation.js";

const callback = "/api/github-review/callback";
const credentialSchema = z.object({ actor: z.string(), token: z.string(), login: z.string(), expires: z.number() });
const flowSchema = z.object({ actor: z.string(), state: z.string(), verifier: z.string(), returnTo: z.string(), expires: z.number() });
const random = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), n => n.toString(16).padStart(2, "0")).join("");

/** Personal review authorization lives in short-lived encrypted HttpOnly cookies, bound to this tenant and actor. */
export function registerFindingPrReviewRoutes(app: express.Express, options: { store: SuiteRegistryStore; origin: string; key: string;
  perform: (operation: GitHubReviewOperation) => Promise<GitHubReviewResult> }) {
  const secure = options.origin.startsWith("https:");
  const cookieOptions = { httpOnly: true, secure, sameSite: "lax" as const, path: "/api" };
  function actor(res: express.Response) {
    if (res.locals.bugsprayServiceToken || res.locals.bugsprayActor === "bootstrap-service-token" || !canManageSuiteDiscovery(res.locals)) throw new HttpError(403, "Only workspace administrators can connect a reviewer or submit a PR review.");
    return String((res.locals.bugsprayIdentity as { id?: string } | undefined)?.id || "local");
  }
  async function read(req: express.Request, name: string): Promise<unknown> {
    const raw = req.headers.cookie?.split(";").map(p => p.trim()).find(p => p.startsWith(`${name}=`))?.slice(name.length + 1);
    if (!raw) return null;
    try { return await decryptJson(options.key, decodeURIComponent(raw)); } catch { return null; }
  }
  async function credential(req: express.Request, res: express.Response) {
    const id = actor(res), result = credentialSchema.extend({ origin: z.literal(options.origin) }).safeParse(await read(req, "bugspray_github_reviewer"));
    // Missing personal authorization must not invalidate the separate Bugspray login.
    if (!result.success || result.data.actor !== id || result.data.expires <= Date.now()) throw new HttpError(409, "Connect your GitHub account before reviewing.");
    return result.data;
  }
  async function linkedTarget(req: express.Request) {
    const [run] = await options.store.all(`SELECT r.verification_pull_request_url FROM repro_runs r JOIN findings f ON f.id=r.finding_id WHERE r.id=? AND f.archived_at IS NULL`, [String(req.params.id)]);
    if (!run?.verification_pull_request_url) throw new HttpError(404, "Linked pull request not found.");
    const [settings] = await options.store.all("SELECT github_installation_id FROM settings WHERE id=1", []);
    const installationId = Number(settings?.github_installation_id);
    if (!Number.isSafeInteger(installationId) || installationId < 1) throw new HttpError(409, "Connect GitHub in Settings before reviewing.");
    return { url: String(run.verification_pull_request_url), installationId };
  }
  app.use("/api/github-review", (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); res.setHeader("Referrer-Policy", "no-referrer"); next(); });
  app.get("/api/github-review/session", async (req, res, next) => {
    try {
      actor(res);
      let login: string | null = null;
      try { login = (await credential(req, res)).login; } catch (error) { if (!(error instanceof HttpError) || error.status !== 409) throw error; }
      res.json({ login });
    } catch (error) { next(error); }
  });
  app.post("/api/github-review/connect", async (req, res, next) => {
    try {
      const id = actor(res);
      const { returnTo } = parseReviewInput(z.object({ returnTo: z.string().max(200).regex(/^\/(?:next\/)?findings\/[A-Za-z0-9_-]+$/) }).strict(), req.body);
      const { clientId } = await options.perform({ kind: "config" });
      const state = random(), verifier = random();
      const encrypted = await encryptJson(options.key, { origin: options.origin, actor: id, state, verifier, returnTo, expires: Date.now() + 600_000 });
      res.cookie("bugspray_github_review_flow", encrypted, { ...cookieOptions, maxAge: 600_000 });
      const url = new URL("https://github.com/login/oauth/authorize");
      for (const [key, value] of Object.entries({ client_id: clientId!, redirect_uri: options.origin + callback, state, code_challenge: await hashToken(verifier), code_challenge_method: "S256", prompt: "select_account" })) url.searchParams.set(key, value);
      res.json({ url: url.toString() });
    } catch (error) { next(error); }
  });
  app.get(callback, async (req, res, next) => {
    res.clearCookie("bugspray_github_review_flow", cookieOptions);
    try {
      const id = actor(res), flow = flowSchema.extend({ origin: z.literal(options.origin) }).safeParse(await read(req, "bugspray_github_review_flow"));
      if (!flow.success || flow.data.actor !== id || flow.data.expires <= Date.now() || flow.data.state !== req.query.state) throw new HttpError(401, "GitHub authorization expired or does not belong to this session.");
      const code = parseReviewInput(z.string().min(1).max(1024), req.query.code);
      const result = await options.perform({ kind: "exchange", code, verifier: flow.data.verifier, redirectUri: options.origin + callback });
      if (!result.token) throw new HttpError(401, "GitHub did not authorize the reviewer.");
      const user = await options.perform({ kind: "user", token: result.token });
      if (!user.login) throw new HttpError(401, "GitHub did not identify the reviewer.");
      const expiresIn = Math.min(result.expiresIn ?? 3600, 3600);
      res.cookie("bugspray_github_reviewer", await encryptJson(options.key, { origin: options.origin, actor: id, token: result.token, login: user.login, expires: Date.now() + expiresIn * 1000 }), { ...cookieOptions, maxAge: expiresIn * 1000 });
      res.redirect(303, flow.data.returnTo);
    } catch (error) { next(error); }
  });
  app.delete("/api/github-review/session", (_req, res, next) => {
    try { actor(res); res.clearCookie("bugspray_github_reviewer", cookieOptions); res.clearCookie("bugspray_github_review_flow", cookieOptions); res.json({ disconnected: true }); } catch (error) { next(error); }
  });
  app.get("/api/repro-runs/:id/pull-request-review-context", async (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const session = await credential(req, res);
      res.json(await options.perform({ kind: "context", ...await linkedTarget(req), token: session.token, login: session.login }));
    } catch (error) { next(error); }
  });
  app.post("/api/repro-runs/:id/review-pull-request", async (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    let status = 500, target = req.path, reviewer = "";
    try {
      const session = await credential(req, res); reviewer = session.login;
      const { expectedHeadSha, expectedPullRequestUrl, reviewer: confirmedReviewer, review } = parseReviewInput(z.object({ expectedPullRequestUrl: z.string().url().max(2048), expectedHeadSha: z.string().regex(/^[a-f0-9]{40}$/), reviewer: z.string().min(1).max(100), review: reviewSubmissionSchema }).strict(), req.body);
      if (confirmedReviewer !== session.login) throw new HttpError(409, "The connected GitHub reviewer changed. Reload before reviewing.");
      const linked = await linkedTarget(req);
      if (githubPullRequestIdentity(linked.url)?.url !== expectedPullRequestUrl) throw new HttpError(409, "The linked PR changed. Reload before reviewing.");
      target = `${linked.url}@${expectedHeadSha} ${review.event}`;
      const result = await options.perform({ kind: "submit", ...linked, token: session.token, login: session.login, sha: expectedHeadSha, review });
      status = 200; res.json(result);
    } catch (error) { status = Number((error as { status?: number }).status) || 500; next(error); }
    finally {
      try { await options.store.batch([auditCommand(reviewer || "unauthorized", "SUBMIT_LINKED_PULL_REQUEST_REVIEW", target, status)]); }
      catch (error) { console.warn("Could not audit pull request review", error); }
    }
  });
}
