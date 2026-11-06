import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { chromium, expect } from "@playwright/test";
import { withCatalogServer } from "../../server/src/catalog-api-self-check.js";
import type { CandidateInventoryList, CandidateInventoryView } from "../../shared/suite-inventory-import.js";

// UI fixtures stay inside an isolated local browser; no provider calls or test execution.
const manifest = JSON.parse(await readFile(new URL("../../../docs/examples/suite-manifest.v1.json", import.meta.url), "utf8"));
const output = process.env.SUITE_CATALOG_QA_OUTPUT || path.join(tmpdir(), "bugspray-suite-catalog-qa");
await mkdir(output, { recursive: true });
await withCatalogServer(async base => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {origin:base});
    let failure = false;
    let view: CandidateInventoryView = {
      status: "ready", freshness: "current", checkedAt: "2026-11-03T13:18:00Z",
      candidateCommit: "a".repeat(40), manifestPath: ".bugspray/suites.json", manifestDigest: "b".repeat(64),
      scope: { workspaceId: "synthetic", repository: "example/app", productId: manifest.productId },
      inventory: { id: "synthetic", workspaceId: "synthetic", repository: "example/app", productId: manifest.productId,
        candidateCommit: "a".repeat(40), manifestPath: ".bugspray/suites.json", manifestDigest: "b".repeat(64),
        importedAt: "2026-11-03T13:18:00Z", manifest, catalogResolution: "not_requested" }
    };
    let overview: CandidateInventoryList = {
      status: "enabled", scope: view.scope, manifestPath: view.manifestPath,
      candidates: ["ready", "missing", "invalid"].map((status, i) => ({ candidateCommit: String.fromCharCode(97+i).repeat(40), pullRequestNumber: 412-i, status, checkedAt: "2026-11-03T13:18:00Z" }))
    };
    let pendingOverview: Promise<void> | null = null;
    await page.route("**/api/products/*", route => route.fulfill({ json: { name: "Synthetic product" } }));
    await page.route("**/api/suite-inventories**", async route => {
      const isOverview = new URL(route.request().url()).pathname === "/api/suite-inventories";
      if (isOverview && pendingOverview) await pendingOverview;
      return failure
        ? route.fulfill({ status: 503, json: { error: "Synthetic read failure" } })
        : route.fulfill({ json: isOverview ? overview : view });
    });
    await page.goto(`${base}/suite-inventory`);
    await expect(page.getByText("Product Synthetic product")).toBeVisible();
    const heading = await page.locator(".catalog-page-heading").boundingBox();
    assert.ok(heading);
    assert.equal(heading.x, 272); assert.equal(heading.y, 118);
    assert.ok(heading.height >= 78, "The editorial heading must leave room for its description");
    const headingGrowth = heading.height - 78;
    for (const [selector, x, y, height] of [
      [".suite-binding",272,248,62], [".suite-help-link",272,213,20],
      [".suite-snapshots+.suite-footnote",272,762,23], [".suite-snapshot-columns",272,433,42], [".suite-snapshot-row:not(.suite-snapshot-columns)",272,475,78]
    ] as const) {
      const bounds=await page.locator(selector).first().boundingBox(); assert.ok(bounds);
      assert.equal(bounds.x,x); assert.equal(bounds.y,y + headingGrowth); assert.equal(bounds.height,height);
    }
    await page.screenshot({ path: path.join(output,"17-snapshots.png"), animations: "disabled" });
    const help=page.getByRole("button",{name:"How test suites connect"}); await help.click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.screenshot({ path:path.join(output,"25-help.png"),animations:"disabled" });
    // Classic Linux scrollbars reserve a gutter; macOS overlay scrollbars do not.
    const overlay=await page.locator(".afui-modal-host").boundingBox(); assert.ok(overlay);
    assert.equal(overlay.x,0); assert.equal(overlay.y,0); assert.equal(overlay.height,900);
    const layoutWidth=overlay.width;
    assert.deepEqual(await page.getByRole("dialog").boundingBox(),{x:(layoutWidth-680)/2,y:106,width:680,height:688});
    await page.keyboard.press("Escape"); await expect(page.getByRole("dialog")).toHaveCount(0); await expect(help).toBeFocused();
    await page.getByRole("link",{name:/PR #412/}).click();
    assert.equal(new URL(page.url()).searchParams.get("repository"),"example/app");
    await expect(page.getByRole("button",{name:/Synthetic saved-view round trip/})).toBeVisible();
    await expect(page.getByText("Current when checked",{exact:true})).toBeVisible();
    assert.equal((await page.locator(".suite-declared-row").first().boundingBox())?.y,483 + headingGrowth);
    await page.mouse.move(20,400);
    await page.screenshot({path:path.join(output,"18-candidate.png"),animations:"disabled"});
    await page.getByRole("button",{name:"Full commit",exact:true}).click();
    assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),"a".repeat(40));
    await page.getByRole("button",{name:"SHA-256",exact:true}).click();
    assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),"b".repeat(64));
    const suite=page.getByRole("button",{name:/Synthetic saved-view round trip/}); await suite.click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.screenshot({path:path.join(output,"19-declaration.png"),animations:"disabled"});
    assert.deepEqual(await page.getByRole("dialog").boundingBox(),{x:layoutWidth-624,y:0,width:624,height:900});
    await expect(page.getByRole("link",{name:"View manifest at this commit"})).toHaveAttribute("href",`https://github.com/example/app/blob/${"a".repeat(40)}/.bugspray/suites.json`);
    await expect(page.getByRole("dialog").locator("input,form,select")).toHaveCount(0);
    await page.keyboard.press("Escape"); await expect(suite).toBeFocused();
    for (const fresh of ["superseded","unverified"]) {
      view={...view,freshness:fresh}; await page.getByRole("button",{name:"Refresh status",exact:true}).click();
      await expect(page.getByText(fresh === "superseded" ? "Historical candidate" : "Freshness unknown",{exact:true})).toBeVisible();
      await expect(suite).toBeVisible();
    }
    for (const status of ["missing","invalid","not_imported","disabled","configuration_error","scope_mismatch","provider_unavailable"]) {
      view={...view,status,inventory:null,reason:`Synthetic ${status} detail`};
      await page.getByRole("button",{name:"Refresh status",exact:true}).click();
      await expect(page.getByRole("alert")).toHaveText(`Synthetic ${status} detail`);
      await expect(page.locator(".suite-declared-row")).toHaveCount(0);
    }
    failure=true; await page.getByRole("button",{name:"Refresh status",exact:true}).click();
    await expect(page.getByRole("alert")).toHaveText("Synthetic read failure"); failure=false;
    await page.getByRole("button",{name:"Try again"}).click(); await expect(page.getByRole("alert")).toHaveText("Synthetic provider_unavailable detail");
    await page.setViewportSize({width:390,height:844}); await page.goto(`${base}/suite-inventory`);
    await expect(help).toBeVisible();
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth));
    // Overview states without repository scope must reserve room for the learning link too.
    // Candidate-only notice checks above cannot detect this list-page overlap.
    async function expectOverviewClearance() {
      const link = await help.boundingBox();
      const content = await page.locator(".suite-binding, .suite-notice, .suite-loading").first().boundingBox();
      assert.ok(link && content);
      assert.ok(content.y >= link.y + link.height + 15, "Inventory content must leave space below the learning link");
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth));
    }
    for (const width of [1440,390]) {
      await page.setViewportSize({width,height:width === 1440 ? 900 : 844});
      for (const status of ["disabled","configuration_error","provider_unavailable"]) {
        overview={status,candidates:[]};
        await page.goto(`${base}/suite-inventory`);
        await expect(page.locator(".suite-notice h2")).toBeVisible();
        await expectOverviewClearance();
        if (status === "disabled") {
          await page.screenshot({path:path.join(output,`overview-disabled-${width}.png`),animations:"disabled"});
          await help.click();
          await expect(page.getByRole("dialog",{name:"How test suites connect"})).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(help).toBeFocused();
        }
      }
      overview={status:"enabled",scope:view.scope,manifestPath:view.manifestPath,candidates:[]};
      await page.goto(`${base}/suite-inventory`);
      await expect(page.getByRole("heading",{name:"No candidate imports yet.",exact:true})).toBeVisible();
      await expectOverviewClearance();
      failure=true;
      await page.getByRole("button",{name:"Refresh",exact:true}).click();
      await expect(page.getByRole("alert")).toHaveText("Synthetic read failure");
      await expectOverviewClearance();
      failure=false;
      let releaseOverview!: () => void;
      pendingOverview=new Promise<void>(resolve=>{releaseOverview=resolve;});
      await page.goto(`${base}/suite-inventory`,{waitUntil:"domcontentloaded"});
      await expect(page.getByRole("status",{name:"Loading suite inventory"})).toBeVisible();
      await expectOverviewClearance();
      releaseOverview(); pendingOverview=null;
      await expect(page.getByRole("heading",{name:"No candidate imports yet.",exact:true})).toBeVisible();
    }
    console.log(`Suite catalog browser checks passed; screenshots: ${output}`);
  } finally { await browser.close(); }
}, false, true);
