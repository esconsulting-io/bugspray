import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { chromium, expect, type Page } from "@playwright/test";
import { withCatalogServer } from "../../server/src/catalog-api-self-check.js";

const sha = "7b9a4c2e6d1f8a3b5c0d9e2f4a6b8c1d3e5f7a9b";
const metadata = {
  checkDetails: { total: 10, truncated: true, items: [
    { id: "build", name: "Build and test", status: "SUCCESS", category: "passed", app: "GitHub Actions", required: true, description: null, url: "https://github.com/northstar-labs/portal/actions/runs/10" },
    { id: "browser", name: "Browser tests", status: "IN_PROGRESS", category: "pending", app: "GitHub Actions", required: false, description: null, url: "https://github.com/northstar-labs/portal/actions/runs/11" },
    { id: "preview", name: "Preview deployment", status: "NEUTRAL", category: "skipped", app: null, required: false, description: "Preview is not needed", url: null }
  ] },
  pullRequestState: "open", diff: { implementation: { files: 23, additions: 452, deletions: 274, entries: [{ path: "src/accounts/AccountFilters.tsx", additions: 452, deletions: 274 }, ...Array.from({ length: 22 }, (_, index) => ({ path: `src/accounts/fields/AccountField-${index}.tsx`, additions: 0, deletions: 0 }))] }, tests: { files: 17, additions: 630, deletions: 88, entries: [{ path: "tests/accounts/filters.spec.ts", additions: 630, deletions: 88 }, ...Array.from({ length: 16 }, (_, index) => ({ path: `tests/accounts/field-${index}.spec.ts`, additions: 0, deletions: 0 }))] }, documentation: { files: 1, additions: 27, deletions: 0, entries: [{ path: "docs/accounts.md", additions: 27, deletions: 0 }] } },
  checks: { passed: 8, failed: 0, pending: 1, skipped: 1, cancelled: 0, unknown: 0 }
};
for (const stat of Object.values(metadata.diff)) {
  stat.entries = stat.entries.map(file => ({ ...file, diffUrl: `https://github.com/northstar-labs/portal/pull/1/files#diff-${createHash("sha256").update(file.path).digest("hex")}` }));
}
const ready = { ...metadata, state: "ready", reviewDecision: null as string | null, headSha: sha, baseBranch: "main", linkedHeadMatches: true, canMerge: true, canUpdate: false };
const browserCoverage: unknown[] = [];
async function routeMergeContext(page: Page, status: () => typeof ready) {
  await page.route("**/pull-request-merge-context*", route => {
    const current = status();
    return route.fulfill({ json: { mergeContext: { login: "alex-github", headSha: current.headSha, canMerge: current.canMerge || (current.state === "ready" && !current.linkedHeadMatches), canBypass: false, methods: ["squash"], reason: null, queued: false } } });
  });
}


async function capturePrState(page: Page, name: string) {
  if (!process.env.BUGSPRAY_PR_REVIEW_SCREENSHOTS) return;
  await fs.mkdir(process.env.BUGSPRAY_PR_REVIEW_SCREENSHOTS, { recursive: true });
  await page.screenshot({ path: `${process.env.BUGSPRAY_PR_REVIEW_SCREENSHOTS}/${name}.png`, fullPage: false, animations: "disabled" });
}

async function withFindingPrPage(check: (page: Page, base: string) => Promise<void>) {
  await withCatalogServer(async (base, directory) => {
    const db = new DatabaseSync(`${directory}/qa.sqlite`);
    const now = new Date().toISOString();
    for (const number of [1, 2]) {
      db.prepare(`INSERT INTO findings(id, public_number, title, description, severity, status, repro_steps, created_at, updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(`finding_${number}`, number, number === 1 ? "Saved account filters reset after opening an account" : "Follow-up task due date is not retained", "Account filters reset after opening an account.", 5, "in_progress", '["Open Accounts."]', now, now);
      db.prepare(`INSERT INTO repro_runs(id, finding_id, queued_at, started_at, finished_at, runner_status, verification_pull_request_url, verification_commit_sha)
        VALUES(?,?,?,?,?,?,?,?)`).run(`run_${number}`, `finding_${number}`, now, now, now, "finished", `https://github.com/northstar-labs/portal/pull/${number}`, sha);
    }
    db.close();
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.route("**/api/github-review/session", route => route.fulfill({ json: { login: "alex-github" } }));
      if (process.env.BUGSPRAY_PR_REVIEW_COVERAGE) await page.coverage.startJSCoverage({ resetOnNavigation: false });
      await page.clock.install();
      await check(page, base);
      if (process.env.BUGSPRAY_PR_REVIEW_COVERAGE) {
        browserCoverage.push(...await page.coverage.stopJSCoverage());
        const coverageFile = await fs.open(process.env.BUGSPRAY_PR_REVIEW_COVERAGE, "w");
        try {
          await coverageFile.write("[");
          for (const [index, entry] of browserCoverage.entries()) {
            await coverageFile.write(`${index ? "," : ""}${JSON.stringify(entry)}`);
          }
          await coverageFile.write("]");
        } finally { await coverageFile.close(); }
      }
    } finally { await browser.close(); }
  }, false, true);
}

test("finding PR controls confirm, cancel, retain refusals and isolate late responses on navigation", { timeout: 120_000 }, async () => {
  await withFindingPrPage(async (page, base) => {
    let calls = 0, refuse = false, delayed = true;
    let readiness = { ...ready };
    let release: (() => void) | undefined;
    let started: (() => void) | undefined;
    const pending = new Promise<void>(resolve => { started = resolve; });
    await page.route("**/pull-request-status", route => route.fulfill({ json: { status: "open" } }));
    await routeMergeContext(page, () => readiness);
    await page.route("**/pull-request-readiness", route => route.fulfill({ json: { ...readiness, pullRequestState: ["draft", "closed", "merged"].includes(readiness.state) ? readiness.state : "open" } }));
    await page.route("**/merge-pull-request", async route => {
      calls++;
      assert.equal(route.request().postDataJSON().expectedHeadSha, sha);
      if (refuse) return route.fulfill({ status: 409, json: { error: "The PR commit changed. Link the current commit before merging." } });
      if (!delayed) {
        readiness = { ...readiness, state: "merged", canMerge: false };
        return route.fulfill({ json: { mergeResult: { status: "merged" } } });
      }
      started?.();
      await new Promise<void>(resolve => { release = resolve; });
      await route.fulfill({ json: { mergeResult: { status: "merged" } } });
    });
    await page.goto(`${base}/next/findings/2`);
    await page.locator('a[href="/next/findings/1"]').click();
    await expect(page.getByRole("heading", { name: "Saved account filters reset after opening an account", exact: true })).toBeVisible();
    await page.getByTestId("merge-linked-pr").click();
    await expect(page.getByRole("dialog")).toContainText("northstar-labs/portal PR 1");
    await expect(page.getByRole("dialog")).toContainText(sha);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(calls, 0);
    await expect(page.getByTestId("merge-linked-pr")).toBeFocused();
    refuse = true;
    await page.getByTestId("merge-linked-pr").click();
    await page.getByTestId("confirm-merge-linked-pr").click();
    await expect(page.getByRole("dialog").getByRole("alert")).toContainText("PR commit changed");
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    refuse = false;
    await page.getByTestId("merge-linked-pr").click();
    await page.getByTestId("confirm-merge-linked-pr").click();
    await pending;
    await expect(page.getByTestId("confirm-merge-linked-pr")).toBeDisabled();
    // Leave while the old merge is in flight; its result must never mark the new PR merged.
    await page.goBack();
    await expect(page.getByRole("heading", { name: "Follow-up task due date is not retained", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "northstar-labs/portal PR 2" })).toBeVisible();
    release!();
    await expect(page.getByTestId("merge-linked-pr")).toBeVisible();
    await expect(page.getByText("Merged", { exact: true })).toHaveCount(0);
    assert.equal(calls, 2);
    delayed = false;
    await page.getByTestId("merge-linked-pr").click();
    await page.getByTestId("confirm-merge-linked-pr").click();
    await expect(page.getByText("Merged", { exact: true })).toBeVisible();
    await expect(page.getByTestId("merge-linked-pr")).toHaveCount(0);
    // GitHub-authorized members can merge without Bugspray administrator privileges.
    readiness = { ...ready };
    await page.route("**/api/session", route => route.fulfill({ json: { authenticated: true, accessControl: true, authMode: "cloudflare-access", user: { email: "sam@example.invalid", role: "reviewer" } } }));
    await page.goto(`${base}/findings/2`);
    await expect(page.getByRole("link", { name: "northstar-labs/portal PR 2", exact: true })).toBeVisible();
    await expect(page.getByTestId("merge-linked-pr")).toBeEnabled();
    await page.unroute("**/api/session");
    for (const view of ["findings", "next/findings"]) {
      for (const [state, review, text] of [
        ["blocked", "REVIEW_REQUIRED", "Approval required"], ["blocked", "CHANGES_REQUESTED", "Changes requested"],
        ["conflicts", null, "Merge conflicts"], ["checks_not_passing", null, "Checks not passing"], ["checking", null, "Checking mergeability"]
      ] as const) {
        readiness = { ...readiness, state, reviewDecision: review, canMerge: false };
        await page.goto(`${base}/${view}/1`);
        await expect(page.getByTestId("linked-pr-controls")).toContainText(text);
        await expect(page.getByTestId("merge-linked-pr")).toBeDisabled();
        await expect(page.getByTestId("update-linked-pr")).toHaveCount(0);
      }
      readiness = { ...readiness, state: "behind", reviewDecision: "REVIEW_REQUIRED", canUpdate: true };
      await page.goto(`${base}/${view}/1`);
      await expect(page.getByTestId("update-linked-pr")).toHaveCount(0);
      await expect(page.getByTestId("merge-linked-pr")).toBeDisabled();
      readiness = { ...readiness, state: "ready", reviewDecision: null, canUpdate: false, linkedHeadMatches: false, headSha: "b".repeat(40) };
      await page.clock.fastForward(30_000);
      await expect(page.getByTestId("merge-linked-pr")).toBeEnabled();
      await expect(page.getByTestId("linked-pr-controls")).not.toContainText("Verification required");
      readiness = { ...readiness, linkedHeadMatches: true, canMerge: true, headSha: sha };
    }
    await page.route("**/api/github-review/session", route => route.fulfill({ json: { login: "alex-github" } }));
    let reviews = 0, author = false, refuseReview = false, contextFailure = false;
    let releaseContext: (() => void) | undefined, contextStarted: (() => void) | undefined;
    let delayedContext = false;
    await page.route("**/pull-request-review-context", async route => {
      if(contextFailure)return route.fulfill({status:409,json:{error:"Reconnect your GitHub account."}});
      const context = {login:"alex-github",headSha:sha,isAuthor:author};
      if(delayedContext && route.request().url().includes("run_1/")) {
        contextStarted?.();
        await new Promise<void>(resolve => {releaseContext=resolve;});
      }
      await route.fulfill({json:context});
    });
    await page.route("**/review-pull-request", route => {
      const payload = route.request().postDataJSON();
      assert.equal(payload.expectedHeadSha,sha);assert.equal(payload.reviewer,"alex-github");
      assert.equal(payload.expectedPullRequestUrl,"https://github.com/northstar-labs/portal/pull/1");
      assert.ok(["COMMENT","APPROVE","REQUEST_CHANGES"].includes(payload.review.event));
      if(payload.review.event!=="APPROVE")assert.ok(payload.review.body.trim());
      reviews++;
      return route.fulfill(refuseReview?{status:409,json:{error:"The PR commit changed. Refresh before reviewing."}}:{json:{login:"alex-github",reviewUrl:"https://github.com/northstar-labs/portal/pull/1#pullrequestreview-1"}});
    });
    readiness = { ...readiness, headSha: sha, linkedHeadMatches: true, canMerge: false, state: "blocked", reviewDecision: "REVIEW_REQUIRED" };
    for (const view of ["findings", "next/findings"]) {
      await page.goto(`${base}/${view}/1`);
      const beforeCancel=reviews;
      await page.getByTestId("review-linked-pr").click();
      await expect(page.getByRole("radio",{name:/^Comment/})).toBeChecked();
      await expect(page.getByRole("radio",{name:/^Approve/})).toBeEnabled();
      await expect(page.getByTestId("confirm-review-linked-pr")).toBeDisabled();
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      assert.equal(reviews,beforeCancel);
      for(const [event,label,body,receipt] of [
        ["COMMENT","Comment","The filter behavior is clear.","Comment submitted"],
        ["APPROVE","Approve","","Approved"],
        ["REQUEST_CHANGES","Request changes","Please retain the filter after returning to the account list.","Changes requested"]] as const) {
        await page.getByTestId("review-linked-pr").click();
        await page.getByRole("radio",{name:new RegExp(`^${label}`)}).check();
        if(event!=="APPROVE") {
          await page.getByRole("textbox",{name:"Review comment",exact:true}).fill("   ");
          await expect(page.getByTestId("confirm-review-linked-pr")).toBeDisabled();
          await page.getByRole("textbox",{name:"Review comment",exact:true}).fill(body);
        }
        await expect(page.getByRole("dialog")).toContainText("alex-github");
        await expect(page.getByRole("dialog").getByText(sha,{exact:true})).toBeInViewport({ratio:1});
        await expect(page.getByTestId("confirm-review-linked-pr")).toBeInViewport({ratio:1});
        await expect(page.getByTestId("confirm-review-linked-pr")).toBeEnabled();
        await capturePrState(page, `${view.replace("/", "-")}-${event.toLowerCase()}`);
        await page.getByTestId("confirm-review-linked-pr").click();
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await expect(page.getByTestId("linked-pr-controls").getByRole("status")).toContainText(`${receipt} as @alex-github`);
      }
      author=true;
      await page.goto(`${base}/${view}/1`);
      await page.getByTestId("review-linked-pr").click();
      await expect(page.getByRole("radio",{name:/^Comment/})).toBeEnabled();
      await expect(page.getByRole("radio",{name:/^Approve/})).toBeDisabled();
      await expect(page.getByRole("radio",{name:/^Request changes/})).toBeDisabled();
      await expect(page.getByRole("dialog")).toContainText("authors can only leave a comment");
      await capturePrState(page, `${view.replace("/", "-")}-author`);
      await page.getByRole("textbox",{name:"Review comment",exact:true}).fill("Author implementation notes.");
      await page.getByTestId("confirm-review-linked-pr").click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      author=false;refuseReview=true;
      await page.getByTestId("review-linked-pr").click();
      await page.getByRole("textbox",{name:"Review comment",exact:true}).fill("The filter behavior is clear.");
      await page.getByTestId("confirm-review-linked-pr").click();
      await expect(page.getByRole("dialog").getByRole("alert")).toContainText("commit changed");
      await expect(page.getByRole("textbox",{name:"Review comment",exact:true})).toHaveValue("The filter behavior is clear.");
      await page.getByRole("button",{name:"Cancel",exact:true}).click();refuseReview=false;
      contextFailure=true;
      await page.getByTestId("review-linked-pr").click();
      await expect(page.getByRole("dialog").getByRole("alert")).toContainText("Reconnect your GitHub account");
      await expect(page.getByTestId("confirm-review-linked-pr")).toBeDisabled();
      await page.getByRole("button",{name:"Cancel",exact:true}).click();
      await expect(page.getByRole("heading",{name:"Saved account filters reset after opening an account",exact:true})).toBeVisible();
      contextFailure=false;
    }
    assert.equal(reviews,10);
    // A slower permission response for the previous PR cannot change this PR's review choices.
    author=true;delayedContext=true;
    const contextPending=new Promise<void>(resolve=>{contextStarted=resolve;});
    await page.getByTestId("review-linked-pr").click();await contextPending;
    author=false;
    await page.goto(`${base}/next/findings/2`);
    await page.getByTestId("review-linked-pr").click();
    await expect(page.getByRole("radio",{name:/^Approve/})).toBeEnabled();
    releaseContext?.();
    await expect(page.getByRole("dialog")).toContainText("portal PR 2");
    await expect(page.getByRole("radio",{name:/^Approve/})).toBeEnabled();
    await page.getByRole("button",{name:"Cancel",exact:true}).click();
  });
});

test("PR status refreshes while visible, backs off on failure and rechecks closed PRs on return", { timeout: 120_000 }, async () => {
  await withFindingPrPage(async (page, base) => {
    let calls = 0, fail = false, readiness = { ...ready };
    await page.route("**/pull-request-status", route => route.fulfill({ json: { status: "open" } }));
    await routeMergeContext(page, () => readiness);
    await page.route("**/pull-request-readiness", route => {
      calls++;
      return route.fulfill(fail ? { status: 502, json: { error: "GitHub is temporarily unavailable." } } : { json: { ...readiness, pullRequestState: ["draft", "closed", "merged"].includes(readiness.state) ? readiness.state : "open" } });
    });
    for (const view of ["findings", "next/findings"]) {
      readiness = { ...ready, state: "blocked", reviewDecision: "REVIEW_REQUIRED", canMerge: false };
      await page.goto(`${base}/${view}/1`);
      const controls = page.getByTestId("linked-pr-controls");
      await expect(controls).toContainText("Approval required");
      await expect(page.getByTestId("linked-pr-status-freshness")).toContainText("Checked");
      await expect(page.getByRole("button", { name: "Refresh status", exact: true })).toHaveCount(0);
      const initial = calls;
      readiness = { ...ready, reviewDecision: "APPROVED" };
      await page.clock.fastForward(20_000);
      assert.equal(calls, initial);
      await page.clock.fastForward(10_000);
      await expect(page.getByTestId("merge-linked-pr")).toBeEnabled();
      assert.equal(calls, initial + 1);
      await capturePrState(page, `${view.replace("/", "-")}-fresh-status`);
      // Model the browser visibility signal without depending on headless window-manager focus.
      await page.evaluate(() => {
        Object.defineProperty(document, "hidden", { configurable: true, value: true });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await page.clock.fastForward(90_000);
      assert.equal(calls, initial + 1);
      await page.evaluate(() => {
        Object.defineProperty(document, "hidden", { configurable: true, value: false });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await expect.poll(() => calls).toBe(initial + 2);
      await expect(page.getByTestId("linked-pr-status-freshness")).toContainText("Checked");
      await expect(page.getByTestId("merge-linked-pr")).toBeEnabled();
      fail = true;
      await page.clock.fastForward(30_000);
      await expect(controls.getByRole("alert")).toContainText("GitHub is temporarily unavailable");
      await expect(controls.getByText("Required checks and branch rules have passed.", { exact: true })).toHaveCount(0);
      await expect(page.getByTestId("merge-linked-pr")).toBeDisabled();
      await capturePrState(page, `${view.replace("/", "-")}-status-error`);
      const failed = calls;
      await page.clock.fastForward(50_000);
      assert.equal(calls, failed);
      await page.clock.fastForward(10_000);
      await expect.poll(() => calls).toBe(failed + 1);
      await expect(page.getByTestId("retry-linked-pr-status")).toBeEnabled();
      await page.clock.fastForward(110_000);
      assert.equal(calls, failed + 1);
      await page.clock.fastForward(10_000);
      await expect.poll(() => calls).toBe(failed + 2);
      await expect(page.getByTestId("retry-linked-pr-status")).toBeEnabled();
      fail = false;
      await page.getByTestId("retry-linked-pr-status").click();
      await expect(page.getByTestId("merge-linked-pr")).toBeEnabled();
      await expect(controls.getByRole("alert")).toHaveCount(0);
      readiness = { ...ready, state: "closed", canMerge: false };
      await page.clock.fastForward(30_000);
      await expect(controls).toContainText("This PR was closed without merging.");
      const closed = calls;
      await page.clock.fastForward(300_000);
      assert.equal(calls, closed);
      readiness = { ...ready };
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(page.getByTestId("merge-linked-pr")).toBeEnabled();
      assert.equal(calls, closed + 1);
    }
  });
});

test("automatic PR refresh preserves review drafts and the commit being confirmed", { timeout: 120_000 }, async () => {
  await withFindingPrPage(async (page, base) => {
    let readiness = { ...ready }, calls = 0, delay = false;
    let release: () => void, started: () => void, finished: () => void;
    await page.route("**/pull-request-status", route => route.fulfill({ json: { status: "open" } }));
    await page.route("**/api/github-review/session", route => route.fulfill({ json: { login: "alex-github" } }));
    await page.route("**/pull-request-review-context", route => route.fulfill({ json: { login: "alex-github", headSha: sha, isAuthor: false } }));
    await routeMergeContext(page, () => readiness);
    await page.route("**/pull-request-readiness", async route => {
      calls++;
      const result = { ...readiness };
      if (delay) {
        delay = false; started();
        await new Promise<void>(resolve => { release = resolve; });
        await route.fulfill({ json: result }); finished();
      } else await route.fulfill({ json: result });
    });
    for (const view of ["findings", "next/findings"]) {
      readiness = { ...ready };
      await page.goto(`${base}/${view}/1`);
      await expect(page.getByTestId("merge-linked-pr")).toBeEnabled();
      delay = true;
      const pending = new Promise<void>(resolve => { started = resolve; });
      const complete = new Promise<void>(resolve => { finished = resolve; });
      readiness = { ...ready, headSha: "b".repeat(40), linkedHeadMatches: false, canMerge: false };
      await page.clock.fastForward(30_000); await pending;
      await page.getByTestId("review-linked-pr").click();
      const comment = page.getByRole("textbox", { name: "Review comment", exact: true });
      await comment.fill("Please keep the account filter when returning to the list.");
      release!(); await complete;
      await page.clock.fastForward(60_000);
      await expect(comment).toHaveValue("Please keep the account filter when returning to the list.");
      await expect(page.getByRole("dialog")).toContainText(sha);
      const paused = calls;
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      assert.equal(calls, paused);
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(page.getByTestId("merge-linked-pr")).toBeEnabled();
      readiness = { ...ready };
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(page.getByTestId("merge-linked-pr")).toBeEnabled();
      await page.getByTestId("merge-linked-pr").click();
      const confirming = calls;
      readiness = { ...ready, headSha: "c".repeat(40), linkedHeadMatches: false, canMerge: false };
      await page.clock.fastForward(60_000);
      await expect(page.getByRole("dialog")).toContainText(sha);
      assert.equal(calls, confirming);
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(page.getByTestId("merge-linked-pr")).toBeEnabled();
    }
  });
});

test("late PR readiness cannot overwrite a different finding after navigation", { timeout: 120_000 }, async () => {
  await withFindingPrPage(async (page, base) => {
    const releases: Array<() => void> = [];
    let started: () => void, completed = 0;
    const pending = new Promise<void>(resolve => { started = resolve; });
    const calls = { first: 0, second: 0 };
    await page.route("**/pull-request-status", route => route.fulfill({ json: { status: "open" } }));
    await routeMergeContext(page, () => ({ ...ready, canMerge: false }));
    await page.route("**/pull-request-readiness", async route => {
      if (route.request().url().includes("run_1/")) {
        calls.first++; started();
        await new Promise<void>(resolve => { releases.push(resolve); });
        await route.fulfill({ json: ready }); completed++;
      } else { calls.second++; await route.fulfill({ json: { ...ready, state: "conflicts", canMerge: false } }); }
    });
    await page.goto(`${base}/next/findings/1`); await pending;
    await page.locator('a[href="/next/findings/2"]').click();
    await expect(page.getByRole("heading", { name: "Follow-up task due date is not retained", exact: true })).toBeVisible();
    await expect(page.getByTestId("linked-pr-controls")).toContainText("Merge conflicts");
    const first = calls.first;
    for (const release of releases) release();
    await expect.poll(() => completed).toBe(first);
    const previous = calls.second;
    await page.clock.fastForward(30_000);
    await expect.poll(() => calls.second).toBeGreaterThan(previous);
    await expect(page.getByTestId("linked-pr-controls")).toContainText("Merge conflicts");
    await expect(page.getByTestId("merge-linked-pr")).toBeDisabled();
    assert.equal(calls.first, first);
  });
});

test("compact PR metadata exposes the diff breakdown, check proportions and distinct lifecycle states in both views", { timeout: 60_000 }, async () => {
  await withFindingPrPage(async (page, base) => {
    let status = { ...ready };
    await page.setViewportSize({ width: 1440, height: 900 });
    await routeMergeContext(page, () => status);
    await page.route("**/pull-request-readiness", route => route.fulfill({ json: status }));
    await page.context().route("https://github.com/northstar-labs/portal/pull/1/**", route => route.fulfill({ contentType: "text/html", body: "<title>GitHub checks</title>" }));
    for (const view of ["findings", "next/findings"]) {
      status = { ...ready };
      await page.goto(`${base}/${view}/1`);
      await expect(page.getByTestId("linked-pr-state")).toHaveText("Open");
      await expect(page.getByTestId("linked-pr-diff")).toHaveText("+452−274");
      await page.getByTestId("linked-pr-diff").hover();
      const diff = page.getByRole("dialog", { name: "Files changed", exact: true });
      await expect(diff).toBeVisible();
      for (const text of ["Implementation 23", "Tests 17", "Documentation 1", "+630", "−88"]) await expect(diff).toContainText(text);
      await expect(page.getByTestId("linked-pr-diff")).toHaveAttribute("href", "https://github.com/northstar-labs/portal/pull/1/files");
      for (const [category, path] of [["Implementation", "src/accounts/AccountFilters.tsx"], ["Tests", "tests/accounts/filters.spec.ts"], ["Documentation", "docs/accounts.md"]]) {
        const group = diff.locator("details").filter({ has: page.locator("summary").filter({ hasText: category }) });
        await expect(group.getByText(path, { exact: true })).toBeHidden();
        await group.locator("summary").press("Enter");
        await expect(group.getByText(path, { exact: true })).toBeVisible();
        const link = group.getByRole("link", { name: path, exact: true });
        const destination = `https://github.com/northstar-labs/portal/pull/1/files#diff-${createHash("sha256").update(path).digest("hex")}`;
        await expect(link).toHaveAttribute("href", destination);
        await expect(link).toHaveAttribute("target", "_blank");
        const opening = page.waitForEvent("popup");
        await link.click();
        const fileDiff = await opening;
        await fileDiff.waitForURL(destination);
        await fileDiff.close();
        await group.locator("summary").click();
        await expect(group.getByText(path, { exact: true })).toBeHidden();
      }
      await capturePrState(page, `${view.replaceAll("/", "-")}-diff-breakdown`);
      await page.getByTestId("linked-pr-checks").hover();
      const checks = page.getByRole("dialog", { name: /^Checks:/ });
      await expect(checks).toBeVisible();
      await expect(checks).toContainText("1 skipped or neutral");
      await expect(checks.getByRole("link", { name: /Build and test/ })).toHaveAttribute("href", "https://github.com/northstar-labs/portal/actions/runs/10");
      await expect(checks).toContainText("In progress · GitHub Actions");
      await expect(checks).toContainText("Preview is not needed");
      await expect(checks).toContainText("Showing 3 of 10 checks.");
      await checks.getByRole("link", { name: /Build and test/ }).hover();
      await expect(checks).toBeVisible();
      await expect(page.getByTestId("linked-pr-checks")).toHaveAttribute("href", "https://github.com/northstar-labs/portal/pull/1/checks");
      await expect(page.getByTestId("linked-pr-checks")).toHaveAttribute("target", "_blank");
      await expect(page.getByRole("link", { name: "View all checks on GitHub" })).toHaveCount(0);
      const opened = page.waitForEvent("popup");
      await page.getByTestId("linked-pr-checks").click();
      const github = await opened;
      await github.waitForURL("https://github.com/northstar-labs/portal/pull/1/checks");
      await github.close();
      await expect(checks).toBeHidden();
      await page.getByRole("heading", { level: 1 }).hover();
      await page.clock.runFor(250);
      await expect(checks).toBeHidden();
      await page.getByTestId("linked-pr-checks").hover();
      await expect(checks).toBeVisible();
      await page.getByRole("heading", { level: 1 }).hover();
      await page.clock.runFor(250);
      await expect(checks).toBeHidden();
      await page.getByTestId("linked-pr-diff").focus();
      await page.keyboard.press("Escape");
      await expect(diff).toBeHidden();
      await page.getByTestId("linked-pr-checks").focus();
      await expect(checks).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(checks).toBeHidden();
      await page.getByTestId("linked-pr-diff").focus();
      await page.getByTestId("linked-pr-checks").focus();
      await expect(checks).toBeVisible();
      await capturePrState(page, `${view.replaceAll("/", "-")}-checks-breakdown`);
      const freshness = page.getByTestId("linked-pr-status-freshness");
      const freshnessHint = freshness.locator("..").getByRole("tooltip");
      await freshness.hover();
      await expect(freshnessHint).toHaveCSS("opacity", "1");
      await freshness.click();
      await page.getByRole("heading", { level: 1 }).hover();
      await expect(freshnessHint).toHaveCSS("opacity", "0");
      await page.getByTestId("linked-pr-diff").focus();
      await freshness.focus();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Shift+Tab");
      await expect(freshnessHint).toHaveCSS("opacity", "1");
      for (const [state, pullRequestState] of [["draft", "draft"], ["closed", "closed"], ["merged", "merged"]] as const) {
        status = { ...ready, state, pullRequestState, canMerge: false };
        await page.reload();
        await expect(page.getByTestId("linked-pr-state")).toHaveText(pullRequestState[0].toUpperCase() + pullRequestState.slice(1));
        await expect(page.getByTestId("merge-linked-pr")).toHaveCount(0);
        await capturePrState(page, `${view.replaceAll("/", "-")}-${state}`);
      }
      status = { ...ready, checks: { passed: 0, failed: 0, pending: 0, skipped: 0, cancelled: 2, unknown: 1 }, canMerge: false };
      await page.reload();
      await expect(page.getByTestId("linked-pr-checks")).toHaveAccessibleName(/2 cancelled · 1 unknown or stale/);
      await expect(page.getByTestId("linked-pr-checks")).toHaveClass(/text-slate-500/);
      status = { ...ready };
      await page.reload();
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByTestId("linked-pr-diff").focus();
      await expect(diff).toBeVisible();
      const bounds = await diff.boundingBox();
      assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 390, "the complete hover breakdown fits the phone viewport");
      await capturePrState(page, `${view.replaceAll("/", "-")}-phone-diff`);
      await page.getByTestId("linked-pr-checks").focus();
      await expect(checks).toBeVisible();
      const checkBounds = await checks.boundingBox();
      assert.ok(checkBounds && checkBounds.x >= 0 && checkBounds.x + checkBounds.width <= 390 && checkBounds.y >= 0 && checkBounds.y + checkBounds.height <= 844, "the checks card fits the phone viewport");
      await page.setViewportSize({ width: 1440, height: 900 });
    }
  });
});

test("PR status menu changes stage, preserves errors and refreshes partial changes in both views", {timeout:60_000}, async () => {
  await withFindingPrPage(async (page, base) => {
    let status = { ...ready }, refuse = false, writes = 0;
    await routeMergeContext(page, () => status);
    await page.route("**/pull-request-readiness", route => route.fulfill({json:status}));
    await page.route("**/pull-request-state", route => {
      const body = route.request().postDataJSON(); writes++;
      assert.equal(body.expectedHeadSha,sha); assert.equal(body.expectedPullRequestUrl,"https://github.com/northstar-labs/portal/pull/1");
      assert.equal(body.expectedState,status.pullRequestState); assert.equal(body.reviewer, "alex-github");
      const state = body.state;
      if(refuse) {status={...ready,pullRequestState:"open"};return route.fulfill({status:403,json:{error:"GitHub refused the status change."}});}
      status={...ready,pullRequestState:state,state:state==="open"?"ready":state,canMerge:state==="open"};
      return route.fulfill({json:{state}});
    });
    for(const view of ["findings","next/findings"]) {
      status={...ready};refuse=false;
      await page.goto(`${base}/${view}/1`);
      await expect(page.getByTestId("linked-pr-state")).toHaveText("Open");
      for(const [value,label] of [["draft","Draft"],["closed","Closed"],["open","Open"]]) {
        await page.getByRole("button",{name:/Change pull request status/}).click();
        await page.getByRole("option",{name:label,exact:true}).click();
        await expect(page.getByTestId("linked-pr-state")).toHaveText(label);
      }
      status={...ready,pullRequestState:"closed",state:"closed",canMerge:false};
      await page.reload();await expect(page.getByTestId("linked-pr-state")).toHaveText("Closed");
      refuse=true;
      await page.getByRole("button",{name:/Change pull request status/}).click();
      await page.getByRole("option",{name:"Draft",exact:true}).click();
      await expect(page.getByRole("alert")).toContainText("GitHub refused the status change.");
      await expect(page.getByTestId("linked-pr-state")).toHaveText("Open");
      status={...ready,state:"merged",pullRequestState:"merged",canMerge:false};
      await page.reload();await expect(page.getByTestId("linked-pr-state")).toHaveText("Merged");
      await expect(page.getByRole("button",{name:/Change pull request status/})).toHaveCount(0);
    }
    assert.equal(writes,8);
  });
});

test("personal merge confirms the current head, repository method and explicit override, and tracks asynchronous results", { timeout: 90_000 }, async () => {
  await withFindingPrPage(async (page, base) => {
    const currentSha = "b".repeat(40), requestId = "630b9d5e-3f2a-4f7e-8b0c-2d5f9a8c1e42";
    let completed = false, queued = false, attempts = 0;
    await page.route("**/api/session", route => route.fulfill({ json: { authenticated:true, accessControl:true, authMode:"cloudflare-access", user:{email:"alex@example.invalid",role:"reviewer"} } }));
    await page.route("**/pull-request-readiness", route => route.fulfill({ json: { ...ready, headSha:currentSha, linkedHeadMatches:false, canMerge:false } }));
    await page.route("**/pull-request-merge-context*", route => route.fulfill({ json: {
      mergeContext:{login:"alex-github",headSha:currentSha,canMerge:!queued,canBypass:true,methods:["merge","rebase"],reason:null,queued},
      ...(route.request().url().includes("requestId=") ? {mergeResult:{status:completed?"failed":"pending",requestId,message:"Required deployment approval is missing."}} : {})
    } }));
    await page.route("**/merge-pull-request", route => {
      attempts++;
      assert.deepEqual(route.request().postDataJSON(),{expectedHeadSha:currentSha,expectedPullRequestUrl:"https://github.com/northstar-labs/portal/pull/1",reviewer:"alex-github",method:"rebase",bypassRules:true});
      queued = attempts % 2 === 0;
      return route.fulfill({json:{mergeResult:queued?{status:"enqueued"}:{status:"pending",requestId}}});
    });
    for (const view of ["findings","next/findings"]) {
      queued=false; completed=false;
      await page.goto(`${base}/${view}/1`);
      await expect(page.getByTestId("merge-linked-pr")).toBeEnabled();
      await expect(page.getByTestId("review-linked-pr")).toBeVisible();
      for (const outcome of ["failed","enqueued"]) {
        await page.getByTestId("merge-linked-pr").click();
        const dialog=page.getByRole("dialog");
        await expect(dialog).toContainText(currentSha);
        await expect(dialog).toContainText("@alex-github");
        await expect(page.getByRole("checkbox",{name:"Override branch requirements",exact:true})).not.toBeChecked();
        await page.getByRole("button",{name:"Merge method",exact:true}).click();
        await page.getByRole("option",{name:"Rebase and merge",exact:true}).click();
        await page.getByRole("checkbox",{name:"Override branch requirements",exact:true}).check();
        await page.getByTestId("confirm-merge-linked-pr").click();
        if(outcome==="failed") {
          await expect(page.getByTestId("linked-pr-controls")).toContainText("GitHub is processing the merge");
          completed=true; await page.clock.fastForward(5000);
          await expect(page.getByRole("alert")).toContainText("Required deployment approval is missing.");
          await expect(page.getByTestId("merge-linked-pr")).toBeEnabled();
        } else await expect(page.getByTestId("linked-pr-controls")).toContainText("Added to GitHub’s merge queue.");
        await expect(page.getByText("Merged",{exact:true})).toHaveCount(0);
      }
    }
  });
});

test("read-only members see PR metadata without personal authorization or manual actions", async () => {
  await withFindingPrPage(async (page, base) => {
    let personal = 0;
    await page.route("**/api/session", route => route.fulfill({ json: { authenticated: true, accessControl: true, authMode: "cloudflare-access", user: { email: "reader@example.invalid", role: "read_only" } } }));
    await page.route("**/pull-request-readiness", route => route.fulfill({ json: ready }));
    await page.route("**/pull-request-merge-context*", route => { personal++; return route.fulfill({ json: { mergeContext: null } }); });
    for (const view of ["findings", "next/findings"]) {
      await page.goto(`${base}/${view}/1`);
      await expect(page.getByTestId("linked-pr-state")).toHaveText("Open");
      await expect(page.getByTestId("merge-linked-pr")).toHaveCount(0);
      await expect(page.getByTestId("review-linked-pr")).toHaveCount(0);
      await expect(page.getByLabel("Change pull request status")).toHaveCount(0);
    }
    assert.equal(personal, 0);
  });
});

test("reopening a PR without a personal session starts OAuth and never writes as the installation", async () => {
  await withFindingPrPage(async (page, base) => {
    let writes = 0;
    const message = "Personal GitHub authorization is not configured for this deployment.";
    await page.route("**/pull-request-readiness", route => route.fulfill({ json: { ...ready, state: "closed", pullRequestState: "closed", canMerge: false } }));
    await page.route("**/pull-request-merge-context*", route => route.fulfill({ json: { mergeContext: null } }));
    await page.route("**/pull-request-state", route => { writes++; return route.abort(); });
    await page.route("**/api/github-review/connect", route => {
      assert.equal(route.request().postDataJSON().returnTo, new URL(page.url()).pathname);
      return route.fulfill({ status: 409, json: { error: message } });
    });
    for (const view of ["findings", "next/findings"]) {
      await page.goto(`${base}/${view}/1`);
      await page.getByRole("button", { name: /Change pull request status/ }).click();
      await page.getByRole("option", { name: "Open", exact: true }).click();
      await expect(page.getByRole("alert")).toContainText(message);
      await expect(page.getByTestId("linked-pr-state")).toHaveText("Closed");
    }
    assert.equal(writes, 0);
  });
});

test("both Settings views reconnect the chosen GitHub account without running the installer", { timeout: 60000 }, async () => {
  await withCatalogServer(async base => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      if (process.env.BUGSPRAY_RECONNECT_COVERAGE) await page.coverage.startJSCoverage({ resetOnNavigation: false });
      const settings = { ...await (await fetch(base + "/api/settings")).json() as object, githubAppAvailable: true,
        githubReconnectAvailable: true, githubConnected: false };
      const org = { id: 42, account: "example-org" };
      let reconnects = 0, repositoryLoads = 0, refused = false;
      await page.route("**/api/settings", route => route.fulfill({ json: settings }));
      await page.route("**/api/integrations/github/installations", route => route.fulfill({ json: { installations: [{ id: 7, account: "personal" }, org] } }));
      await page.route("**/api/integrations/github/reconnect", route => {
        assert.equal(route.request().method(), "POST");
        assert.deepEqual(route.request().postDataJSON(), org);
        if (!refused) {
          refused = true;
          return route.fulfill({ status: 409, json: { error: "Installation unavailable" } });
        }
        reconnects++;
        return route.fulfill({ json: { ...settings, githubConnected: true, githubAccount: org.account } });
      });
      await page.route("**/api/integrations/github/repositories", route => {
        repositoryLoads++;
        return route.fulfill({ json: { repositories: [{ id: 10, fullName: "example-org/site" }] } });
      });
      for (const path of ["/settings", "/next/settings?section=integrations"]) {
        await page.goto(base + path);
        const reconnect = page.getByRole("button", { name: "Reconnect example-org" });
        await expect(page.getByRole("button", { name: "Reconnect personal" })).toBeVisible();
        await expect(page.getByRole("button", { name: /Install (GitHub app|for another account)/ })).toBeVisible();
        if (!refused) {
          await reconnect.click();
          await expect(page.getByText("Installation unavailable")).toBeVisible();
          await expect(reconnect).toBeEnabled();
        }
        await reconnect.click();
        await expect(page.getByText(/Reconnected example-org/)).toBeVisible();
        await expect(reconnect).toHaveCount(0);
        await expect.poll(() => repositoryLoads).toBe(reconnects);
        assert.equal(page.url(), base + path);
      }
      assert.equal(reconnects, 2);
      if (process.env.BUGSPRAY_RECONNECT_COVERAGE) await fs.writeFile(process.env.BUGSPRAY_RECONNECT_COVERAGE,
        JSON.stringify((await page.coverage.stopJSCoverage()).filter(entry => /\/(App.tsx|settings-state.ts|next\/settings.tsx)$/.test(entry.url))));
    } finally { await browser.close(); }
  }, false, true);
});
