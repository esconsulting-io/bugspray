import { openAsBlob } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  isRemoteBugsprayUrl,
  prepareUpload,
  type PreparedUpload,
  type UploadField,
  uploadStagedFiles
} from "./staged-upload-client.js";

const API_REQUEST_TIMEOUT_MS = 120_000;
const LOCAL_SUBMISSION_TIMEOUT_MS = 10 * 60 * 1000;

const args = new Map<string, string>();
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index];
  const value = process.argv[index + 1];
  if (!key?.startsWith("--") || !value) continue;
  args.set(key.slice(2), value);
}

function required(name: string) {
  const value = args.get(name);
  if (!value) throw new Error(`Missing --${name}`);
  return value;
}

function optionalBoolean(name: string) {
  const value = args.get(name);
  if (value === undefined) return undefined;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`--${name} must be true or false`);
}

async function fileOrText(value: string) {
  try {
    const stat = await fs.stat(value);
    if (stat.isFile()) return fs.readFile(value, "utf8");
  } catch {
    // Plain text is allowed for small one-off submissions.
  }
  return value;
}

const metadata = {
  title: required("title"),
  description: await fileOrText(required("description")),
  analysis: await fileOrText(required("analysis")),
  analysisConfidence: required("analysis-confidence"),
  url: required("url"),
  severity: Number(required("severity")),
  reproSteps: JSON.parse(await fileOrText(required("steps"))) as string[],
  tags: args.get("tags") ? JSON.parse(await fileOrText(args.get("tags")!)) as string[] : [],
  agentName: args.get("agent") || "qa-submit",
  sourceRunId: args.get("sourceRunId") || null,
  appBaseUrl: args.get("appBaseUrl") || null,
  notifySlack: optionalBoolean("notifySlack")
};

const fileArguments: Array<[UploadField, string | undefined]> = [
  ["video", args.get("video")],
  ["trace", args.get("trace")],
  ["consoleLog", args.get("console")],
  ["networkLog", args.get("network")],
  ["reproScript", args.get("repro")]
];
const files = await Promise.all(fileArguments.flatMap(([field, filePath]) =>
  filePath ? [prepareUpload(field, path.resolve(filePath))] : []
));
const findingsUrl = new URL(process.env.QA_SUITE_URL || "http://localhost:3737/api/findings");
const headers: Record<string, string> = {};
if (process.env.QA_SUITE_TOKEN) headers.Authorization = `Bearer ${process.env.QA_SUITE_TOKEN}`;

if (isRemoteBugsprayUrl(findingsUrl)) {
  const apiRoot = new URL("./", findingsUrl);
  const api = async (pathname: string, init?: RequestInit) => {
    const requestHeaders = new Headers(init?.headers);
    for (const [name, value] of Object.entries(headers)) requestHeaders.set(name, value);
    const response = await fetch(new URL(pathname.replace(/^\//, ""), apiRoot), {
      ...init,
      headers: requestHeaders,
      signal: init?.signal || AbortSignal.timeout(API_REQUEST_TIMEOUT_MS)
    });
    const text = await response.text();
    if (!response.ok) throw new Error(text || `bugspray returned ${response.status}.`);
    return text ? JSON.parse(text) as unknown : null;
  };
  const uploadIds = await uploadStagedFiles(api, files);
  console.log(JSON.stringify(await api("findings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ metadata, uploadIds })
  })));
} else {
  const form = new FormData();
  form.append("metadata", JSON.stringify(metadata));
  await appendFiles(form, files);
  const response = await fetch(findingsUrl, {
    method: "POST",
    body: form,
    headers,
    signal: AbortSignal.timeout(LOCAL_SUBMISSION_TIMEOUT_MS)
  });
  const body = await response.text();
  if (!response.ok) throw new Error(body);
  console.log(body);
}

async function appendFiles(form: FormData, filesToAppend: PreparedUpload[]) {
  for (const file of filesToAppend) {
    form.append(file.field, await openAsBlob(file.path, { type: file.mimeType }), file.filename);
  }
}
