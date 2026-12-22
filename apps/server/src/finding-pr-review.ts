import type express from "express";
import { z } from "zod";
import { githubPullRequestIdentity } from "../../shared/github-pull-request.js";
import { encryptJson, decryptJson, hashToken } from "./cloudflare-storage.js";
import type { SuiteRegistryStore } from "./suite-registry-store.js";
import { parseReviewInput, stateChangeFields, reviewSubmissionSchema, type GitHubReviewOperation, type GitHubReviewResult } from "./github-user-review.js";
import { minimumPrWriterRole, tenantRoleAtLeast } from "./tenant-authorization.js";
import type { TenantRole } from "../../shared/types.js";
import { auditCommand } from "./audit-events.js";
import { HttpError } from "./validation.js";

import { mergeSubmissionSchema, mergeRequestIdSchema } from "./github-user-merge.js";

const callback = "/api/github-review/callback";
const credentialSchema = z.object({ actor: z.string(), token: z.string(), login: z.string(), expires: z.number() });
const flowSchema = z.object({ brokerCallback: z.string().url().optional(), actor: z.string(), state: z.string(), verifier: z.string(), returnTo: z.string(), expires: z.number() });
const random = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), n => n.toString(16).padStart(2, "0")).join("");

/** Personal review authorization lives in short-lived encrypted HttpOnly cookies, bound to this tenant and actor. */
export function registerFindingPrReviewRoutes(app: express.Express, options: { store: SuiteRegistryStore; origin: string; key: string;
  perform: (operation: GitHubReviewOperation) => Promise<GitHubReviewResult> }) {
  const secure = options.origin.startsWith("https:");
  const cookieOptions = { httpOnly: true, secure, sameSite: "lax" as const, path: "/api" };
  function actor(res: express.Response) {
    if (res.locals.bugsprayServiceToken || res.locals.bugsprayActor === "bootstrap-service-token") throw new HttpError(403, "A personal Bugspray session is required to connect GitHub or act on a PR.");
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
    if (!result.success || result.data.actor !== id || result.data.expires <= Date.now()) throw new HttpError(409, "Connect your GitHub account before continuing.");
    return result.data;
  }
  async function linkedTarget(req: express.Request) {
    const [run] = await options.store.all(`SELECT r.verification_pull_request_url FROM repro_runs r JOIN findings f ON f.id=r.finding_id WHERE r.id=? AND f.archived_at IS NULL`, [String(req.params.id)]);
    if (!run?.verification_pull_request_url) throw new HttpError(404, "Linked pull request not found.");
    const [settings] = await options.store.all("SELECT github_installation_id FROM settings WHERE id=1", []);
    const installationId = Number(settings?.github_installation_id);
    if (!Number.isSafeInteger(installationId) || installationId < 1) throw new HttpError(409, "Connect GitHub in Settings before continuing.");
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
      const state = random(), verifier = random(), challenge = await hashToken(verifier);
      const { clientId, brokerFlow } = await options.perform({ kind: "config", flow: { state, challenge } });
      const encrypted = await encryptJson(options.key, { origin: options.origin, actor: id, state, verifier, brokerCallback: brokerFlow?.redirectUri, returnTo, expires: Date.now() + 600_000 });
      res.cookie("bugspray_github_review_flow", encrypted, { ...cookieOptions, maxAge: 600_000 });
      const url = new URL("https://github.com/login/oauth/authorize");
      for (const [key, value] of Object.entries({ client_id: clientId!, redirect_uri: brokerFlow?.redirectUri ?? options.origin + callback, state: brokerFlow?.state ?? state, code_challenge: challenge, code_challenge_method: "S256", prompt: "select_account" })) url.searchParams.set(key, value);
      res.json({ url: url.toString() });
    } catch (error) { next(error); }
  });
  app.get(callback, async (req, res, next) => {
    res.clearCookie("bugspray_github_review_flow", cookieOptions);
    try {
      const id = actor(res), flow = flowSchema.extend({ origin: z.literal(options.origin) }).safeParse(await read(req, "bugspray_github_review_flow"));
      if (!flow.success || flow.data.actor !== id || flow.data.expires <= Date.now() || flow.data.state !== req.query.state) throw new HttpError(401, "GitHub authorization expired or does not belong to this session.");
      const { brokerCallback, verifier, state } = flow.data;
      const code = brokerCallback
        ? parseReviewInput(z.string().min(1).max(4096), req.query.handoff)
        : parseReviewInput(z.string().min(1).max(1024), req.query.code);
      const result = await options.perform({ kind: "exchange", code, verifier, redirectUri: brokerCallback ?? options.origin + callback,
        ...(brokerCallback ? { flowState: state } : {}) });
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
  app.get("/api/repro-runs/:id/pull-request-merge-context", async (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      actor(res);
      let session;
      try { session = await credential(req, res); } catch (error) {
        if (error instanceof HttpError && error.status === 409) { res.json({ mergeContext: null }); return; }
        throw error;
      }
      const requestId = req.query.requestId === undefined ? undefined : parseReviewInput(mergeRequestIdSchema, req.query.requestId);
      try { res.json(await options.perform({ kind: "merge-context", ...await linkedTarget(req), token: session.token, login: session.login, requestId })); }
      catch (error) {
        if (error instanceof HttpError && error.message === "Reconnect your GitHub account.") {
          res.clearCookie("bugspray_github_reviewer", cookieOptions); res.json({ mergeContext: null }); return;
        }
        throw error;
      }
    } catch (error) { next(error); }
  });
  function requirePrWriter(res: express.Response) {
    actor(res);
    const identity = res.locals.bugsprayIdentity as { id?: string; role?: TenantRole } | undefined;
    if (!identity || (identity.id === "password-admin" && !identity.role)) return;
    if (!identity.role || !tenantRoleAtLeast(identity.role, minimumPrWriterRole))
      throw new HttpError(403, "A Bugspray reviewer, administrator or owner is required to manage pull requests.");
  }
  async function auditedAction(req: express.Request, res: express.Response, next: express.NextFunction, action: string,
    execute: (session: Awaited<ReturnType<typeof credential>>, setTarget: (value: string) => void) => Promise<GitHubReviewResult>) {
    res.setHeader("Cache-Control", "no-store");
    let status = 500, target = req.path, login = "unauthorized";
    try {
      requirePrWriter(res);
      const session = await credential(req, res); login = session.login;
      const result = await execute(session, value => { target = value; });
      status = 200; res.json(result);
    } catch (error) { status = Number((error as { status?: number }).status) || 500; next(error); }
    finally {
      try { await options.store.batch([auditCommand(login, action, target, status)]); }
      catch (error) { console.warn("Could not audit personal GitHub action", error); }
    }
  }
  app.post("/api/repro-runs/:id/pull-request-state", (req, res, next) => auditedAction(req, res, next, "CHANGE_LINKED_PULL_REQUEST_STATE", async (session, setTarget) => {
    const input = parseReviewInput(mergeSubmissionSchema.pick({ expectedPullRequestUrl: true, expectedHeadSha: true, reviewer: true }).extend(stateChangeFields).strict(), req.body);
    if (input.reviewer !== session.login) throw new HttpError(409, "The connected GitHub account changed. Refresh before continuing.");
    const linked = await linkedTarget(req);
    if (githubPullRequestIdentity(linked.url)?.url !== input.expectedPullRequestUrl) throw new HttpError(409, "The linked PR changed. Refresh before continuing.");
    setTarget(`${linked.url}@${input.expectedHeadSha} ${input.expectedState} -> ${input.state}`);
    return options.perform({ kind: "state", ...linked, token: session.token, login: session.login, sha: input.expectedHeadSha, expectedState: input.expectedState, state: input.state });
  }));
  app.post("/api/repro-runs/:id/merge-pull-request", (req, res, next) => auditedAction(req, res, next, "MERGE_LINKED_PULL_REQUEST", async (session, setTarget) => {
    const input = parseReviewInput(mergeSubmissionSchema, req.body);
    if (input.reviewer !== session.login) throw new HttpError(409, "The connected GitHub account changed. Refresh before merging.");
    const linked = await linkedTarget(req);
    if (githubPullRequestIdentity(linked.url)?.url !== input.expectedPullRequestUrl) throw new HttpError(409, "The linked PR changed. Refresh before merging.");
    setTarget(`${linked.url}@${input.expectedHeadSha} ${input.method}${input.bypassRules ? " override" : ""}`);
    return options.perform({ kind: "merge", ...linked, token: session.token, login: session.login, sha: input.expectedHeadSha, method: input.method, bypassRules: input.bypassRules });
  }));
  app.get("/api/repro-runs/:id/pull-request-review-context", async (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      requirePrWriter(res);
      const session = await credential(req, res);
      res.json(await options.perform({ kind: "context", ...await linkedTarget(req), token: session.token, login: session.login }));
    } catch (error) { next(error); }
  });
  app.post("/api/repro-runs/:id/review-pull-request", (req, res, next) => auditedAction(req, res, next, "SUBMIT_LINKED_PULL_REQUEST_REVIEW", async (session, setTarget) => {
    const { expectedHeadSha, expectedPullRequestUrl, reviewer: confirmedReviewer, review } = parseReviewInput(z.object({ expectedPullRequestUrl: z.string().url().max(2048), expectedHeadSha: z.string().regex(/^[a-f0-9]{40}$/), reviewer: z.string().min(1).max(100), review: reviewSubmissionSchema }).strict(), req.body);
    if (confirmedReviewer !== session.login) throw new HttpError(409, "The connected GitHub reviewer changed. Reload before continuing.");
    const linked = await linkedTarget(req);
    if (githubPullRequestIdentity(linked.url)?.url !== expectedPullRequestUrl) throw new HttpError(409, "The linked PR changed. Reload before continuing.");
    setTarget(`${linked.url}@${expectedHeadSha} ${review.event}`);
    return options.perform({ kind: "submit", ...linked, token: session.token, login: session.login, sha: expectedHeadSha, review });
  }));
}
