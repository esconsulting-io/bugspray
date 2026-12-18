import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { chromium, expect } from "@playwright/test";
import { withCatalogServer } from "../../server/src/catalog-api-self-check.js";

test("finding PR controls confirm, cancel, retain refusals and isolate late responses on navigation", async () => {
  await withCatalogServer(async (base, directory) => {
    const db = new DatabaseSync(`${directory}/qa.sqlite`);
    const now = new Date().toISOString(), sha = "7b9a4c2e6d1f8a3b5c0d9e2f4a6b8c1d3e5f7a9b";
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
      if (process.env.BUGSPRAY_PR_REVIEW_COVERAGE) await page.coverage.startJSCoverage({ resetOnNavigation: false });
      let calls = 0, refuse = false, delayed = true, updateCalls = 0;
      let readiness = { state: "ready", reviewDecision: null as string | null, headSha: sha, baseBranch: "main", linkedHeadMatches: true, canMerge: true, canUpdate: false };
      let release: (() => void) | undefined;
      let started: (() => void) | undefined;
      const pending = new Promise<void>(resolve => { started = resolve; });
      await page.route("**/pull-request-status", route => route.fulfill({ json: { status: "open" } }));
      await page.route("**/pull-request-readiness", route => route.fulfill({ json: readiness }));
      await page.route("**/update-pull-request", async route => {
        updateCalls++;
        assert.equal(route.request().postDataJSON().expectedHeadSha, readiness.headSha);
        await route.fulfill({ status: 202, json: { status: "updating" } });
      });
      await page.route("**/merge-pull-request", async route => {
        calls++;
        assert.equal(route.request().postDataJSON().expectedHeadSha, sha);
        if (refuse) return route.fulfill({ status: 409, json: { error: "The PR commit changed. Link the current commit before merging." } });
        if (!delayed) return route.fulfill({ json: { status: "merged" } });
        started?.();
        await new Promise<void>(resolve => { release = resolve; });
        await route.fulfill({ json: { status: "merged" } });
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
      // The classic surface reuses the same controls and hides merging for non-admin sessions.
      await page.route("**/api/session", route => route.fulfill({ json: { authenticated: true, accessControl: true, authMode: "cloudflare-access", user: { email: "sam@example.invalid", role: "reviewer" } } }));
      await page.goto(`${base}/findings/2`);
      await expect(page.getByRole("link", { name: "northstar-labs/portal PR 2", exact: true })).toBeVisible();
      await expect(page.getByTestId("merge-linked-pr")).toHaveCount(0);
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
        await page.getByTestId("update-linked-pr").click();
        await expect(page.getByRole("dialog")).toContainText("Link and verify the new commit");
        await page.getByRole("button", { name: "Cancel", exact: true }).click();
        await page.getByTestId("update-linked-pr").click();
        await page.getByTestId("confirm-update-linked-pr").click();
        await expect(page.getByTestId("linked-pr-controls")).toContainText("GitHub accepted the branch update");
        await expect(page.getByTestId("update-linked-pr")).toBeDisabled();
        readiness = { ...readiness, state: "ready", reviewDecision: null, canUpdate: false, linkedHeadMatches: false, headSha: "b".repeat(40) };
        await page.getByTestId("refresh-linked-pr").click();
        await expect(page.getByTestId("linked-pr-controls")).toContainText("Verification required");
        await expect(page.getByTestId("merge-linked-pr")).toBeDisabled();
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
          if(process.env.BUGSPRAY_PR_REVIEW_SCREENSHOTS) {
            await fs.mkdir(process.env.BUGSPRAY_PR_REVIEW_SCREENSHOTS,{recursive:true});
            await page.screenshot({path:`${process.env.BUGSPRAY_PR_REVIEW_SCREENSHOTS}/${view.replace("/","-")}-${event.toLowerCase()}.png`,fullPage:false,animations:"disabled"});
          }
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
        if(process.env.BUGSPRAY_PR_REVIEW_SCREENSHOTS) await page.screenshot({path:`${process.env.BUGSPRAY_PR_REVIEW_SCREENSHOTS}/${view.replace("/","-")}-author.png`,fullPage:false,animations:"disabled"});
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
      if (process.env.BUGSPRAY_PR_REVIEW_COVERAGE) await fs.writeFile(process.env.BUGSPRAY_PR_REVIEW_COVERAGE, JSON.stringify(await page.coverage.stopJSCoverage()));
      assert.equal(updateCalls, 2);
    } finally { await browser.close(); }
  }, false, true);
});
