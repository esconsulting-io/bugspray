import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const execFileAsync = promisify(execFile);
const outcomes = new Set(["reproduced", "not_reproduced", "inconclusive", "failed_to_run"] as const);
const MAX_SCRIPT_BYTES = 2 * 1024 * 1024;
const MAX_STORAGE_STATE_BYTES = 5 * 1024 * 1024;
const AUTH_VALIDATION_TIMEOUT_SECONDS = 30;
const REPRO_SHUTDOWN_GRACE_SECONDS = 30;
export const MAX_ARTIFACT_BYTES = 90 * 1024 * 1024;
export const MAX_TOTAL_ARTIFACT_BYTES = 500 * 1024 * 1024;
const RUN_ROOT = path.resolve("run");
const RUNNER_SOURCE = fileURLToPath(import.meta.url);
const VIDEO_CURSOR_FILENAME = "bugspray-video-cursor.mjs";
const VIDEO_CURSOR_SOURCE = fileURLToPath(new URL("./video-cursor.mjs", import.meta.url));

type ReproOutcome = "reproduced" | "not_reproduced" | "inconclusive" | "failed_to_run";
type ArtifactKind = "stdout" | "stderr" | "video" | "trace" | "screenshot";

type ReproBundle = {
  mode: "repro";
  findingId: string;
  appBaseUrl: string;
  timeoutSeconds: number;
  script: { filename: string; content: Buffer };
  storageState?: Record<string, unknown>;
  loginUrl?: string;
  verifyUrl?: string;
};

type ValidateAuthBundle = {
  mode: "validate_auth";
  timeoutSeconds: number;
  storageState: Record<string, unknown>;
  loginUrl: string;
  verifyUrl: string;
};

export type RunnerBundle = ReproBundle | ValidateAuthBundle;

type Completion = {
  outcome: ReproOutcome;
  summary: string;
  error: string | null;
  exitCode: number | null;
  artifactIds: string[];
};

type OutputArtifact = {
  kind: ArtifactKind;
  filename: string;
  size: number;
  data?: Buffer;
  path?: string;
};

function requiredString(value: unknown, name: string, maxLength = 2048) {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new Error(`${name} must be a non-empty string of at most ${maxLength} characters.`);
  }
  return value;
}

function httpUrl(value: unknown, name: string) {
  const raw = requiredString(value, name);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${name} must be an absolute http(s) URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${name} must be an absolute http(s) URL.`);
  }
  return parsed.toString();
}

function timeoutSeconds(value: unknown) {
  if (!Number.isInteger(value) || Number(value) < 1 || Number(value) > 600) {
    throw new Error("timeoutSeconds must be an integer between 1 and 600.");
  }
  return Number(value);
}

function storageState(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("storageState must be a JSON object.");
  }
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_STORAGE_STATE_BYTES) {
    throw new Error("storageState exceeds the 5 MiB limit.");
  }
  return value as Record<string, unknown>;
}

export function parseBundle(value: unknown): RunnerBundle {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Runner bundle must be an object.");
  const input = value as Record<string, unknown>;
  const mode = input.mode === undefined ? "repro" : input.mode;
  if (mode === "validate_auth") {
    return {
      mode,
      timeoutSeconds: timeoutSeconds(input.timeoutSeconds),
      storageState: storageState(input.storageState),
      loginUrl: httpUrl(input.loginUrl, "loginUrl"),
      verifyUrl: httpUrl(input.verifyUrl, "verifyUrl")
    };
  }
  if (mode !== "repro") throw new Error("mode must be repro or validate_auth.");
  if (!input.script || typeof input.script !== "object" || Array.isArray(input.script)) {
    throw new Error("script must be an object.");
  }
  const script = input.script as Record<string, unknown>;
  const filename = requiredString(script.filename, "script.filename", 255);
  const extension = path.extname(filename).toLowerCase();
  if (![".ts", ".js", ".mjs"].includes(extension)) throw new Error("script.filename must end in .ts, .js, or .mjs.");
  const encoded = requiredString(script.contentBase64, "script.contentBase64", Math.ceil(MAX_SCRIPT_BYTES * 4 / 3) + 4);
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    throw new Error("script.contentBase64 must be valid base64.");
  }
  const content = Buffer.from(encoded, "base64");
  if (content.length > MAX_SCRIPT_BYTES) throw new Error("Repro script exceeds the 2 MiB limit.");
  const parsed: ReproBundle = {
    mode,
    findingId: requiredString(input.findingId, "findingId", 255),
    appBaseUrl: input.appBaseUrl === "" || input.appBaseUrl === undefined ? "" : httpUrl(input.appBaseUrl, "appBaseUrl"),
    timeoutSeconds: timeoutSeconds(input.timeoutSeconds),
    script: { filename, content }
  };
  if (input.storageState !== undefined && input.storageState !== null) {
    parsed.storageState = storageState(input.storageState);
    parsed.loginUrl = httpUrl(input.loginUrl, "loginUrl");
    parsed.verifyUrl = httpUrl(input.verifyUrl, "verifyUrl");
  }
  return parsed;
}

function childEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const allowed = [
    "PATH",
    "HOME",
    "LANG",
    "LC_ALL",
    "TZ",
    "TMPDIR",
    "PLAYWRIGHT_BROWSERS_PATH",
    "PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH",
    "XDG_CACHE_HOME"
  ];
  return {
    ...Object.fromEntries(allowed.flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]]] )),
    ...(process.getuid?.() === 0 ? { HOME: "/home/node" } : {}),
    CI: "1",
    ...extra
  };
}

function unprivilegedOptions() {
  return process.getuid?.() === 0 ? { uid: 1000, gid: 1000 } : {};
}

function prepareRunDirectory(runId: string) {
  fs.mkdirSync(RUN_ROOT, { recursive: true });
  const runDir = fs.mkdtempSync(path.join(RUN_ROOT, `${runId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80)}-`));
  if (process.getuid?.() === 0) fs.chownSync(runDir, 1000, 1000);
  return runDir;
}

function writeStorageState(runDir: string, state: Record<string, unknown>) {
  const statePath = path.join(runDir, "storage-state.json");
  fs.writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
  if (process.getuid?.() === 0) fs.chownSync(statePath, 1000, 1000);
  return statePath;
}

function safeFilename(filename: string) {
  return path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 255) || "artifact";
}

export function artifactForFile(fullPath: string): OutputArtifact | null {
  if (/^page_[0-9a-f]{32}-\d+\.jpeg$/i.test(path.basename(fullPath))) return null;
  const extension = path.extname(fullPath).toLowerCase();
  const kind = extension === ".webm" || extension === ".mp4"
    ? "video"
    : extension === ".zip"
      ? "trace"
      : [".png", ".jpg", ".jpeg", ".webp"].includes(extension)
        ? "screenshot"
        : null;
  if (!kind) return null;
  return { kind, filename: safeFilename(fullPath), size: fs.statSync(fullPath).size, path: fullPath };
}

function walkFiles(dir: string) {
  const files: string[] = [];
  const directories = [dir];
  while (directories.length) {
    const current = directories.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) directories.push(fullPath);
      if (entry.isFile()) files.push(fullPath);
    }
  }
  return files.sort();
}

export function enforceOutputCaps(artifacts: Pick<OutputArtifact, "filename" | "size">[]) {
  let total = 0;
  for (const artifact of artifacts) {
    if (artifact.size > MAX_ARTIFACT_BYTES) {
      throw new Error(`Output artifact ${artifact.filename} exceeds the ${MAX_ARTIFACT_BYTES / 1024 / 1024} MiB limit.`);
    }
    total += artifact.size;
    if (total > MAX_TOTAL_ARTIFACT_BYTES) throw new Error("Retained repro output exceeds the 500 MiB total limit.");
  }
}

export function decorateReproScript(content: Buffer) {
  return Buffer.concat([Buffer.from(`import "./${VIDEO_CURSOR_FILENAME}";\n`), content]);
}

function readReproResult(resultPath: string): Pick<Completion, "outcome" | "summary" | "error"> {
  if (!fs.existsSync(resultPath)) {
    return {
      outcome: "failed_to_run",
      summary: "Repro script did not write QA_REPRO_RESULT_PATH.",
      error: "Missing structured result file."
    };
  }
  if (fs.statSync(resultPath).size > 64 * 1024) {
    return { outcome: "failed_to_run", summary: "Repro result file was too large.", error: "Result exceeds 64 KiB." };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(resultPath, "utf8")) as Record<string, unknown>;
    if (typeof parsed.outcome !== "string" || !outcomes.has(parsed.outcome as ReproOutcome)) {
      return {
        outcome: "failed_to_run",
        summary: "Repro result used an unsupported outcome.",
        error: typeof parsed.outcome === "string" ? parsed.outcome : "Missing outcome."
      };
    }
    return {
      outcome: parsed.outcome as ReproOutcome,
      summary: typeof parsed.summary === "string" && parsed.summary ? parsed.summary.slice(0, 10_000) : "Repro run finished.",
      error: typeof parsed.error === "string" && parsed.error ? parsed.error.slice(0, 20_000) : null
    };
  } catch (error) {
    return {
      outcome: "failed_to_run",
      summary: "Repro result file was not valid JSON.",
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

async function runRepro(runId: string, bundle: ReproBundle, upload: (artifact: OutputArtifact) => Promise<string>) {
  const runDir = prepareRunDirectory(runId);
  const extension = path.extname(bundle.script.filename).toLowerCase();
  const scriptPath = path.join(runDir, `repro.spec${extension}`);
  const videoCursorPath = path.join(runDir, VIDEO_CURSOR_FILENAME);
  const resultPath = path.join(runDir, "result.json");
  const outputDir = path.join(runDir, "playwright-output");
  fs.copyFileSync(VIDEO_CURSOR_SOURCE, videoCursorPath);
  fs.chmodSync(videoCursorPath, 0o444);
  fs.writeFileSync(scriptPath, decorateReproScript(bundle.script.content), { mode: 0o444 });
  fs.mkdirSync(outputDir);
  if (process.getuid?.() === 0) fs.chownSync(outputDir, 1000, 1000);
  const statePath = bundle.storageState ? writeStorageState(runDir, bundle.storageState) : "";

  let stdout = "";
  let stderr = "";
  let exitCode: number | null = 0;
  try {
    const result = await execFileAsync(
      process.execPath,
      [path.resolve("node_modules/@playwright/test/cli.js"), "test", scriptPath, "--config", path.resolve("playwright.repro.config.ts")],
      {
        cwd: path.resolve("."),
        env: childEnvironment({
          QA_FINDING_ID: bundle.findingId,
          QA_REPRO_RUN_ID: runId,
          QA_REPRO_RESULT_PATH: resultPath,
          QA_REPRO_OUTPUT_DIR: outputDir,
          QA_REPRO_TEST_DIR: runDir,
          QA_REPRO_TIMEOUT_SECONDS: String(bundle.timeoutSeconds),
          APP_BASE_URL: bundle.appBaseUrl,
          ...(statePath ? { PLAYWRIGHT_STORAGE_STATE: statePath } : {})
        }),
        ...unprivilegedOptions(),
        timeout: (bundle.timeoutSeconds + REPRO_SHUTDOWN_GRACE_SECONDS) * 1000,
        maxBuffer: 25 * 1024 * 1024,
        killSignal: "SIGTERM"
      }
    );
    stdout = result.stdout;
    stderr = result.stderr;
  } catch (error) {
    const execError = error as Error & { stdout?: string; stderr?: string; code?: number | string; signal?: string };
    stdout = execError.stdout || "";
    stderr = execError.stderr || execError.message;
    exitCode = typeof execError.code === "number" ? execError.code : null;
    if (execError.signal && !stderr.includes(execError.signal)) stderr += `\nSignal: ${execError.signal}`;
  }

  const artifacts: OutputArtifact[] = [];
  if (stdout.trim()) {
    const data = Buffer.from(stdout);
    artifacts.push({ kind: "stdout", filename: "stdout.log", size: data.length, data });
  }
  if (stderr.trim()) {
    const data = Buffer.from(stderr);
    artifacts.push({ kind: "stderr", filename: "stderr.log", size: data.length, data });
  }
  for (const fullPath of walkFiles(outputDir)) {
    const artifact = artifactForFile(fullPath);
    if (artifact) artifacts.push(artifact);
  }
  enforceOutputCaps(artifacts);
  const artifactIds: string[] = [];
  for (const artifact of artifacts) artifactIds.push(await upload(artifact));
  return { ...readReproResult(resultPath), exitCode, artifactIds } satisfies Completion;
}

type AuthChildInput = { statePath: string; loginUrl: string; verifyUrl: string; timeoutSeconds: number };

function sameLoginPage(current: URL, login: URL) {
  const normalize = (pathname: string) => pathname.replace(/\/+$/, "") || "/";
  return current.origin === login.origin && normalize(current.pathname) === normalize(login.pathname);
}

async function validateAuthInChild(input: AuthChildInput) {
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ storageState: input.statePath });
    const page = await context.newPage();
    const response = await page.goto(input.verifyUrl, {
      waitUntil: "domcontentloaded",
      timeout: input.timeoutSeconds * 1000
    });
    const current = new URL(page.url());
    const verify = new URL(input.verifyUrl);
    const login = new URL(input.loginUrl);
    if (sameLoginPage(current, login)) return { valid: false, error: "Authentication validation redirected to the login page." };
    if (current.origin !== verify.origin) return { valid: false, error: "Authentication validation redirected outside the application origin." };
    if (!response || response.status() < 200 || response.status() >= 300) {
      return { valid: false, error: `Authentication validation returned ${response?.status() ?? "no HTTP response"}.` };
    }
    return { valid: true, error: null };
  } catch (error) {
    return { valid: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await browser?.close();
  }
}

async function runAuthChild() {
  const inputPath = requiredString(process.env.QA_RUNNER_AUTH_CHILD_INPUT, "QA_RUNNER_AUTH_CHILD_INPUT", 4096);
  const outputPath = requiredString(process.env.QA_RUNNER_AUTH_CHILD_OUTPUT, "QA_RUNNER_AUTH_CHILD_OUTPUT", 4096);
  const input = JSON.parse(fs.readFileSync(inputPath, "utf8")) as AuthChildInput;
  fs.writeFileSync(outputPath, JSON.stringify(await validateAuthInChild(input)), { mode: 0o600 });
}

async function runAuthValidation(runId: string, bundle: ValidateAuthBundle): Promise<Completion> {
  const runDir = prepareRunDirectory(runId);
  const statePath = writeStorageState(runDir, bundle.storageState);
  const inputPath = path.join(runDir, "auth-input.json");
  const outputPath = path.join(runDir, "auth-result.json");
  fs.writeFileSync(inputPath, JSON.stringify({
    statePath,
    loginUrl: bundle.loginUrl,
    verifyUrl: bundle.verifyUrl,
    timeoutSeconds: bundle.timeoutSeconds
  }), { mode: 0o444 });
  await execFileAsync(process.execPath, [path.resolve("node_modules/tsx/dist/cli.mjs"), RUNNER_SOURCE], {
    cwd: path.resolve("."),
    env: childEnvironment({
      QA_RUNNER_AUTH_CHILD_INPUT: inputPath,
      QA_RUNNER_AUTH_CHILD_OUTPUT: outputPath
    }),
    ...unprivilegedOptions(),
    timeout: (bundle.timeoutSeconds + 10) * 1000,
    killSignal: "SIGKILL"
  });
  const result = JSON.parse(fs.readFileSync(outputPath, "utf8")) as { valid?: boolean; error?: string | null };
  return result.valid
    ? { outcome: "reproduced", summary: "Authentication state is valid.", error: null, exitCode: null, artifactIds: [] }
    : {
        outcome: "failed_to_run",
        summary: "Authentication state is invalid.",
        error: result.error || "Authentication validation failed.",
        exitCode: null,
        artifactIds: []
      };
}

function endpoint(baseUrl: string, runId: string, suffix: string) {
  return new URL(`/api/internal/repro-runs/${encodeURIComponent(runId)}/${suffix}`, baseUrl);
}

async function responseError(response: Response) {
  const body = (await response.text()).slice(0, 2000);
  return `${response.status} ${response.statusText}${body ? `: ${body}` : ""}`;
}

async function main() {
  const runId = requiredString(process.env.RUN_ID, "RUN_ID", 255);
  const baseUrl = httpUrl(process.env.RUNNER_BASE_URL, "RUNNER_BASE_URL");
  const token = requiredString(process.env.RUNNER_TOKEN, "RUNNER_TOKEN", 4096);
  const accessClientId = process.env.CF_ACCESS_CLIENT_ID || "";
  const accessClientSecret = process.env.CF_ACCESS_CLIENT_SECRET || "";
  if (Boolean(accessClientId) !== Boolean(accessClientSecret)) {
    throw new Error("CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET must be provided together.");
  }
  delete process.env.RUN_ID;
  delete process.env.RUNNER_BASE_URL;
  delete process.env.RUNNER_TOKEN;
  delete process.env.CF_ACCESS_CLIENT_ID;
  delete process.env.CF_ACCESS_CLIENT_SECRET;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    ...(accessClientId
      ? {
          "CF-Access-Client-Id": accessClientId,
          "CF-Access-Client-Secret": accessClientSecret
        }
      : {})
  };

  const complete = async (completion: Completion) => {
    const response = await fetch(endpoint(baseUrl, runId, "complete"), {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(completion),
      signal: AbortSignal.timeout(30_000)
    });
    if (!response.ok) throw new Error(`Completion callback failed: ${await responseError(response)}`);
  };

  let completion: Completion;
  try {
    const bundleResponse = await fetch(endpoint(baseUrl, runId, "bundle"), {
      headers,
      signal: AbortSignal.timeout(30_000)
    });
    if (!bundleResponse.ok) throw new Error(`Bundle fetch failed: ${await responseError(bundleResponse)}`);
    const bundle = parseBundle(await bundleResponse.json());
    if (bundle.mode === "validate_auth") {
      completion = await runAuthValidation(runId, bundle);
    } else {
      const authValidation = bundle.storageState
        ? await runAuthValidation(runId, {
            mode: "validate_auth",
            timeoutSeconds: Math.min(bundle.timeoutSeconds, AUTH_VALIDATION_TIMEOUT_SECONDS),
            storageState: bundle.storageState,
            loginUrl: bundle.loginUrl!,
            verifyUrl: bundle.verifyUrl!
          })
        : null;
      completion = authValidation?.outcome === "failed_to_run" ? authValidation : await runRepro(runId, bundle, async (artifact) => {
        const data = artifact.data || fs.readFileSync(artifact.path!);
        const form = new FormData();
        form.set("kind", artifact.kind);
        form.set("file", new Blob([new Uint8Array(data)]), artifact.filename);
        const response = await fetch(endpoint(baseUrl, runId, "artifacts"), {
          method: "POST",
          headers,
          body: form,
          signal: AbortSignal.timeout(120_000)
        });
        if (!response.ok) throw new Error(`Artifact upload failed: ${await responseError(response)}`);
        const uploaded = await response.json() as { artifactId?: unknown; id?: unknown };
        const artifactId = uploaded.artifactId ?? uploaded.id;
        if (typeof artifactId !== "string" || !artifactId) throw new Error("Artifact callback did not return an artifact ID.");
        return artifactId;
      });
    }
  } catch (error) {
    completion = {
      outcome: "failed_to_run",
      summary: "The disposable runner failed.",
      error: error instanceof Error ? error.message : String(error),
      exitCode: null,
      artifactIds: []
    };
  }
  await complete(completion);
}

if (process.env.QA_RUNNER_AUTH_CHILD_INPUT) {
  await runAuthChild();
} else if (process.argv[1] && path.resolve(process.argv[1]) === RUNNER_SOURCE) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
