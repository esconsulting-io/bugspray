import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { analyzeCheckoutRouteImpact } from "../../server/src/route-impact.js";
import {
  MAX_DISCOVERY_ACTION_BYTES,
  discoveryContextOptions,
  discoveryEnvironmentSchema,
  discoveryFilesSchema,
  type DiscoveryEnvironment
} from "../../shared/discovery-controls.js";
import { DiscoveryDownloads } from "./discovery-files.js";

const execFileAsync = promisify(execFile);
const scriptOutcomes = new Set(["reproduced", "not_reproduced", "inconclusive"]);
const MAX_SCRIPT_BYTES = 2 * 1024 * 1024;
const MAX_STORAGE_STATE_BYTES = 5 * 1024 * 1024;
const AUTH_VALIDATION_TIMEOUT_SECONDS = 30;
const AUTH_REDIRECT_SETTLE_MS = 1_000;
const AUTH_NETWORK_IDLE_TIMEOUT_MS = 5_000;
const AUTOMATIC_REAUTH_MAX_ATTEMPTS = 4;
const AUTH_CHILD_NAVIGATION_MULTIPLIER = 3;
const AUTH_CHILD_GRACE_SECONDS = 10;
const DISCOVERY_NAVIGATION_TIMEOUT_MS = 60_000;
const REPRO_SHUTDOWN_GRACE_SECONDS = 30;
const REPRO_CHILD_MAX_BUFFER_BYTES = 25 * 1024 * 1024;
const AUTH_CHILD_MAX_BUFFER_BYTES = 1024 * 1024;
const AUTOMATIC_REAUTH_ERROR_PREFIX = "Automatic reauthentication failed: ";
const APPLICATION_UNAVAILABLE_ERROR_PREFIX = "Application unavailable during authentication validation: ";
/** A repository tarball larger than this is refused rather than filling the container's disk. */
export const MAX_TARBALL_BYTES = 512 * 1024 * 1024;
/** A diff longer than this is a branch mistake, not a reviewable pull request. */
export const MAX_ANALYZE_CHANGED_FILES = 5_000;
const TARBALL_DOWNLOAD_TIMEOUT_MS = 300_000;
const TARBALL_EXTRACT_TIMEOUT_MS = 300_000;
/**
 * The longest a repro may run. A repro drives a browser through a handful of steps, so one that
 * has not finished inside ten minutes is stuck rather than slow.
 */
export const MAX_REPRO_TIMEOUT_SECONDS = 600;
/**
 * The longest a route analysis may take, derived from the steps it has to contain rather than
 * chosen. The analysis downloads a repository tarball under one five-minute timeout and unpacks
 * it under another, so any budget at or below the repro cap would be shorter than the two steps
 * it exists to bound -- and the gate would be refusing its own bundle before reading it.
 *
 * It was: the gate sent 900 and this parser accepted at most 600, so every real analysis run
 * died on `parseBundle` before it fetched anything. Both sides were covered -- the runner's
 * self-check parses a bundle it writes itself, the gate's self-check reads the bundle off the
 * wire -- and neither put one through the other. `pr-gate-brokered-self-check` now does, so the
 * two numbers cannot drift apart again without a test failing.
 */
export const MAX_ANALYZE_TIMEOUT_SECONDS =
  (TARBALL_DOWNLOAD_TIMEOUT_MS + TARBALL_EXTRACT_TIMEOUT_MS) / 1000 + 300;
export const MAX_ARTIFACT_BYTES = 90 * 1024 * 1024;
export const MAX_TOTAL_ARTIFACT_BYTES = 500 * 1024 * 1024;
const RUN_ROOT = path.resolve("run");
const RUNNER_SOURCE = fileURLToPath(import.meta.url);
const PROVISIONAL_RESULT_FILENAME = "bugspray-provisional-result.mjs";
const VIDEO_CURSOR_FILENAME = "bugspray-video-cursor.mjs";
const PLAYWRIGHT_TEST_PROXY_PACKAGE = "@playwright/test";
export const REPRO_STEP_TIMING_FILENAME = "repro-step-timings.json";
const VIDEO_CURSOR_SOURCE = fileURLToPath(new URL("./video-cursor.mjs", import.meta.url));
const NATIVE_ZOOM_EXTENSION_PATH = fileURLToPath(new URL("./native-zoom-extension", import.meta.url));
const PLAYWRIGHT_TEST_MODULE_URL = import.meta.resolve("@playwright/test");
const REPRO_BROWSER_CONFIG_MODULE_URL = new URL("../../../repro-browser-config.ts", import.meta.url).href;
const PROVISIONAL_RESULT_SOURCE = `import { writeFileSync } from "node:fs";
const resultPath = process.env.QA_REPRO_RESULT_PATH;
if (resultPath) writeFileSync(resultPath, ${JSON.stringify(JSON.stringify({
  outcome: "inconclusive",
  summary: "Repro started but did not reach a verified terminal state.",
  error: null,
  bugsprayProvisional: true
}))});
`;
export const REPRO_VIDEO_CONFIG = {
  width: 2048,
  height: 1152,
  framesPerSecond: 25,
  displayDepth: 24,
  displayFileDescriptor: 1,
  displayScreenIndex: 0,
  displayOffsetX: 0,
  displayOffsetY: 0,
  displayStartTimeoutMs: 5_000,
  recorderStartTimeoutMs: 5_000,
  recorderStopTimeoutMs: 5_000,
  diagnosticBytes: 16 * 1024,
  captureFilename: "repro-video.mp4",
  captureEncoding: {
    codec: "libx264",
    preset: "ultrafast",
    tune: "zerolatency",
    crf: 12,
    threads: 2,
    pixelFormat: "yuv420p",
    moveMetadataToStart: "+faststart",
    progressIntervalSeconds: 0.1
  },
  trimEncoding: {
    codec: "libx264",
    preset: "fast",
    crf: 12,
    threads: 2,
    pixelFormat: "yuv420p",
    moveMetadataToStart: "+faststart"
  }
} as const;

type ReproOutcome = "reproduced" | "not_reproduced" | "inconclusive" | "failed_to_run";
type ArtifactKind = "stdout" | "stderr" | "video" | "trace" | "screenshot" | "repro_step_timing";
export type VideoTiming = {
  captureStartedAt?: number;
  firstActionAt?: number;
  videoEndedAt?: number;
  steps?: Array<{ index: number; startedAt: number }>;
};
type ReproRecording = {
  display: string;
  readyAt: number;
  stop: (outputDir: string) => Promise<void>;
};
type AutomaticReauth = {
  username: string;
  password: string;
  allowedOrigins: string[];
};

type ReproBundle = {
  mode: "repro";
  findingId: string;
  appBaseUrl: string;
  timeoutSeconds: number;
  reproStepCount: number;
  script: { filename: string; content: Buffer };
  storageState?: Record<string, unknown>;
  loginUrl?: string;
  verifyUrl?: string;
  authStateOrigin?: string;
  automaticReauth?: AutomaticReauth;
};

type ValidateAuthBundle = {
  mode: "validate_auth";
  timeoutSeconds: number;
  storageState: Record<string, unknown>;
  loginUrl: string;
  verifyUrl: string;
};

type DiscoveryBundle = {
  mode: "discovery";
  loginUrl: string;
  verifyUrl: string;
  authStateOrigin?: string;
  allowedOrigin: string;
};

export type DiscoveryContextStateLease = {
  fenceToken: string;
  storageState: Record<string, unknown>;
  automaticReauth?: AutomaticReauth;
};

export type DiscoveryContextStateClient = {
  acquire: () => Promise<DiscoveryContextStateLease>;
  heartbeat: (fenceToken: string) => Promise<void>;
  complete: (fenceToken: string, state: Record<string, unknown>) => Promise<void>;
  fail: (fenceToken: string, error: string) => Promise<void>;
};

/** A recording reopen keeps the live session's newest state instead of adopting a sibling's seed. */
export function discoveryContextSeed(
  leasedState: Record<string, unknown>,
  liveSessionState?: Record<string, unknown>
) {
  return liveSessionState ?? leasedState;
}

/**
 * Route impact analysis for the pull request quality gate.
 *
 * A repository tarball and a scan of a few thousand files fit neither the CPU nor the memory a
 * Worker gets, so the analysis runs here, on the same disposable-container path as a repro. No
 * browser and no credentials are involved: the container reads source and returns a verdict.
 */
type AnalyzeRoutesBundle = {
  mode: "analyze_routes";
  prRunId: string;
  changedFiles: string[];
  routesFile: string;
  aliasesFile: string;
  roots: string[];
  timeoutSeconds: number;
};

export type RunnerBundle = ReproBundle | ValidateAuthBundle | DiscoveryBundle | AnalyzeRoutesBundle;

type Completion = {
  outcome: ReproOutcome;
  summary: string;
  error: string | null;
  exitCode: number | null;
  artifactIds: string[];
};

type ReproResult = Pick<Completion, "outcome" | "summary" | "error">;

type OutputArtifact = {
  kind: ArtifactKind;
  filename: string;
  size: number;
  data?: Buffer;
  path?: string;
};

/**
 * A repository-relative path that cannot escape the extracted checkout.
 *
 * These strings arrive from a pull request diff, so they are attacker-influenced on any public
 * repository. Absolute paths and `..` segments are refused outright rather than normalised away,
 * because a caller that meant one of those meant something this runner must not do.
 */
export function repoRelativePath(value: unknown, name: string) {
  const raw = requiredString(value, name, 4096);
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw) || raw.includes("\0")) {
    throw new Error(`${name} must be a repository-relative path.`);
  }
  const segments = raw.split("/");
  if (segments.some((segment) => segment === "..")) {
    throw new Error(`${name} must not contain a parent-directory segment.`);
  }
  return segments.filter((segment) => segment !== "" && segment !== ".").join("/");
}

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

function httpOrigin(value: unknown, name: string) {
  const url = httpUrl(value, name);
  const origin = new URL(url).origin;
  if (url.replace(/\/$/, "") !== origin) throw new Error(`${name} must be an http(s) origin without a path.`);
  return origin;
}

function timeoutSeconds(value: unknown, maximum: number = MAX_REPRO_TIMEOUT_SECONDS) {
  if (!Number.isInteger(value) || Number(value) < 1 || Number(value) > maximum) {
    throw new Error(`timeoutSeconds must be an integer between 1 and ${maximum}.`);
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

function automaticReauth(value: unknown): AutomaticReauth {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("automaticReauth must be an object.");
  }
  const input = value as Record<string, unknown>;
  const username = requiredString(input.username, "automaticReauth.username", 320);
  const password = requiredString(input.password, "automaticReauth.password", 2_048);
  if (!Array.isArray(input.allowedOrigins) || input.allowedOrigins.length > 5) {
    throw new Error("automaticReauth.allowedOrigins must be an array of at most 5 HTTPS origins.");
  }
  const allowedOrigins = input.allowedOrigins.map((candidate, index) => {
    const origin = httpUrl(candidate, `automaticReauth.allowedOrigins[${index}]`);
    const url = new URL(origin);
    if (url.protocol !== "https:" || url.origin !== origin.replace(/\/$/, "")) {
      throw new Error("automaticReauth.allowedOrigins must contain HTTPS origins without paths.");
    }
    return url.origin;
  });
  return { username, password, allowedOrigins: [...new Set(allowedOrigins)] };
}

export function discoveryNavigationAllowed(value: string, allowedOrigin: string | string[]) {
  try {
    const origin = new URL(value).origin;
    return (Array.isArray(allowedOrigin) ? allowedOrigin : [allowedOrigin])
      .some((candidate) => origin === new URL(candidate).origin);
  } catch {
    return false;
  }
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
  if (mode === "discovery") {
    const verifyUrl = httpUrl(input.verifyUrl, "verifyUrl");
    const loginUrl = httpUrl(input.loginUrl, "loginUrl");
    const allowedOrigin = httpUrl(input.allowedOrigin, "allowedOrigin");
    if (!discoveryNavigationAllowed(verifyUrl, allowedOrigin)) {
      throw new Error("verifyUrl must use allowedOrigin.");
    }
    const parsed: DiscoveryBundle = {
      mode,
      loginUrl,
      verifyUrl,
      ...(input.authStateOrigin === undefined ? {} : { authStateOrigin: httpOrigin(input.authStateOrigin, "authStateOrigin") }),
      allowedOrigin: new URL(allowedOrigin).origin
    };
    return parsed;
  }
  if (mode === "analyze_routes") {
    const changedFiles = Array.isArray(input.changedFiles) ? input.changedFiles : null;
    if (!changedFiles) throw new Error("changedFiles must be an array.");
    if (changedFiles.length > MAX_ANALYZE_CHANGED_FILES) {
      throw new Error(`changedFiles exceeds the ${MAX_ANALYZE_CHANGED_FILES} entry limit.`);
    }
    const roots = input.roots === undefined ? ["src"] : input.roots;
    if (!Array.isArray(roots) || roots.length === 0) throw new Error("roots must be a non-empty array.");
    return {
      mode,
      prRunId: requiredString(input.prRunId, "prRunId", 255),
      // Every path is checked here rather than where it is joined onto the checkout: a path
      // that escapes the extracted tree must be refused before anything reads it.
      changedFiles: changedFiles.map((file, index) => repoRelativePath(file, `changedFiles[${index}]`)),
      routesFile: repoRelativePath(
        input.routesFile === undefined ? "src/router/routes.ts" : input.routesFile,
        "routesFile"
      ),
      aliasesFile: repoRelativePath(
        input.aliasesFile === undefined ? "aliases.config.js" : input.aliasesFile,
        "aliasesFile"
      ),
      roots: roots.map((root, index) => repoRelativePath(root, `roots[${index}]`)),
      timeoutSeconds: timeoutSeconds(input.timeoutSeconds, MAX_ANALYZE_TIMEOUT_SECONDS)
    };
  }
  if (mode !== "repro") throw new Error("mode must be repro, validate_auth, discovery, or analyze_routes.");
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
    reproStepCount: Number(input.reproStepCount),
    script: { filename, content }
  };
  if (!Number.isSafeInteger(parsed.reproStepCount) || parsed.reproStepCount < 0 || parsed.reproStepCount > 100) {
    throw new Error("reproStepCount must be an integer between 0 and 100.");
  }
  if (input.storageState !== undefined && input.storageState !== null) {
    parsed.storageState = storageState(input.storageState);
    parsed.loginUrl = httpUrl(input.loginUrl, "loginUrl");
    parsed.verifyUrl = httpUrl(input.verifyUrl, "verifyUrl");
    if (input.authStateOrigin !== undefined) {
      parsed.authStateOrigin = httpOrigin(input.authStateOrigin, "authStateOrigin");
    }
    if (input.automaticReauth !== undefined) parsed.automaticReauth = automaticReauth(input.automaticReauth);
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

type ManagedProcess = ReturnType<typeof spawn>;

export function isMissingCaptureExecutableError(error: unknown) {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function processIsRunning(child: ManagedProcess) {
  return child.exitCode === null && child.signalCode === null;
}

function waitForProcessClose(child: ManagedProcess, timeoutMs: number) {
  if (!processIsRunning(child)) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const timeout = setTimeout(() => finish(false), timeoutMs);
    const finish = (closed: boolean) => {
      clearTimeout(timeout);
      child.off("close", onClose);
      resolve(closed);
    };
    const onClose = () => finish(true);
    child.once("close", onClose);
  });
}

async function stopManagedProcess(child: ManagedProcess, gracefulStop: () => void, timeoutMs: number) {
  if (!processIsRunning(child)) return;
  gracefulStop();
  if (await waitForProcessClose(child, timeoutMs)) return;
  child.kill("SIGKILL");
  await waitForProcessClose(child, timeoutMs);
}

function collectProcessDiagnostics(child: ManagedProcess) {
  let diagnostics = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    diagnostics = `${diagnostics}${chunk.toString("utf8")}`.slice(-REPRO_VIDEO_CONFIG.diagnosticBytes);
  });
  return () => diagnostics.trim();
}

function firstOutputLine(
  child: ManagedProcess,
  timeoutMs: number,
  label: string,
  accept: (line: string) => string | undefined,
  diagnostics: () => string
) {
  const stdout = child.stdout;
  if (!stdout) return Promise.reject(new Error(`${label} did not expose stdout.`));
  return new Promise<string>((resolve, reject) => {
    let buffered = "";
    let settled = false;
    const timeout = setTimeout(() => finish(new Error(`${label} did not become ready within ${timeoutMs}ms.`)), timeoutMs);
    const cleanup = () => {
      clearTimeout(timeout);
      stdout.off("data", onData);
      child.off("error", onError);
      child.off("close", onClose);
    };
    const finish = (error?: Error, value?: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(value!);
    };
    const onData = (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        const value = accept(line);
        if (value !== undefined) {
          stdout.resume();
          finish(undefined, value);
          return;
        }
      }
    };
    const onError = (error: Error) => finish(error);
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      const detail = diagnostics();
      finish(new Error(`${label} exited before becoming ready (${signal || code || "unknown"}).${detail ? ` ${detail}` : ""}`));
    };
    stdout.on("data", onData);
    child.once("error", onError);
    child.once("close", onClose);
  });
}

export function reproCaptureArguments(display: string, videoPath: string) {
  const { captureEncoding } = REPRO_VIDEO_CONFIG;
  const input = `${display}.${REPRO_VIDEO_CONFIG.displayScreenIndex}+${REPRO_VIDEO_CONFIG.displayOffsetX},${REPRO_VIDEO_CONFIG.displayOffsetY}`;
  return [
    "-loglevel", "error", "-y", "-f", "x11grab", "-draw_mouse", "0",
    "-framerate", String(REPRO_VIDEO_CONFIG.framesPerSecond),
    "-video_size", `${REPRO_VIDEO_CONFIG.width}x${REPRO_VIDEO_CONFIG.height}`,
    "-i", input, "-an", "-c:v", captureEncoding.codec, "-preset", captureEncoding.preset,
    "-tune", captureEncoding.tune, "-crf", String(captureEncoding.crf),
    "-threads", String(captureEncoding.threads), "-pix_fmt", captureEncoding.pixelFormat,
    "-movflags", captureEncoding.moveMetadataToStart, "-progress", "pipe:1",
    "-stats_period", String(captureEncoding.progressIntervalSeconds), "-nostats", videoPath
  ];
}

export async function startReproRecording(captureDir: string): Promise<ReproRecording> {
  fs.mkdirSync(captureDir, { recursive: true });
  const xvfb = spawn("Xvfb", [
    "-displayfd", String(REPRO_VIDEO_CONFIG.displayFileDescriptor),
    "-screen", String(REPRO_VIDEO_CONFIG.displayScreenIndex),
    `${REPRO_VIDEO_CONFIG.width}x${REPRO_VIDEO_CONFIG.height}x${REPRO_VIDEO_CONFIG.displayDepth}`,
    "-nolisten", "tcp", "-ac"
  ], {
    env: childEnvironment(),
    ...unprivilegedOptions(),
    stdio: ["ignore", "pipe", "pipe"]
  });
  const xvfbDiagnostics = collectProcessDiagnostics(xvfb);
  let ffmpeg: ManagedProcess | undefined;
  try {
    const displayNumber = await firstOutputLine(
      xvfb,
      REPRO_VIDEO_CONFIG.displayStartTimeoutMs,
      "Xvfb",
      (line) => /^\d+$/.test(line) ? line : undefined,
      xvfbDiagnostics
    );
    const display = `:${displayNumber}`;
    const videoPath = path.join(captureDir, REPRO_VIDEO_CONFIG.captureFilename);
    ffmpeg = spawn("ffmpeg", reproCaptureArguments(display, videoPath), {
      env: childEnvironment({ DISPLAY: display }),
      ...unprivilegedOptions(),
      stdio: ["pipe", "pipe", "pipe"]
    });
    const ffmpegDiagnostics = collectProcessDiagnostics(ffmpeg);
    await firstOutputLine(
      ffmpeg,
      REPRO_VIDEO_CONFIG.recorderStartTimeoutMs,
      "FFmpeg display capture",
      (line) => line.startsWith("frame=") && Number(line.slice("frame=".length)) > 0 ? line : undefined,
      ffmpegDiagnostics
    );
    const readyAt = Date.now();
    let stopped = false;
    return {
      display,
      readyAt,
      stop: async (outputDir) => {
        const outputPath = path.join(outputDir, REPRO_VIDEO_CONFIG.captureFilename);
        if (stopped) return;
        stopped = true;
        try {
          await stopManagedProcess(
            ffmpeg!,
            () => ffmpeg!.stdin?.end("q\n"),
            REPRO_VIDEO_CONFIG.recorderStopTimeoutMs
          );
          if (ffmpeg!.exitCode !== 0) {
            const detail = ffmpegDiagnostics();
            throw new Error(`FFmpeg display capture exited with ${ffmpeg!.signalCode || ffmpeg!.exitCode || "unknown"}.${detail ? ` ${detail}` : ""}`);
          }
        } finally {
          await stopManagedProcess(xvfb, () => xvfb.kill("SIGTERM"), REPRO_VIDEO_CONFIG.recorderStopTimeoutMs);
        }
        fs.mkdirSync(outputDir, { recursive: true });
        if (path.resolve(videoPath) !== path.resolve(outputPath)) fs.renameSync(videoPath, outputPath);
      }
    };
  } catch (error) {
    if (ffmpeg) {
      await stopManagedProcess(ffmpeg, () => ffmpeg!.kill("SIGTERM"), REPRO_VIDEO_CONFIG.recorderStopTimeoutMs);
    }
    await stopManagedProcess(xvfb, () => xvfb.kill("SIGTERM"), REPRO_VIDEO_CONFIG.recorderStopTimeoutMs);
    throw error;
  }
}

type ChildProcessResult = { stdout: string; stderr: string };
type ChildProcessError = Error & {
  stdout?: string;
  stderr?: string;
  code?: number | null;
  signal?: NodeJS.Signals | null;
};

export async function runChildProcess(
  args: string[],
  extraEnvironment: Record<string, string>,
  options: { timeoutMs: number; maxBufferBytes: number; label: string; beforeForceStop?: () => void }
): Promise<ChildProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: path.resolve("."),
      env: childEnvironment(extraEnvironment),
      ...unprivilegedOptions(),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let failure: ChildProcessError | null = null;
    let forceStopPrepared = false;

    const stop = () => {
      if (!child.pid) return;
      if (!forceStopPrepared) {
        forceStopPrepared = true;
        try {
          options.beforeForceStop?.();
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          const diagnostic = `${options.label} could not prepare for forced shutdown: ${detail}`;
          if (failure) failure.message = `${failure.message} ${diagnostic}`;
          else failure = new Error(diagnostic);
        }
      }
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      if (failure) return;
      outputBytes += chunk.length;
      if (outputBytes > options.maxBufferBytes) {
        failure = new Error(`${options.label} exceeded its output limit.`);
        stop();
        return;
      }
      chunks.push(chunk);
    };

    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.once("error", (error) => {
      failure = error;
    });
    const timeout = setTimeout(() => {
      failure = new Error(`${options.label} timed out.`);
      stop();
    }, options.timeoutMs);
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      const result = {
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8")
      };
      if (!failure && code === 0) {
        resolve(result);
        return;
      }
      const error = failure || new Error(`${options.label} exited with ${signal || code || "an unknown error"}.`);
      Object.assign(error, result, { code, signal });
      reject(error);
    });
  });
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
  if (fullPath.includes(`${path.sep}.playwright-artifacts-`)) return null;
  if (/^page_[0-9a-f]{32}-\d+\.jpeg$/i.test(path.basename(fullPath))) return null;
  if (path.basename(fullPath) === REPRO_STEP_TIMING_FILENAME) {
    return {
      kind: "repro_step_timing",
      filename: REPRO_STEP_TIMING_FILENAME,
      size: fs.statSync(fullPath).size,
      path: fullPath
    };
  }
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
  return Buffer.concat([
    Buffer.from(`import "./${PROVISIONAL_RESULT_FILENAME}";\nimport "./${VIDEO_CURSOR_FILENAME}";\n`),
    content
  ]);
}

function nativeZoomTestProxySource() {
  const playwrightModuleUrl = JSON.stringify(PLAYWRIGHT_TEST_MODULE_URL);
  const nativeZoomExtensionPath = JSON.stringify(NATIVE_ZOOM_EXTENSION_PATH);
  const reproBrowserConfigModuleUrl = JSON.stringify(REPRO_BROWSER_CONFIG_MODULE_URL);
  return `import path from "node:path";
import { chromium, test as base } from ${playwrightModuleUrl};
import { resolveReproBrowserConfig } from ${reproBrowserConfigModuleUrl};
export * from ${playwrightModuleUrl};

const { executablePath, launchArguments, slowMotionMs, useNativeVideo, videoSize } = resolveReproBrowserConfig();
const nativeZoomExtensionPath = ${nativeZoomExtensionPath};

export const test = base.extend({
  context: async ({ _combinedContextOptions, storageState }, use) => {
    const context = await chromium.launchPersistentContext("", {
      ..._combinedContextOptions,
      headless: useNativeVideo,
      slowMo: slowMotionMs,
      ignoreDefaultArgs: ["--disable-extensions"],
      args: [
        ...launchArguments,
        \`--disable-extensions-except=\${nativeZoomExtensionPath}\`,
        \`--load-extension=\${nativeZoomExtensionPath}\`
      ],
      ...(executablePath ? { executablePath } : useNativeVideo ? { channel: "chromium" } : {}),
      viewport: videoSize,
      serviceWorkers: "allow",
      ...(useNativeVideo ? {
        recordVideo: {
          dir: path.resolve(process.env.QA_REPRO_OUTPUT_DIR || "data/artifacts/runs/playwright-output"),
          size: videoSize
        }
      } : {})
    });
    try {
      if (storageState) await context.setStorageState(storageState);
      if (!context.serviceWorkers().length) {
        await context.waitForEvent("serviceworker", { timeout: 10_000 });
      }
      await use(context);
    } finally {
      await context.close();
    }
  },
  page: async ({ context }, use) => {
    await use(context.pages()[0] || await context.newPage());
  }
});

export default test;
`;
}

export function prepareReproScript(content: Buffer, filename: string, runDir: string) {
  const scriptPath = path.join(runDir, `repro.spec${path.extname(filename).toLowerCase()}`);
  fs.writeFileSync(path.join(runDir, PROVISIONAL_RESULT_FILENAME), PROVISIONAL_RESULT_SOURCE, { mode: 0o444 });
  const videoCursorPath = path.join(runDir, VIDEO_CURSOR_FILENAME);
  fs.copyFileSync(VIDEO_CURSOR_SOURCE, videoCursorPath);
  fs.chmodSync(videoCursorPath, 0o444);
  const playwrightTestProxyDir = path.join(runDir, "node_modules", ...PLAYWRIGHT_TEST_PROXY_PACKAGE.split("/"));
  fs.mkdirSync(playwrightTestProxyDir, { recursive: true });
  fs.writeFileSync(
    path.join(playwrightTestProxyDir, "package.json"),
    JSON.stringify({ name: PLAYWRIGHT_TEST_PROXY_PACKAGE, type: "module", exports: "./index.mjs" }),
    { mode: 0o444 }
  );
  fs.writeFileSync(path.join(playwrightTestProxyDir, "index.mjs"), nativeZoomTestProxySource(), { mode: 0o444 });
  fs.writeFileSync(scriptPath, decorateReproScript(content), { mode: 0o444 });
  return scriptPath;
}

export async function trimVideo(videoPath: string, startMs: number, durationMs = 0) {
  const trimStart = Number.isFinite(startMs) && startMs > 0;
  const trimEnd = Number.isFinite(durationMs) && durationMs > 0;
  if (!trimStart && !trimEnd) return;
  const trimmedPath = path.join(path.dirname(videoPath), `.trimmed-${path.basename(videoPath)}`);
  const { trimEncoding } = REPRO_VIDEO_CONFIG;
  try {
    await execFileAsync("ffmpeg", [
      "-loglevel", "error", "-y",
      ...(trimStart ? ["-ss", (startMs / 1000).toFixed(3)] : []),
      "-i", videoPath,
      ...(trimEnd ? ["-t", (durationMs / 1000).toFixed(3)] : []),
      "-map", "0:v:0", "-an", "-c:v", trimEncoding.codec, "-preset", trimEncoding.preset,
      "-crf", String(trimEncoding.crf), "-threads", String(trimEncoding.threads),
      "-pix_fmt", trimEncoding.pixelFormat, "-movflags", trimEncoding.moveMetadataToStart, trimmedPath
    ]);
    fs.renameSync(trimmedPath, videoPath);
  } catch (error) {
    fs.rmSync(trimmedPath, { force: true });
    throw new Error(
      `Video trimming failed for ${path.basename(videoPath)}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

function videoStartAt(timing: VideoTiming) {
  return Number(timing.steps?.[0]?.startedAt ?? timing.firstActionAt);
}

export function videoStartOffset(recordingReadyAt: number, timing: VideoTiming) {
  const startMs = videoStartAt(timing) - recordingReadyAt;
  return Number.isFinite(startMs) && startMs > 0 ? startMs : 0;
}

export function videoTrimDuration(recordingReadyAt: number, timing: VideoTiming) {
  const durationMs = Number(timing.videoEndedAt) - recordingReadyAt - videoStartOffset(recordingReadyAt, timing);
  return Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
}

export function reproStepTimingArtifact(timing: VideoTiming, expectedStepCount: number, trimmed = true) {
  if (!expectedStepCount) return null;
  const steps = timing.steps || [];
  if (steps.length !== expectedStepCount) {
    throw new Error(`Expected ${expectedStepCount} repro step marker${expectedStepCount === 1 ? "" : "s"} to execute, but recorded ${steps.length}.`);
  }
  const baseAt = trimmed ? videoStartAt(timing) : Number(timing.captureStartedAt);
  if (!Number.isFinite(baseAt)) throw new Error("The repro video start time was not recorded.");
  return {
    version: 1 as const,
    steps: steps.map((step, offset) => {
      if (step.index !== offset + 1 || !Number.isFinite(step.startedAt)) {
        throw new Error(`Repro step markers must execute sequentially from Repro 1; received Repro ${step.index}.`);
      }
      return { index: step.index, startMs: Math.max(0, step.startedAt - baseAt) };
    })
  };
}

export function writeReproStepTimingArtifact(
  outputDir: string,
  timingPath: string,
  expectedStepCount: number,
  trimmed = true
) {
  if (!expectedStepCount) return;
  const timing = JSON.parse(fs.readFileSync(timingPath, "utf8")) as VideoTiming;
  const artifact = reproStepTimingArtifact(timing, expectedStepCount, trimmed);
  fs.writeFileSync(path.join(outputDir, REPRO_STEP_TIMING_FILENAME), JSON.stringify(artifact));
}

export function recordVideoEnd(timingPath: string, videoEndedAt = Date.now()) {
  const timing = fs.existsSync(timingPath)
    ? JSON.parse(fs.readFileSync(timingPath, "utf8")) as VideoTiming
    : {};
  if (Number.isFinite(timing.videoEndedAt)) return;
  fs.writeFileSync(timingPath, JSON.stringify({ ...timing, videoEndedAt }));
}

export async function trimRecordedVideos(outputDir: string, timingPath: string, recordingReadyAt: number) {
  if (!fs.existsSync(timingPath)) return [];
  let timing: VideoTiming;
  try {
    timing = JSON.parse(fs.readFileSync(timingPath, "utf8")) as VideoTiming;
  } catch (error) {
    return [`Video trimming skipped because its timing metadata could not be read: ${error instanceof Error ? error.message : String(error)}`];
  }
  const diagnostics: string[] = [];
  for (const videoPath of walkFiles(outputDir).filter((candidate) => path.extname(candidate).toLowerCase() === ".mp4")) {
    try {
      await trimVideo(
        videoPath,
        videoStartOffset(recordingReadyAt, timing),
        videoTrimDuration(recordingReadyAt, timing)
      );
    } catch (error) {
      diagnostics.push(error instanceof Error ? error.message : String(error));
    }
  }
  return diagnostics;
}

export function missingReproResultError(stdout: string, stderr: string) {
  const diagnostics = runnerDiagnostics(stdout, stderr);
  return diagnostics
    ? `Missing structured result file. Runner diagnostics:\n${diagnostics.slice(-8_000)}`
    : "Missing structured result file.";
}

function runnerDiagnostics(stdout: string, stderr: string) {
  return [stdout, stderr].map((value) => value.trim()).filter(Boolean).join("\n\n");
}

export function readReproResult(resultPath: string, stdout = "", stderr = ""): ReproResult {
  if (!fs.existsSync(resultPath)) {
    return {
      outcome: "failed_to_run",
      summary: "Repro script did not write QA_REPRO_RESULT_PATH.",
      error: missingReproResultError(stdout, stderr)
    };
  }
  if (fs.statSync(resultPath).size > 64 * 1024) {
    return { outcome: "failed_to_run", summary: "Repro result file was too large.", error: "Result exceeds 64 KiB." };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(resultPath, "utf8")) as Record<string, unknown>;
    if (parsed.bugsprayProvisional === true) {
      return {
        outcome: "inconclusive",
        summary: "Repro stopped before writing a final result.",
        error: runnerDiagnostics(stdout, stderr).slice(-8_000) || "The repro did not replace its provisional result."
      };
    }
    if (parsed.outcome === "failed_to_run") {
      return {
        outcome: "inconclusive",
        summary: typeof parsed.summary === "string" && parsed.summary
          ? parsed.summary.slice(0, 10_000)
          : "Repro script reported a runner-owned outcome.",
        error: [
          "Repro scripts cannot report failed_to_run; use inconclusive for script-level setup, result, or cleanup failures.",
          typeof parsed.error === "string" ? parsed.error : ""
        ].filter(Boolean).join("\n").slice(0, 20_000)
      };
    }
    if (typeof parsed.outcome !== "string" || !scriptOutcomes.has(parsed.outcome)) {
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

export function withReproStepTimingError(result: ReproResult, stepTimingError: string): ReproResult {
  if (!stepTimingError || result.outcome === "failed_to_run") return result;
  return {
    outcome: "inconclusive",
    summary: result.summary,
    error: result.error?.includes(stepTimingError)
      ? result.error
      : [result.error, `Repro step timing failed: ${stepTimingError}`].filter(Boolean).join("\n\n")
  };
}

async function runRepro(runId: string, bundle: ReproBundle, upload: (artifact: OutputArtifact) => Promise<string>) {
  const runDir = prepareRunDirectory(runId);
  const scriptPath = prepareReproScript(bundle.script.content, bundle.script.filename, runDir);
  const resultPath = path.join(runDir, "result.json");
  const videoStartPath = path.join(runDir, "video-start.txt");
  const outputDir = path.join(runDir, "playwright-output");
  fs.mkdirSync(outputDir);
  if (process.getuid?.() === 0) fs.chownSync(outputDir, 1000, 1000);
  const statePath = bundle.storageState ? writeStorageState(runDir, bundle.storageState) : "";

  let stdout = "";
  let stderr = "";
  let exitCode: number | null = 0;
  let recording: ReproRecording | undefined;
  try {
    recording = await startReproRecording(runDir);
    const result = await runChildProcess(
      [path.resolve("node_modules/@playwright/test/cli.js"), "test", scriptPath, "--config", path.resolve("playwright.repro.config.ts")],
      {
        QA_FINDING_ID: bundle.findingId,
        QA_REPRO_RUN_ID: runId,
        QA_REPRO_RESULT_PATH: resultPath,
        QA_REPRO_VIDEO_START_PATH: videoStartPath,
        QA_REPRO_OUTPUT_DIR: outputDir,
        QA_REPRO_TEST_DIR: runDir,
        QA_REPRO_TIMEOUT_SECONDS: String(bundle.timeoutSeconds),
        QA_REPRO_VIDEO_WIDTH: String(REPRO_VIDEO_CONFIG.width),
        QA_REPRO_VIDEO_HEIGHT: String(REPRO_VIDEO_CONFIG.height),
        APP_BASE_URL: bundle.appBaseUrl,
        DISPLAY: recording.display,
        ...(statePath ? { PLAYWRIGHT_STORAGE_STATE: statePath } : {})
      },
      {
        timeoutMs: (bundle.timeoutSeconds + REPRO_SHUTDOWN_GRACE_SECONDS) * 1000,
        maxBufferBytes: REPRO_CHILD_MAX_BUFFER_BYTES,
        label: "Playwright repro",
        beforeForceStop: () => recordVideoEnd(videoStartPath)
      }
    );
    stdout = result.stdout;
    stderr = result.stderr;
  } catch (error) {
    const execError = error as Error & { stdout?: string; stderr?: string; code?: number | string; signal?: string };
    stdout = execError.stdout || "";
    stderr = [execError.stderr, execError.message].filter(Boolean).join("\n");
    exitCode = typeof execError.code === "number" ? execError.code : null;
    if (execError.signal && !stderr.includes(execError.signal)) stderr += `\nSignal: ${execError.signal}`;
  } finally {
    if (recording) {
      try {
        await recording.stop(outputDir);
      } catch (error) {
        stderr = [stderr, `Video recording failed: ${error instanceof Error ? error.message : String(error)}`]
          .filter(Boolean).join("\n");
        exitCode = null;
      }
    }
  }

  if (recording) {
    const trimDiagnostics = await trimRecordedVideos(outputDir, videoStartPath, recording.readyAt);
    stderr = [stderr, ...trimDiagnostics].filter(Boolean).join("\n");
  }
  let stepTimingError = "";
  try {
    writeReproStepTimingArtifact(outputDir, videoStartPath, bundle.reproStepCount);
  } catch (error) {
    stepTimingError = error instanceof Error ? error.message : String(error);
    stderr = [stderr, `Repro step timing failed: ${stepTimingError}`].filter(Boolean).join("\n");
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
  const result = readReproResult(resultPath, stdout, stderr);
  return {
    ...withReproStepTimingError(result, stepTimingError),
    exitCode,
    artifactIds
  } satisfies Completion;
}

type AuthChildInput = {
  statePath: string;
  loginUrl: string;
  verifyUrl: string;
  authStateOrigin?: string;
  timeoutSeconds: number;
  automaticReauth?: AutomaticReauth;
};

type AuthChildResult = {
  valid: boolean;
  error: string | null;
  storageState?: Record<string, unknown>;
  reauthenticated?: boolean;
};

type PlaywrightStorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

function cookieAppliesToHost(domain: string, hostname: string) {
  const cookieDomain = domain.replace(/^\./, "");
  return hostname === cookieDomain || hostname.endsWith(`.${cookieDomain}`);
}

function storageStateForApplicationOrigin(
  state: PlaywrightStorageState,
  authStateOrigin: string | undefined,
  verifyUrl: string
): PlaywrightStorageState {
  if (!authStateOrigin) return state;
  const source = new URL(authStateOrigin);
  const target = new URL(verifyUrl);
  if (source.origin === target.origin) return state;

  const sourceCookies = state.cookies.filter((cookie) =>
    cookieAppliesToHost(cookie.domain, source.hostname) && !cookieAppliesToHost(cookie.domain, target.hostname)
  );
  const copiedCookieKeys = new Set(sourceCookies.map((cookie) => `${cookie.name}\0${cookie.path}`));
  const cookies = state.cookies
    .filter((cookie) => !cookieAppliesToHost(cookie.domain, target.hostname) ||
      !copiedCookieKeys.has(`${cookie.name}\0${cookie.path}`))
    .concat(sourceCookies.map((cookie) => ({ ...cookie, domain: target.hostname })));
  const sourceStorage = state.origins.find(({ origin }) => origin === source.origin);
  const origins = sourceStorage
    ? state.origins.filter(({ origin }) => origin !== target.origin)
      .concat({ ...sourceStorage, origin: target.origin })
    : state.origins;
  return { cookies, origins };
}

async function transferAuthStateToApplicationOrigin(
  page: Page,
  authStateOrigin: string | undefined,
  verifyUrl: string
) {
  if (!authStateOrigin) return;
  const targetOrigin = new URL(verifyUrl).origin;
  if (new URL(authStateOrigin).origin === targetOrigin) return;
  const context = page.context();
  const state = storageStateForApplicationOrigin(await context.storageState(), authStateOrigin, verifyUrl);
  await context.addCookies(state.cookies.filter((cookie) =>
    cookieAppliesToHost(cookie.domain, new URL(verifyUrl).hostname)
  ));
  const targetStorage = state.origins.find(({ origin }) => origin === targetOrigin);
  if (targetStorage) {
    await context.addInitScript(({ origin, entries }) => {
      if (window.location.origin !== origin) return;
      window.localStorage.clear();
      for (const { name, value } of entries) window.localStorage.setItem(name, value);
    }, { origin: targetOrigin, entries: targetStorage.localStorage });
  }
}

function sameLoginPage(current: URL, login: URL, applicationOrigin = login.origin) {
  const normalize = (pathname: string) => pathname.replace(/\/+$/, "") || "/";
  const currentPath = normalize(current.pathname);
  const loginPath = normalize(login.pathname);
  return (current.origin === login.origin || current.origin === applicationOrigin) &&
    (currentPath === loginPath || (loginPath !== "/" && currentPath.startsWith(`${loginPath}/`)));
}

function authenticatedPage(page: Page, loginUrl: string, verifyUrl: string) {
  try {
    const current = new URL(page.url());
    const verifyOrigin = new URL(verifyUrl).origin;
    return current.origin === verifyOrigin && !sameLoginPage(current, new URL(loginUrl), verifyOrigin);
  } catch {
    return false;
  }
}

function signInCompletedPage(page: Page, loginUrl: string, verifyUrl: string, authStateOrigin?: string) {
  if (authenticatedPage(page, loginUrl, verifyUrl)) return true;
  try {
    const current = new URL(page.url());
    const login = new URL(loginUrl);
    const sourceOrigin = authStateOrigin ? new URL(authStateOrigin).origin : login.origin;
    return (current.origin === login.origin || current.origin === sourceOrigin) &&
      !sameLoginPage(current, login, sourceOrigin);
  } catch {
    return false;
  }
}

/** Append page-origin diagnostics without adding URL credentials, paths, queries, or fragments. */
export function describeDiscoverySignInFailure(input: { message: string; pageUrl: string; signInComplete: boolean }) {
  const origin = URL.canParse(input.pageUrl) ? new URL(input.pageUrl).origin : "unknown";
  return `${input.message} [sign-in context: origin=${origin}; completed=${input.signInComplete}]`;
}

async function settleAuthPage(page: Page) {
  await page.waitForLoadState("domcontentloaded", { timeout: AUTH_NETWORK_IDLE_TIMEOUT_MS }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: AUTH_NETWORK_IDLE_TIMEOUT_MS }).catch(() => {});
  await page.waitForTimeout(AUTH_REDIRECT_SETTLE_MS);
}

function observeAuthApplicationFailure(page: Page) {
  let failure: string | null = null;
  const record = (url: string, detail: string) => {
    if (failure) return;
    let origin = "the application API";
    try {
      origin = new URL(url).origin;
    } catch {}
    failure = `${APPLICATION_UNAVAILABLE_ERROR_PREFIX}request to ${origin} ${detail}.`;
  };
  page.on("requestfailed", (request) => {
    const error = request.failure()?.errorText || "network error";
    if ((request.resourceType() === "fetch" || request.resourceType() === "xhr") && error !== "net::ERR_ABORTED") {
      record(request.url(), `failed (${error})`);
    }
  });
  page.on("response", (response) => {
    const resourceType = response.request().resourceType();
    if ((resourceType === "fetch" || resourceType === "xhr") && response.status() >= 500) {
      record(response.url(), `returned HTTP ${response.status()}`);
    }
  });
  return () => failure;
}

function authenticationHttpFailure(status: number | undefined, verifyUrl: string) {
  return `${APPLICATION_UNAVAILABLE_ERROR_PREFIX}${new URL(verifyUrl).origin} returned HTTP ${status ?? "no response"} before authentication could be verified. Check preview deployment and access; this does not establish that saved credentials are invalid.`;
}

function authenticationFailureSummary(error: string | null) {
  return error?.startsWith(APPLICATION_UNAVAILABLE_ERROR_PREFIX)
    ? "Application unavailable; authentication could not be verified."
    : "Authentication state is invalid.";
}

/** Accept completed sign-in navigation even when it replaces a form control during an action. */
async function automaticReauthenticatePage(
  page: Page,
  input: Pick<AuthChildInput, "loginUrl" | "verifyUrl" | "authStateOrigin" | "automaticReauth">,
  navigationTimeoutMs: number
) {
  const credentials = input.automaticReauth!;
  page.setDefaultTimeout(navigationTimeoutMs);
  page.setDefaultNavigationTimeout(navigationTimeoutMs);
  const signInOrigins = new Set([
    new URL(input.verifyUrl).origin,
    new URL(input.loginUrl).origin,
    ...(input.authStateOrigin ? [new URL(input.authStateOrigin).origin] : []),
    ...credentials.allowedOrigins
  ]);
  await page.goto(input.loginUrl, { waitUntil: "domcontentloaded", timeout: navigationTimeoutMs });
  await settleAuthPage(page);

  for (let attempt = 0; attempt < AUTOMATIC_REAUTH_MAX_ATTEMPTS &&
    !signInCompletedPage(page, input.loginUrl, input.verifyUrl, input.authStateOrigin); attempt += 1) {
    const currentOrigin = new URL(page.url()).origin;
    if (!signInOrigins.has(currentOrigin)) {
      throw new Error(`Sign-in navigated to unapproved origin ${currentOrigin}.`);
    }

    const continueWithEmail = page.getByRole("button", { name: /continue with email/i }).first();
    const username = page.locator([
      'input[type="email"]:visible',
      'input[name="email"]:visible',
      'input[name="username"]:visible',
      'input[autocomplete="username"]:visible'
    ].join(", ")).first();
    const password = page.locator([
      'input[type="password"]:visible',
      'input[name="password"]:visible',
      'input[autocomplete="current-password"]:visible'
    ].join(", ")).first();
    const fields = username.or(password).first();
    let interactionError: unknown;
    try {
      await continueWithEmail.or(fields).first().waitFor({ state: "visible", timeout: navigationTimeoutMs }).catch(() => {
        throw new Error("The sign-in page did not expose a supported email/password form.");
      });
      if (await continueWithEmail.isVisible().catch(() => false)) {
        await continueWithEmail.click();
        await fields.waitFor({ state: "visible", timeout: navigationTimeoutMs }).catch(() => {
          throw new Error("The sign-in page did not expose a supported email/password form.");
        });
      }

      const hasUsername = await username.isVisible().catch(() => false);
      const hasPassword = await password.isVisible().catch(() => false);
      if (!hasUsername && !hasPassword) {
        throw new Error("The sign-in page did not expose a supported email/password form.");
      }
      if (hasUsername) await username.fill(credentials.username);
      if (hasPassword) await password.fill(credentials.password);

      const submit = page.locator('button[type="submit"]:visible, input[type="submit"]:visible').first();
      if (await submit.isVisible().catch(() => false)) await submit.click({ noWaitAfter: true });
      else await (hasPassword ? password : username).press("Enter", { noWaitAfter: true });
    } catch (error) {
      interactionError = error;
    }
    await settleAuthPage(page);
    if (interactionError && !signInCompletedPage(page, input.loginUrl, input.verifyUrl, input.authStateOrigin)) {
      throw interactionError;
    }
  }

  await transferAuthStateToApplicationOrigin(page, input.authStateOrigin, input.verifyUrl);
  const response = await page.goto(input.verifyUrl, { waitUntil: "domcontentloaded", timeout: navigationTimeoutMs });
  await settleAuthPage(page);
  if (!authenticatedPage(page, input.loginUrl, input.verifyUrl)) {
    throw new Error("The application returned to the login page.");
  }
  if (!response || response.status() < 200 || response.status() >= 300) {
    throw new Error(authenticationHttpFailure(response?.status(), input.verifyUrl));
  }
}

export async function validateAuthInChild(input: AuthChildInput): Promise<AuthChildResult> {
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const initialStorageState = JSON.parse(fs.readFileSync(input.statePath, "utf8")) as PlaywrightStorageState;
    const context = await browser.newContext({
      storageState: storageStateForApplicationOrigin(initialStorageState, input.authStateOrigin, input.verifyUrl)
    });
    const allowedOrigins = [
      new URL(input.verifyUrl).origin,
      new URL(input.loginUrl).origin,
      ...(input.authStateOrigin ? [new URL(input.authStateOrigin).origin] : []),
      ...(input.automaticReauth?.allowedOrigins || [])
    ];
    await context.route("**/*", async (route) => {
      const request = route.request();
      if (request.isNavigationRequest() && !request.frame().parentFrame() &&
        !discoveryNavigationAllowed(request.url(), allowedOrigins)) {
        await route.abort("blockedbyclient");
        return;
      }
      await route.continue();
    });
    const page = await context.newPage();
    const applicationFailure = observeAuthApplicationFailure(page);
    const response = await page.goto(input.verifyUrl, {
      waitUntil: "domcontentloaded",
      timeout: input.timeoutSeconds * 1000
    });
    await settleAuthPage(page);
    const initialApplicationFailure = applicationFailure();
    if (initialApplicationFailure) return { valid: false, error: initialApplicationFailure };
    // A denied/missing preview document is not a login rejection. Do not submit credentials
    // or mark the saved session invalid on the strength of an infrastructure response.
    if (!response || response.status() >= 400) {
      return { valid: false, error: authenticationHttpFailure(response?.status(), input.verifyUrl) };
    }
    let reauthenticated = false;
    if (!authenticatedPage(page, input.loginUrl, input.verifyUrl)) {
      if (!input.automaticReauth) {
        const current = new URL(page.url());
        return sameLoginPage(current, new URL(input.loginUrl), new URL(input.verifyUrl).origin)
          ? { valid: false, error: "Authentication validation redirected to the login page." }
          : { valid: false, error: "Authentication validation redirected outside the application origin." };
      }
      try {
        await automaticReauthenticatePage(page, input, input.timeoutSeconds * 1000);
        reauthenticated = true;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return {
          valid: false,
          error: applicationFailure() ||
            (detail.startsWith(APPLICATION_UNAVAILABLE_ERROR_PREFIX) ? detail : `${AUTOMATIC_REAUTH_ERROR_PREFIX}${detail}`)
        };
      }
    }
    const finalApplicationFailure = applicationFailure();
    if (finalApplicationFailure) return { valid: false, error: finalApplicationFailure };
    if (!reauthenticated && (!response || response.status() < 200 || response.status() >= 300)) {
      return { valid: false, error: authenticationHttpFailure(response?.status(), input.verifyUrl) };
    }
    return {
      valid: true,
      error: null,
      storageState: await context.storageState() as Record<string, unknown>,
      reauthenticated
    };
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

async function checkAuthState(
  runId: string,
  bundle: Pick<ValidateAuthBundle, "timeoutSeconds" | "storageState" | "loginUrl" | "verifyUrl"> & {
    authStateOrigin?: string;
    automaticReauth?: AutomaticReauth;
  }
) {
  const runDir = prepareRunDirectory(runId);
  try {
    const statePath = writeStorageState(runDir, bundle.storageState);
    const inputPath = path.join(runDir, "auth-input.json");
    const outputPath = path.join(runDir, "auth-result.json");
    fs.writeFileSync(inputPath, JSON.stringify({
      statePath,
      loginUrl: bundle.loginUrl,
      verifyUrl: bundle.verifyUrl,
      authStateOrigin: bundle.authStateOrigin,
      timeoutSeconds: bundle.timeoutSeconds,
      automaticReauth: bundle.automaticReauth
    }), { mode: 0o600 });
    if (process.getuid?.() === 0) fs.chownSync(inputPath, 1000, 1000);
    await runChildProcess(
      [path.resolve("node_modules/tsx/dist/cli.mjs"), RUNNER_SOURCE],
      {
        QA_RUNNER_AUTH_CHILD_INPUT: inputPath,
        QA_RUNNER_AUTH_CHILD_OUTPUT: outputPath
      },
      {
        timeoutMs: (bundle.timeoutSeconds * AUTH_CHILD_NAVIGATION_MULTIPLIER + AUTH_CHILD_GRACE_SECONDS) * 1000,
        maxBufferBytes: AUTH_CHILD_MAX_BUFFER_BYTES,
        label: "Authentication validation"
      }
    );
    const result = JSON.parse(fs.readFileSync(outputPath, "utf8")) as AuthChildResult;
    if (result.storageState) result.storageState = storageState(result.storageState);
    return result;
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
}

async function runAuthValidation(runId: string, bundle: ValidateAuthBundle): Promise<Completion> {
  const result = await checkAuthState(runId, bundle);
  return result.valid
    ? { outcome: "reproduced", summary: "Authentication state is valid.", error: null, exitCode: null, artifactIds: [] }
    : {
        outcome: "failed_to_run",
        summary: authenticationFailureSummary(result.error),
        error: result.error || "Authentication validation failed.",
        exitCode: null,
        artifactIds: []
      };
}

type DiscoveryLocator = {
  by: "role" | "label" | "testId" | "text" | "css";
  value?: string;
  role?: string;
  name?: string;
  exact?: boolean;
};

type DiscoveryPosition = { x: number; y: number };

type DiscoveryAction = {
  action: "snapshot" | "navigate" | "click" | "drag" | "fill" | "press" | "select" | "check" | "console" | "network" | "environment" | "tap" | "upload_files" | "downloads" | "read_download";
  url?: string;
  locator?: DiscoveryLocator;
  source?: DiscoveryLocator;
  target?: DiscoveryLocator;
  sourcePosition?: DiscoveryPosition;
  targetPosition?: DiscoveryPosition;
  value?: string;
  values?: string[];
  checked?: boolean;
  environment?: unknown;
  files?: unknown;
  downloadId?: string;
  offset?: number;
  maxBytes?: number;
  encoding?: "utf8" | "base64";
  viaChooser?: boolean;
};

function parseDiscoveryAction(value: unknown): DiscoveryAction {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Action body must be an object.");
  const input = value as Record<string, unknown>;
  const supported = new Set(["snapshot", "navigate", "click", "drag", "fill", "press", "select", "check", "console", "network", "environment", "tap", "upload_files", "downloads", "read_download"]);
  if (typeof input.action !== "string" || !supported.has(input.action)) throw new Error("Unsupported browser action.");
  return input as DiscoveryAction;
}

async function readJsonBody(request: IncomingMessage, maxBytes = 64 * 1024) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) throw new Error(`Request body exceeds ${maxBytes} bytes.`);
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

function discoveryLocator(page: Page, input: DiscoveryLocator | undefined): Locator {
  if (!input || typeof input !== "object") throw new Error("locator is required.");
  const exact = input.exact ?? true;
  if (input.by === "role") {
    if (!input.role) throw new Error("locator.role is required for a role locator.");
    return page.getByRole(input.role as Parameters<Page["getByRole"]>[0], {
      ...(input.name ? { name: input.name } : {}),
      exact
    });
  }
  if (!input.value) throw new Error(`locator.value is required for a ${input.by} locator.`);
  if (input.by === "label") return page.getByLabel(input.value, { exact });
  if (input.by === "testId") return page.getByTestId(input.value);
  if (input.by === "text") return page.getByText(input.value, { exact });
  if (input.by === "css") return page.locator(input.value);
  throw new Error("Unsupported locator strategy.");
}

async function uniqueLocator(page: Page, input: DiscoveryLocator | undefined) {
  const locator = discoveryLocator(page, input);
  const count = await locator.count();
  if (count !== 1) throw new Error(`Locator matched ${count} elements; refine it until exactly one element matches.`);
  return locator;
}

/**
 * Holds one server-issued fence for exactly the time a discovery browser context is being
 * initialized. The browser is not returned to its caller until its final state has been accepted,
 * and a failed heartbeat aborts initialization before the context can become actionable.
 */
export async function runWithDiscoveryContextState<T>(
  client: DiscoveryContextStateClient,
  initialize: (
    lease: DiscoveryContextStateLease,
    signal: AbortSignal
  ) => Promise<{ value: T; storageState: Record<string, unknown> }>,
  options: { heartbeatIntervalMs?: number } = {}
) {
  const lease = await client.acquire();
  const controller = new AbortController();
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30_000;
  let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
  let heartbeatInFlight: Promise<void> = Promise.resolve();
  let stopped = false;
  let rejectHeartbeat!: (error: unknown) => void;
  const heartbeatFailure = new Promise<never>((_resolve, reject) => {
    rejectHeartbeat = reject;
  });
  const scheduleHeartbeat = () => {
    if (stopped) return;
    heartbeatTimer = setTimeout(() => {
      heartbeatInFlight = client.heartbeat(lease.fenceToken);
      void heartbeatInFlight.then(scheduleHeartbeat, (error) => {
        if (stopped) return;
        stopped = true;
        controller.abort(error);
        rejectHeartbeat(error);
      });
    }, heartbeatIntervalMs);
  };
  const stopHeartbeat = () => {
    stopped = true;
    if (heartbeatTimer) clearTimeout(heartbeatTimer);
  };
  scheduleHeartbeat();

  try {
    const initialized = await Promise.race([
      initialize(lease, controller.signal),
      heartbeatFailure
    ]);
    stopHeartbeat();
    await heartbeatInFlight;
    if (controller.signal.aborted) throw controller.signal.reason;
    await client.complete(lease.fenceToken, initialized.storageState);
    return initialized.value;
  } catch (error) {
    stopHeartbeat();
    if (!controller.signal.aborted) controller.abort(error);
    await heartbeatInFlight.catch(() => {});
    try {
      await client.fail(lease.fenceToken, error instanceof Error ? error.message : String(error));
    } catch (callbackError) {
      // Preserve the initialization error; the expiring lease recovers if its failure callback fails.
      console.error("Could not release failed discovery initialization:", callbackError);
    }
    throw error;
  }
}

/** Serve one isolated authenticated browser until the runner receives its shutdown signal. */
export async function runDiscoveryServer(bundle: DiscoveryBundle, contextState: DiscoveryContextStateClient) {
  const allowedOrigin = new URL(bundle.allowedOrigin).origin;
  const outputDir = prepareRunDirectory(`discovery-${crypto.randomUUID()}`);
  const consoleMessages: Array<Record<string, unknown>> = [];
  const networkRequests: Array<Record<string, unknown>> = [];
  const downloads = new DiscoveryDownloads(path.join(outputDir, "downloads"));
  let environment: DiscoveryEnvironment = {};
  let browser: Browser | null = await chromium.launch({ headless: true });
  let context!: BrowserContext;
  let page!: Page;
  let recording = false;
  let currentStorageState: PlaywrightStorageState | undefined;

  const ensureAllowedPage = (candidate = page) => {
    const current = new URL(candidate.url());
    if (current.origin !== allowedOrigin) throw new Error(`Browser navigation left the allowed origin ${allowedOrigin}.`);
  };

  const observePage = (candidate: Page) => {
    candidate.on("download", download => {
      void downloads.capture(download).catch(error => console.error("Could not retain discovery download:", error));
    });
    candidate.on("console", (message) => {
      consoleMessages.push({ type: message.type(), text: message.text(), url: candidate.url() });
      if (consoleMessages.length > 200) consoleMessages.shift();
    });
    candidate.on("response", (response) => {
      networkRequests.push({ method: response.request().method(), url: response.url(), status: response.status() });
      if (networkRequests.length > 500) networkRequests.shift();
    });
  };

  const openContext = async (
    recordVideo: boolean,
    preferredState?: PlaywrightStorageState,
    nextEnvironment = environment,
    routeUrl?: string
  ) => {
    let initializingContext: BrowserContext | undefined;
    let removeAbortListener = () => {};
    try {
      const initialized = await runWithDiscoveryContextState(contextState, async (lease, signal) => {
        let authenticationOriginsAllowed = Boolean(lease.automaticReauth);
        const signInOrigins = new Set([
          allowedOrigin,
          new URL(bundle.loginUrl).origin,
          ...(lease.automaticReauth?.allowedOrigins || [])
        ]);
        if (signal.aborted) throw signal.reason;
        const nextContext = await browser!.newContext({
          storageState: storageStateForApplicationOrigin(
            discoveryContextSeed(lease.storageState, preferredState) as PlaywrightStorageState,
            bundle.authStateOrigin,
            bundle.verifyUrl
          ),
          ...discoveryContextOptions(nextEnvironment),
          ...(recordVideo ? { recordVideo: { dir: outputDir, size: { width: 1280, height: 720 } } } : {})
        });
        initializingContext = nextContext;
        if (signal.aborted) {
          await nextContext.close().catch(() => {});
          throw signal.reason;
        }
        const abortInitialization = () => void nextContext.close().catch(() => {});
        signal.addEventListener("abort", abortInitialization, { once: true });
        removeAbortListener = () => signal.removeEventListener("abort", abortInitialization);
        await nextContext.route("**/*", async (route) => {
          const request = route.request();
          if (request.isNavigationRequest() && !request.frame().parentFrame()) {
            try {
              const permittedOrigins = authenticationOriginsAllowed ? [...signInOrigins] : [allowedOrigin];
              if (!discoveryNavigationAllowed(request.url(), permittedOrigins)) {
                await route.abort("blockedbyclient");
                return;
              }
            } catch {
              await route.abort("blockedbyclient");
              return;
            }
          }
          await route.continue();
        });
        const nextPage = await nextContext.newPage();
        observePage(nextPage);
        nextContext.on("page", (openedPage) => {
          if (openedPage !== nextPage) void openedPage.close();
        });
        await nextPage.goto(bundle.verifyUrl, {
          waitUntil: "domcontentloaded",
          timeout: DISCOVERY_NAVIGATION_TIMEOUT_MS
        });
        await settleAuthPage(nextPage);
        if (!authenticatedPage(nextPage, bundle.loginUrl, bundle.verifyUrl)) {
          if (!lease.automaticReauth) throw new Error("Authentication state redirected to the login page.");
          try {
            authenticationOriginsAllowed = true;
            await automaticReauthenticatePage(nextPage, {
              ...bundle,
              automaticReauth: lease.automaticReauth
            }, DISCOVERY_NAVIGATION_TIMEOUT_MS);
          } catch (error) {
            const detail = describeDiscoverySignInFailure({
              message: error instanceof Error ? error.message : String(error),
              pageUrl: nextPage.url(),
              signInComplete: signInCompletedPage(nextPage, bundle.loginUrl, bundle.verifyUrl, bundle.authStateOrigin)
            });
            throw new Error(`${AUTOMATIC_REAUTH_ERROR_PREFIX}${detail}`);
          }
        }
        ensureAllowedPage(nextPage);
        authenticationOriginsAllowed = false;
        // Apply browser-only Date after sign-in; OAuth and server leases keep their real clocks.
        if (nextEnvironment.fixedTime) await nextPage.clock.setFixedTime(new Date(nextEnvironment.fixedTime));
        if (routeUrl || nextEnvironment.fixedTime) {
          await nextPage.goto(routeUrl ?? nextPage.url(), { waitUntil: "domcontentloaded", timeout: DISCOVERY_NAVIGATION_TIMEOUT_MS });
          ensureAllowedPage(nextPage);
        }
        if (signal.aborted) throw signal.reason;
        const nextStorageState = await nextContext.storageState();
        if (signal.aborted) throw signal.reason;
        return {
          value: { context: nextContext, page: nextPage, storageState: nextStorageState },
          storageState: nextStorageState
        };
      });
      removeAbortListener();
      context = initialized.context;
      page = initialized.page;
      currentStorageState = initialized.storageState;
      environment = nextEnvironment;
      consoleMessages.length = 0;
      networkRequests.length = 0;
    } catch (error) {
      removeAbortListener();
      await initializingContext?.close().catch(() => {});
      throw error;
    }
  };

  const snapshot = async () => {
    ensureAllowedPage();
    return {
      url: page.url(),
      title: await page.title(),
      environment: { ...discoveryContextOptions(environment), fixedTime: environment.fixedTime ?? null },
      snapshot: (await page.locator("body").ariaSnapshot()).slice(0, 100_000)
    };
  };

  const action = async (input: DiscoveryAction) => {
    if (input.action === "snapshot") return snapshot();
    if (input.action === "console") return { messages: consoleMessages.slice(-100) };
    if (input.action === "network") return { requests: networkRequests.slice(-200) };
    if (input.action === "downloads") return downloads.list();
    if (input.action === "read_download") {
      const { action: _action, ...readInput } = input;
      return downloads.read(readInput);
    }
    if (input.action === "environment") {
      const nextEnvironment = discoveryEnvironmentSchema.parse(input.environment);
      ensureAllowedPage();
      if (recording) throw new Error("Stop recording before changing the browser environment.");
      const previousContext = context;
      const routeUrl = page.url();
      const savedState = await context.storageState();
      await openContext(false, savedState, nextEnvironment, routeUrl);
      await previousContext.close();
      return snapshot();
    }
    if (input.action === "navigate") {
      if (!input.url) throw new Error("url is required.");
      const target = new URL(input.url);
      if (!discoveryNavigationAllowed(target.href, allowedOrigin)) throw new Error(`Navigation is limited to ${allowedOrigin}.`);
      await page.goto(target.href, { waitUntil: "domcontentloaded", timeout: DISCOVERY_NAVIGATION_TIMEOUT_MS });
      return snapshot();
    }
    if (input.action === "drag") {
      const source = await uniqueLocator(page, input.source);
      const target = await uniqueLocator(page, input.target);
      await source.dragTo(target, { sourcePosition: input.sourcePosition, targetPosition: input.targetPosition });
      await page.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => {});
      return snapshot();
    }
    const locator = await uniqueLocator(page, input.locator);
    if (input.action === "upload_files") {
      if (input.viaChooser !== undefined && typeof input.viaChooser !== "boolean") throw new Error("viaChooser must be a boolean.");
      const files = discoveryFilesSchema.parse(input.files);
      const payloads = files.map(file => ({
        name: file.name, mimeType: file.mimeType,
        buffer: Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf8")
      }));
      if (input.viaChooser) {
        const [chooser] = await Promise.all([page.waitForEvent("filechooser", { timeout: 10_000 }), locator.click()]);
        await chooser.setFiles(payloads);
      } else await locator.setInputFiles(payloads);
      return snapshot();
    }
    if (input.action === "tap") await locator.tap();
    if (input.action === "click") await locator.click();
    if (input.action === "fill") {
      if (typeof input.value !== "string") throw new Error("value is required.");
      await locator.fill(input.value);
    }
    if (input.action === "press") {
      if (!input.value) throw new Error("value is required.");
      await locator.press(input.value);
    }
    if (input.action === "select") {
      const values = input.values || (input.value ? [input.value] : []);
      if (!values.length) throw new Error("value or values is required.");
      await locator.selectOption(values);
    }
    if (input.action === "check") {
      if (input.checked === false) await locator.uncheck();
      else await locator.check();
    }
    await page.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => {});
    return snapshot();
  };

  let initializationComplete = false;
  let initializationError: Error | null = null;
  const initialization = openContext(false).then(
    () => {
      initializationComplete = true;
    },
    async (error) => {
      initializationComplete = true;
      initializationError = error instanceof Error ? error : new Error(String(error));
      await context?.close().catch(() => {});
      await browser?.close().catch(() => {});
      browser = null;
    }
  );
  // Context replacement must not interleave with another client's click, capture, or storage read.
  let commandTail = Promise.resolve();
  const server = createServer(async (request, response) => {
    let releaseCommand: (() => void) | undefined;
    try {
      const pathname = new URL(request.url || "/", "http://container.local").pathname;
      if (request.method === "GET" && pathname === "/health") {
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          ok: initializationComplete && !initializationError,
          ready: initializationComplete
        }));
        return;
      }
      await initialization;
      if (initializationError) throw initializationError;
      const previousCommand = commandTail;
      commandTail = new Promise<void>(resolve => { releaseCommand = resolve; });
      await previousCommand;
      if (request.method === "GET" && pathname === "/ready") {
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, ready: true }));
        return;
      }
      if (request.method === "POST" && pathname === "/action") {
        const result = await action(parseDiscoveryAction(await readJsonBody(request, MAX_DISCOVERY_ACTION_BYTES)));
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
        return;
      }
      if (request.method === "POST" && pathname === "/screenshot") {
        ensureAllowedPage();
        const bytes = await page.screenshot({ type: "png", fullPage: true });
        response.writeHead(200, { "Content-Type": "image/png", "Content-Length": String(bytes.length) }).end(bytes);
        return;
      }
      if (request.method === "POST" && pathname === "/recording/start") {
        if (recording) throw new Error("Recording is already active.");
        currentStorageState = await context.storageState();
        await context.close();
        await openContext(true, currentStorageState);
        recording = true;
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(await snapshot()));
        return;
      }
      if (request.method === "POST" && pathname === "/recording/stop") {
        if (!recording) throw new Error("Recording is not active.");
        const video = page.video();
        if (!video) throw new Error("Recording video is unavailable.");
        currentStorageState = await context.storageState();
        await context.close();
        const videoPath = await video.path();
        const bytes = fs.readFileSync(videoPath);
        recording = false;
        await openContext(false, currentStorageState);
        response.writeHead(200, { "Content-Type": "video/webm", "Content-Length": String(bytes.length) }).end(bytes);
        return;
      }
      if (request.method === "GET" && pathname === "/storage-state") {
        if (!authenticatedPage(page, bundle.loginUrl, bundle.verifyUrl)) {
          throw new Error("Authentication state redirected to the login page.");
        }
        currentStorageState = await context.storageState();
        const body = Buffer.from(JSON.stringify(currentStorageState));
        response.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": String(body.length)
        }).end(body);
        return;
      }
      response.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "Not found." }));
    } catch (error) {
      response.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({
        error: error instanceof Error ? error.message : String(error)
      }));
    } finally {
      releaseCommand?.();
    }
  });
  server.listen(Number(process.env.PORT || 8080), "0.0.0.0");

  await new Promise<void>((resolve) => {
    const close = () => server.close(() => resolve());
    process.once("SIGTERM", close);
    process.once("SIGINT", close);
  });
  await initialization;
  await context?.close().catch(() => {});
  await browser.close().catch(() => {});
  browser = null;
}

function endpoint(baseUrl: string, runId: string, suffix: string) {
  return new URL(`/api/internal/repro-runs/${encodeURIComponent(runId)}/${suffix}`, baseUrl);
}

/** Send an already serialized callback with the runner's authentication and bounded timeout. */
function postRunnerJson({ url, headers, body, timeoutMs = 30_000 }: {
  url: URL; headers: Record<string, string>; body: string; timeoutMs?: number
}) {
  return fetch(url, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body,
    signal: AbortSignal.timeout(timeoutMs)
  });
}

function createDiscoveryContextStateClient(
  baseUrl: string,
  runId: string,
  headers: Record<string, string>
): DiscoveryContextStateClient {
  const request = (operation: string, body: Record<string, unknown>) => postRunnerJson({
    url: endpoint(baseUrl, runId, `context-state/${operation}`), headers, body: JSON.stringify(body)
  });

  return {
    async acquire() {
      const deadline = Date.now() + 180_000;
      while (true) {
        const response = await request("acquire", {});
        if (response.ok) {
          const input = await response.json() as Record<string, unknown>;
          const lease: DiscoveryContextStateLease = {
            fenceToken: requiredString(input.fenceToken, "fenceToken", 255),
            storageState: storageState(input.storageState)
          };
          if (input.automaticReauth !== undefined) {
            lease.automaticReauth = automaticReauth(input.automaticReauth);
          }
          return lease;
        }
        const retryAfter = Number(response.headers.get("Retry-After"));
        if (response.status !== 409 || !Number.isFinite(retryAfter) || retryAfter <= 0 || Date.now() >= deadline) {
          throw new Error(`Context-state acquisition failed: ${await responseError(response)}`);
        }
        await response.body?.cancel();
        await new Promise((resolve) => setTimeout(resolve, Math.min(retryAfter * 1_000, 5_000)));
      }
    },
    async heartbeat(fenceToken) {
      const response = await request("heartbeat", { fenceToken });
      if (!response.ok) throw new Error(`Context-state heartbeat failed: ${await responseError(response)}`);
    },
    async complete(fenceToken, state) {
      const response = await request("complete", { fenceToken, storageState: storageState(state) });
      if (!response.ok) throw new Error(`Context-state completion failed: ${await responseError(response)}`);
    },
    async fail(fenceToken, error) {
      const response = await request("fail", { fenceToken, error });
      if (!response.ok) throw new Error(`Context-state failure callback failed: ${await responseError(response)}`);
    }
  };
}

/**
 * Streams the repository tarball to disk under a hard byte ceiling.
 *
 * The body is written as it arrives rather than buffered: the container is sized for a browser,
 * not for a copy of the repository in memory. The ceiling is enforced against bytes actually
 * received, so a response that lies about its length still cannot fill the disk.
 */
async function downloadTarball(url: URL, headers: Record<string, string>, target: string) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(TARBALL_DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Repository tarball fetch failed: ${await responseError(response)}`);
  if (!response.body) throw new Error("Repository tarball fetch returned no body.");
  const handle = fs.createWriteStream(target);
  let received = 0;
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      received += chunk.length;
      if (received > MAX_TARBALL_BYTES) {
        throw new Error(`Repository tarball exceeds the ${Math.floor(MAX_TARBALL_BYTES / (1024 * 1024))} MiB limit.`);
      }
      if (!handle.write(chunk)) {
        // Both listeners are removed on either outcome. Leaving the error listener attached
        // added one per backpressure pause, which a real repository tarball triggers hundreds
        // of times -- the container warned about a leak on the first archive it ever streamed.
        await new Promise<void>((resolve, reject) => {
          const done = (error?: Error) => {
            handle.off("drain", onDrain);
            handle.off("error", onError);
            if (error) reject(error);
            else resolve();
          };
          const onDrain = () => done();
          const onError = (error: Error) => done(error);
          handle.once("drain", onDrain);
          handle.once("error", onError);
        });
      }
    }
  } finally {
    await new Promise<void>((resolve) => handle.end(resolve));
  }
  if (received === 0) throw new Error("Repository tarball was empty.");
  return received;
}

/**
 * Runs the route impact analysis for one pull request gate run.
 *
 * Every failure here -- the tarball not arriving, the archive not unpacking, the checkout not
 * looking like the repository the gate was told to analyse -- throws. The caller turns that into
 * a reported failure, because a gate that cannot see the diff must say so rather than conclude
 * anything about it.
 */
async function runRouteAnalysis(
  runId: string,
  bundle: AnalyzeRoutesBundle,
  baseUrl: string,
  headers: Record<string, string>
) {
  const runDir = prepareRunDirectory(runId);
  const archivePath = path.join(runDir, "repository.tar.gz");
  const extractDir = path.join(runDir, "checkout");
  fs.mkdirSync(extractDir, { recursive: true });

  const bytes = await downloadTarball(endpoint(baseUrl, runId, "tarball"), headers, archivePath);

  // `--no-same-owner` and `--no-same-permissions` stop archive metadata from deciding anything
  // about the container's filesystem; extraction is into a directory that holds nothing else,
  // so a member that tries to climb out has nowhere to land.
  try {
    await execFileAsync(
      "tar",
      ["-xzf", archivePath, "-C", extractDir, "--no-same-owner", "--no-same-permissions"],
      { timeout: TARBALL_EXTRACT_TIMEOUT_MS, maxBuffer: 1024 * 1024 }
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Repository tarball could not be unpacked: ${detail}`);
  }
  fs.rmSync(archivePath, { force: true });

  // A GitHub source tarball holds exactly one top-level `owner-repo-sha` directory. Anything
  // else means this is not the archive the gate asked for, and guessing which directory to
  // analyse would silently analyse the wrong tree.
  const entries = fs.readdirSync(extractDir, { withFileTypes: true }).filter((entry) => !entry.name.startsWith("."));
  const directories = entries.filter((entry) => entry.isDirectory());
  if (directories.length !== 1 || directories.length !== entries.length) {
    throw new Error(
      `Repository tarball did not contain a single top-level directory (found ${entries.length} entries).`
    );
  }
  const repoRoot = path.join(extractDir, directories[0].name);

  const analysis = analyzeCheckoutRouteImpact(repoRoot, {
    changedFiles: bundle.changedFiles,
    routesFile: bundle.routesFile,
    aliasesFile: bundle.aliasesFile,
    roots: bundle.roots
  });
  return { analysis, bytes, repoRoot };
}

/**
 * The analysis as it goes over the wire.
 *
 * Every impacted route carries one reason per changed file that reaches it, each with its import
 * chain, so the payload grows with the product of the diff and the route table rather than with
 * either. A 3,000-file diff against the 107-route snc-spa checkout produced 18,019 reasons and a
 * 13.9 MiB body -- against a gate endpoint that accepts 8 MiB. That is a size no local test sees,
 * because the reason count depends on a real repository and a real diff, and its consequence is
 * the worst kind: the callback 413s, the runner exits non-zero, and the run stays in progress
 * until the six-hour sweep closes it.
 *
 * Reasons are presentation, not evidence. The pull request comment renders three per route and
 * the run page renders four; nothing reads further, and nothing decides anything from them --
 * coverage, the impacted route set and the replay selection are all unaffected. They arrive
 * sorted by distance, so the ones kept are the most direct. Which changed files reached a route
 * is preserved in full in `changedFiles`, so nothing about what the diff touches is lost.
 */
const MAX_TRANSPORTED_REASONS_PER_ROUTE = 8;

/** Matches `express.json({ limit: "8mb" })` on the gate's analysis endpoint. */
export const MAX_ANALYSIS_PAYLOAD_BYTES = 8 * 1024 * 1024;

export function transportableImpact<T extends { impactedRoutes: { reasons: unknown[] }[] }>(analysis: T): T {
  return {
    ...analysis,
    impactedRoutes: analysis.impactedRoutes.map((route) => ({
      ...route,
      reasons: route.reasons.slice(0, MAX_TRANSPORTED_REASONS_PER_ROUTE)
    }))
  };
}

async function responseError(response: Response) {
  const body = (await response.text()).slice(0, 2000);
  return `${response.status} ${response.statusText}${body ? `: ${body}` : ""}`;
}

async function main() {
  const runId = requiredString(process.env.RUN_ID, "RUN_ID", 255);
  const baseUrl = httpUrl(process.env.RUNNER_BASE_URL, "RUNNER_BASE_URL");
  const tenantId = requiredString(process.env.RUNNER_TENANT_ID, "RUNNER_TENANT_ID", 40);
  const token = requiredString(process.env.RUNNER_TOKEN, "RUNNER_TOKEN", 4096);
  const accessClientId = process.env.CF_ACCESS_CLIENT_ID || "";
  const accessClientSecret = process.env.CF_ACCESS_CLIENT_SECRET || "";
  if (Boolean(accessClientId) !== Boolean(accessClientSecret)) {
    throw new Error("CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET must be provided together.");
  }
  delete process.env.RUN_ID;
  delete process.env.RUNNER_BASE_URL;
  delete process.env.RUNNER_TENANT_ID;
  delete process.env.RUNNER_TOKEN;
  delete process.env.CF_ACCESS_CLIENT_ID;
  delete process.env.CF_ACCESS_CLIENT_SECRET;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "X-Bugspray-Tenant": tenantId,
    ...(accessClientId
      ? {
          "CF-Access-Client-Id": accessClientId,
          "CF-Access-Client-Secret": accessClientSecret
        }
      : {})
  };

  const complete = async (completion: Completion) => {
    const response = await postRunnerJson({
      url: endpoint(baseUrl, runId, "complete"), headers, body: JSON.stringify(completion)
    });
    if (!response.ok) throw new Error(`Completion callback failed: ${await responseError(response)}`);
  };

  let completion: Completion;
  let runnerMode: RunnerBundle["mode"] | null = null;
  try {
    const bundleResponse = await fetch(endpoint(baseUrl, runId, "bundle"), {
      headers,
      signal: AbortSignal.timeout(30_000)
    });
    if (!bundleResponse.ok) throw new Error(`Bundle fetch failed: ${await responseError(bundleResponse)}`);
    const bundle = parseBundle(await bundleResponse.json());
    runnerMode = bundle.mode;
    if (bundle.mode === "discovery") {
      await runDiscoveryServer(bundle, createDiscoveryContextStateClient(baseUrl, runId, headers));
      return;
    }
    // The analysis reports through its own callback rather than the repro completion shape:
    // it produces a route impact analysis, not an outcome plus artifacts. Its failures are
    // reported through the same callback so a run can never be left in progress.
    if (bundle.mode === "analyze_routes") {
      const deadline = AbortSignal.timeout(bundle.timeoutSeconds * 1000);
      let analysisBody: Record<string, unknown>;
      try {
        const { analysis, bytes } = await Promise.race([
          runRouteAnalysis(runId, bundle, baseUrl, headers),
          new Promise<never>((_resolve, reject) => {
            deadline.addEventListener("abort", () => {
              reject(new Error(`Route impact analysis exceeded its ${bundle.timeoutSeconds}s budget.`));
            });
          })
        ]);
        analysisBody = { ok: true, impact: transportableImpact(analysis), tarballBytes: bytes };
      } catch (error) {
        analysisBody = {
          ok: false,
          error: error instanceof Error ? error.message : String(error)
        };
      }
      let serialized = JSON.stringify(analysisBody);
      // A body the gate will refuse is worse than no body: the callback fails, this process
      // exits non-zero, and the run sits in progress until the six-hour sweep closes it. So the
      // size is checked here, and an analysis that will not fit is reported as a failure --
      // which concludes neutral, with a reason an operator can read.
      if (Buffer.byteLength(serialized) > MAX_ANALYSIS_PAYLOAD_BYTES && analysisBody.ok === true) {
        serialized = JSON.stringify({
          ok: false,
          error:
            `The route impact analysis produced ${Buffer.byteLength(serialized)} bytes, more than the ` +
            `${MAX_ANALYSIS_PAYLOAD_BYTES}-byte limit the gate accepts, so it could not be reported.`
        });
      }
      const response = await postRunnerJson({
        url: endpoint(baseUrl, runId, "analysis"), headers, body: serialized, timeoutMs: 60_000
      });
      if (!response.ok) throw new Error(`Analysis callback failed: ${await responseError(response)}`);
      return;
    }
    if (bundle.mode === "validate_auth") {
      completion = await runAuthValidation(runId, bundle);
    } else {
      const authCheck = bundle.storageState
        ? await checkAuthState(runId, {
            timeoutSeconds: Math.min(bundle.timeoutSeconds, AUTH_VALIDATION_TIMEOUT_SECONDS),
            storageState: bundle.storageState,
            loginUrl: bundle.loginUrl!,
            verifyUrl: bundle.verifyUrl!,
            authStateOrigin: bundle.authStateOrigin,
            automaticReauth: bundle.automaticReauth
          })
        : null;
      if (authCheck && !authCheck.valid) {
        completion = {
          outcome: "failed_to_run",
          summary: authenticationFailureSummary(authCheck.error),
          error: authCheck.error || "Authentication validation failed.",
          exitCode: null,
          artifactIds: []
        };
      } else {
        const reproBundle = authCheck?.storageState ? { ...bundle, storageState: authCheck.storageState } : bundle;
        if (authCheck?.reauthenticated) {
          const response = await fetch(endpoint(baseUrl, runId, "auth-state"), {
            method: "PUT",
            headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify(authCheck.storageState),
            signal: AbortSignal.timeout(30_000)
          });
          if (!response.ok) throw new Error(`Authentication state callback failed: ${await responseError(response)}`);
        }
        completion = await runRepro(runId, reproBundle, async (artifact) => {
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
    }
  } catch (error) {
    // Neither of these reports through the repro completion shape, so there is nothing
    // truthful to post here. Rethrowing exits non-zero and leaves the job for the reaper,
    // which is better than recording a repro outcome for a run that never ran one.
    if (runnerMode === "discovery" || runnerMode === "analyze_routes") throw error;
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
