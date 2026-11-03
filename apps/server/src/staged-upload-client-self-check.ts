import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  isRemoteBugsprayUrl,
  prepareUpload,
  uploadMimeType,
  uploadStagedFiles
} from "./staged-upload-client.js";

const directory = await mkdtemp(path.join("/tmp", "bugspray-staged-upload-"));
try {
  const filePath = path.join(directory, "evidence.webm");
  await writeFile(filePath, "abcdefgh");
  const file = await prepareUpload("video", filePath);
  assert.equal(file.mimeType, "video/webm");
  assert.equal(file.sizeBytes, 8);
  assert.equal(isRemoteBugsprayUrl(new URL("https://syncly.bugspray.io")), true);
  assert.equal(isRemoteBugsprayUrl(new URL("http://127.0.0.1:3737")), false);
  assert.equal(isRemoteBugsprayUrl(new URL("http://[::1]:3737")), false);
  assert.equal(uploadMimeType("consoleLog", "console.json"), "application/json");
  assert.throws(() => uploadMimeType("video", "evidence.mov"), /unsupported extension/);

  const parts: string[] = [];
  const calls: string[] = [];
  const uploadIds = await uploadStagedFiles(async (pathname, init) => {
    calls.push(`${init?.method || "GET"} ${pathname}`);
    if (pathname === "/uploads") return { id: "upload_test", partSize: 3 };
    if (pathname.includes("/parts/")) {
      assert.ok(init?.body instanceof Blob);
      parts.push(Buffer.from(await init.body.arrayBuffer()).toString());
      return { etag: `part-${parts.length}` };
    }
    if (pathname.endsWith("/complete")) return { id: "upload_test", sizeBytes: 8 };
    throw new Error(`Unexpected path: ${pathname}`);
  }, [file]);
  assert.deepEqual(uploadIds, ["upload_test"]);
  assert.deepEqual(parts, ["abc", "def", "gh"]);
  assert.deepEqual(calls, [
    "POST /uploads",
    "PUT /uploads/upload_test/parts/1",
    "PUT /uploads/upload_test/parts/2",
    "PUT /uploads/upload_test/parts/3",
    "POST /uploads/upload_test/complete"
  ]);
  await assert.rejects(() => prepareUpload("video", "relative.webm"), /path must be absolute/);
  console.log("staged upload client self-check passed");
} finally {
  await rm(directory, { recursive: true, force: true });
}

// The catalog opts in explicitly; finding staging above retains its original contract.
const { CATALOG_VIDEO_PART_BYTES: catalogPart, CATALOG_VIDEO_STAGED_MAX_BYTES: ceiling } = await import("../../shared/catalog-video-transfers.js");
const { open: openSparse } = await import("node:fs/promises");
const sparseDirectory = await mkdtemp(path.join("/tmp","bugspray-catalog-bridge-"));
try {
  const filePath = path.join(sparseDirectory,"large.mp4"), handle = await openSparse(filePath,"w");
  await handle.truncate(ceiling); await handle.close();
  const prepared = await prepareUpload("video",filePath), base = "/product-workflows/workflow-test/video-uploads", calls: string[] = [];
  let chunks = 0, highestAllocation = 0;
  const ids = await uploadStagedFiles(async (pathname,init) => {
    calls.push(`${init?.method||"GET"} ${pathname}`);
    if(pathname===base) { const body=JSON.parse(String(init?.body)); assert.equal(body.requestId,"catalog-bridge-request"); assert.equal(body.sizeBytes,ceiling); assert.equal(body.field,undefined); return {id:"catalog-upload",partSize:catalogPart}; }
    if(init?.method==="PUT") { assert.ok(init.body instanceof Blob); highestAllocation=Math.max(highestAllocation,init.body.size); assert.equal(init.body.size,catalogPart); chunks++; return {}; }
    if(pathname.endsWith("/complete")) return {state:"completed"};
    return {state:"pending",parts:[]};
  },[prepared],{catalogBasePath:base,requestId:"catalog-bridge-request"});
  assert.deepEqual(ids,["catalog-upload"]); assert.equal(chunks,25); assert.equal(highestAllocation,catalogPart);
  assert.ok(calls.every(c=>c.includes(base))); assert.equal(calls.at(-1),`POST ${base}/catalog-upload/complete`);
  await assert.rejects(uploadStagedFiles(async()=>{throw new Error("must not send");},[{...prepared,sizeBytes:ceiling+1}],{catalogBasePath:base,requestId:"too-big"}),/500 MiB/);
  const shortHandle=await openSparse(filePath,"r+"); await shortHandle.truncate(catalogPart+1); await shortHandle.close();
  const short=await prepareUpload("video",filePath); let uploads=0;
  const zeroDigest=Buffer.from(await crypto.subtle.digest("SHA-256",Buffer.alloc(catalogPart))).toString("hex");
  await uploadStagedFiles(async(pathname,init)=>{
    if(pathname===base)return{id:"resume",partSize:catalogPart};
    if(init?.method==="PUT"){uploads++;assert.match(pathname,/parts\/2$/);assert.ok(init.body instanceof Blob);assert.equal(init.body.size,1);return{};}
    if(pathname.endsWith("/complete"))return{};
    return{state:"pending",parts:[{partNumber:1,sizeBytes:catalogPart,contentHash:zeroDigest}]};
  },[short],{catalogBasePath:base,requestId:"resume"});
  assert.equal(uploads,1,"resuming does not resend a verified uploaded part");
  console.log("Catalog bridge: 500-MiB sparse boundary, 20-MiB bounded reads, default finding paths and resume passed");
} finally {await rm(sparseDirectory,{recursive:true,force:true});}
