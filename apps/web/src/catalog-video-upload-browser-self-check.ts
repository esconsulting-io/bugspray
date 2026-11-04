import assert from "node:assert/strict";
import { chromium,expect as baseExpect } from "@playwright/test";
// Multipart uploads include hashing and several 20 MiB requests on shared CI runners.
const expect=baseExpect.configure({timeout:30_000});
import { writeFile,mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { withCatalogServer } from "../../server/src/catalog-api-self-check.js";
import { createTransferWorkflow } from "../../server/src/catalog-video-transfer-api-self-check.js";
import { largeVideoBytes } from "../../server/src/catalog-video-transfer-self-check.js";
import type { CatalogVideoUploadStatus } from "../../shared/catalog-video-transfers.js";
import type { WorkflowDetail } from "../../shared/catalog.js";
const screenshots=process.env.CATALOG_QA_OUTPUT||path.join(tmpdir(),"bugspray-catalog-video-transfer-browser");await mkdir(screenshots,{recursive:true});
await withCatalogServer(async(base,directory)=>{
 const workflow=await createTransferWorkflow(base,"Resumable browser review"),file=path.join(directory,"large-reference.mp4");await writeFile(file,await largeVideoBytes());
 const browser=await chromium.launch();
 try{
  const page=await browser.newPage({viewport:{width:1280,height:1000}});
  let mode:"fail"|"pause"|"normal"="fail",firstPartRequests=0,uploadId="",entered!:()=>void,release!:()=>void;
  let blocked=new Promise<void>(r=>{entered=r;}),paused=new Promise<void>(r=>{release=r;});
  page.on("request",request=>{if(request.method()==="PUT"&&request.url().endsWith("/parts/1")){firstPartRequests++;uploadId=new URL(request.url()).pathname.split("/").at(-3)!;}});
  await page.route("**/video-uploads/*/parts/2",async route=>{
   if(mode==="fail"){mode="normal";await route.fulfill({status:503,contentType:"application/json",body:JSON.stringify({error:"Synthetic interrupted transfer. Retry this upload."})});}
   else if(mode==="pause"){entered();await paused;try{await route.abort("aborted");}catch{/* The browser may already have aborted this request. */}}
   else await route.continue();
  });
  await page.goto(workflow.url);
  await expect(page.getByRole("heading",{name:"Resumable video example",exact:true})).toBeVisible();
  await page.getByLabel("Video title",{exact:true}).fill("Browser large reference");
  await page.getByLabel("Video note (optional)").fill("Preserve this explanatory note");
  await page.getByLabel("Reference video file").setInputFiles(file);
  await page.getByRole("button",{name:"Attach reference video",exact:true}).click();
  await expect(page.getByRole("alert")).toContainText("preserved");
  await expect(page.getByLabel("Video title",{exact:true})).toHaveValue("Browser large reference");
  await expect(page.getByLabel("Video note (optional)")).toHaveValue("Preserve this explanatory note");
  let status=await(await fetch(`${base}/api/product-workflows/${workflow.workflowId}/video-uploads/${uploadId}`)).json() as CatalogVideoUploadStatus;
  assert.deepEqual(status.parts.map(p=>p.partNumber),[1]);assert.equal(firstPartRequests,1);
  await page.getByRole("button",{name:"Attach reference video",exact:true}).click();
  await expect(page.getByRole("heading",{name:"Browser large reference",exact:true})).toBeVisible();
  assert.equal(firstPartRequests,1,"retry resumes the existing upload instead of resending part one");
  const firstVideo=page.getByRole("region",{name:"Reference video: Browser large reference"}).locator("[data-video-player]");
  await expect.poll(()=>firstVideo.locator("video").first().evaluate(v=>(v as HTMLVideoElement).duration)).toBeGreaterThan(0);
  await firstVideo.focus();await page.keyboard.press("k");await expect.poll(()=>firstVideo.locator("video").first().evaluate(v=>(v as HTMLVideoElement).currentTime)).toBeGreaterThan(.1);await page.keyboard.press("k");
  await page.getByLabel("Video title",{exact:true}).fill("Cancelled and resumed reference");
  await page.getByLabel("Video note (optional)").fill("Draft survives cancellation and reload");
  await page.getByLabel("Reference video file").setInputFiles(file);
  mode="pause";blocked=new Promise<void>(r=>{entered=r;});paused=new Promise<void>(r=>{release=r;});
  await page.getByRole("button",{name:"Attach reference video",exact:true}).click();await blocked;
  await expect(page.getByRole("progressbar",{name:"Video upload progress"})).toHaveAttribute("value",String(20*1024*1024));
  await page.screenshot({path:path.join(screenshots,"transfer-progress.png"),animations:"disabled"});
  await page.getByRole("button",{name:"Cancel transfer",exact:true}).click();
  await expect(page.getByRole("alert")).toContainText("cancelled");release();mode="normal";
  await expect(page.getByLabel("Video title",{exact:true})).toHaveValue("Cancelled and resumed reference");
  await page.reload();
  await expect(page.getByLabel("Video title",{exact:true})).toHaveValue("Cancelled and resumed reference");
  await expect(page.getByLabel("Video note (optional)")).toHaveValue("Draft survives cancellation and reload");
  await expect(page.getByText(/Resumable transfer: large-reference.mp4/)).toBeVisible();
  await page.getByLabel("Reference video file").setInputFiles(file);
  await page.getByRole("button",{name:"Attach reference video",exact:true}).click();
  await expect(page.getByRole("heading",{name:"Cancelled and resumed reference",exact:true})).toBeVisible();
  assert.equal(firstPartRequests,2,"a reloaded page verifies and resumes its owned previous parts");
  const saved=await(await fetch(`${base}/api/product-workflows/${workflow.workflowId}`)).json() as WorkflowDetail;
  assert.equal(saved.definition.behavior,"Read the synthetic view");assert.equal(saved.definition.videos.length,2);assert.equal(saved.definition.videos[0].sizeBytes,26*1024*1024);
  // A server commit followed by a lost HTTP response must replay after a page reload.
  let loseAttachmentResponse=true;
  await page.route("**/api/product-workflows/*/videos",async route=>{
    if(loseAttachmentResponse&&route.request().method()==="POST"){loseAttachmentResponse=false;await route.fetch();await route.abort("failed");}else await route.continue();
  });
  await page.getByLabel("Video title",{exact:true}).fill("Lost attachment response");
  await page.getByLabel("Reference video file").setInputFiles(file);
  await page.getByRole("button",{name:"Attach reference video",exact:true}).click();
  await expect(page.getByRole("alert")).toContainText("preserved");
  const committed=await(await fetch(`${base}/api/product-workflows/${workflow.workflowId}`)).json() as WorkflowDetail;assert.equal(committed.definition.videos.length,3);
  await page.reload();await expect(page.getByLabel("Video title",{exact:true})).toHaveValue("Lost attachment response");
  await page.getByLabel("Reference video file").setInputFiles(file);
  await page.getByRole("button",{name:"Attach reference video",exact:true}).click();
  await expect(page.getByText(/Resumable transfer: large-reference.mp4/)).toHaveCount(0);
  const replayed=await(await fetch(`${base}/api/product-workflows/${workflow.workflowId}`)).json() as WorkflowDetail;
  assert.equal(replayed.version,committed.version);assert.equal(replayed.definition.videos.length,3);assert.equal(firstPartRequests,3);
  await page.screenshot({path:path.join(screenshots,"transfer-completed.png"),animations:"disabled"});
  await page.setViewportSize({width:390,height:844});
  await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth ? null : {
    viewport:window.innerWidth,width:document.documentElement.scrollWidth,
    overflowing:Array.from(document.querySelectorAll("body *")).filter(e=>e.getBoundingClientRect().right>window.innerWidth).map(e=>({tag:e.tagName,class:e.className,width:e.getBoundingClientRect().width})).slice(-12),
  })).toBeNull();
  await page.screenshot({path:path.join(screenshots,"transfer-narrow.png"),animations:"disabled"});
 }finally{await browser.close();}
},false,true);
console.log(`Resumable video browser progress, retry, cancel, reload/resume, draft retention and playable multi-part recording passed: ${screenshots}`);
