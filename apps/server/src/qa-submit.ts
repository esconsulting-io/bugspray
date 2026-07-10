import fs from "node:fs/promises";
import path from "node:path";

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

async function fileOrText(value: string) {
  try {
    const stat = await fs.stat(value);
    if (stat.isFile()) return fs.readFile(value, "utf8");
  } catch {
    // Plain text is allowed for small one-off submissions.
  }
  return value;
}

async function appendFile(form: FormData, field: string, filePath?: string) {
  if (!filePath) return;
  const bytes = await fs.readFile(filePath);
  const file = new File([bytes], path.basename(filePath));
  form.append(field, file);
}

const metadata = {
  title: required("title"),
  description: await fileOrText(required("description")),
  url: args.get("url") || null,
  severity: Number(required("severity")),
  reproSteps: JSON.parse(await fileOrText(required("steps"))) as string[],
  tags: args.get("tags") ? JSON.parse(await fileOrText(args.get("tags")!)) as string[] : [],
  agentName: args.get("agent") || "qa-submit",
  sourceRunId: args.get("sourceRunId") || null,
  appBaseUrl: args.get("appBaseUrl") || null
};

const form = new FormData();
form.append("metadata", JSON.stringify(metadata));
await appendFile(form, "video", args.get("video"));
await appendFile(form, "trace", args.get("trace"));
await appendFile(form, "consoleLog", args.get("console"));
await appendFile(form, "networkLog", args.get("network"));
await appendFile(form, "reproScript", args.get("repro"));

const apiUrl = process.env.QA_SUITE_URL || "http://localhost:3737/api/findings";
const headers: Record<string, string> = {};
if (process.env.QA_SUITE_TOKEN) headers.Authorization = `Bearer ${process.env.QA_SUITE_TOKEN}`;

const response = await fetch(apiUrl, { method: "POST", body: form, headers });
const body = await response.text();
if (!response.ok) throw new Error(body);
console.log(body);
