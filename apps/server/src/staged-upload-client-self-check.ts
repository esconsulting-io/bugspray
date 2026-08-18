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
