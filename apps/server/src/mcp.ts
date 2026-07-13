import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, openAsBlob } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import type { AuthProfile } from "../../shared/types.js";

const bugsprayUrl = new URL(process.env.BUGSPRAY_URL || "http://127.0.0.1:3737");
if (!["http:", "https:"].includes(bugsprayUrl.protocol)) {
  throw new Error("BUGSPRAY_URL must use http or https.");
}
const cfAccessClientId = process.env.CF_ACCESS_CLIENT_ID || "";
const cfAccessClientSecret = process.env.CF_ACCESS_CLIENT_SECRET || "";
if (Boolean(cfAccessClientId) !== Boolean(cfAccessClientSecret)) {
  throw new Error("CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET must be configured together.");
}
const rootDir = path.resolve(import.meta.dirname, "../../..");
const localAuthProcesses = new Map<string, ChildProcess>();
const findingBar = `Finding bar:
- Pursue findings only when observed behavior breaks or materially impairs a real user workflow, produces an incorrect result or state, risks data loss, or creates a security or privacy failure.
- Skip cosmetic polish, wording, best-practice-only observations, and minor accessibility or keyboard-navigation gaps when the task still succeeds without material user harm. Do not spend time collecting evidence for them.
- Accessibility remains in scope when it prevents or materially impairs completing a workflow, hides critical information, or creates security or privacy risk.`;
const severityRubric = `Severity rubric:
- 1.0-2.9: cosmetic or minor usability problem; the task still succeeds.
- 3.0-4.9: non-core behavior is broken or causes significant friction; an easy workaround exists.
- 5.0-6.9: an important feature or workflow is partially or fully broken, but impact is limited or a reasonable workaround exists.
- 7.0-8.9: a core workflow is blocked, produces a critically wrong result, or corrupts recoverable data; there is no practical workaround or impact is broad.
- 9.0-9.9: the app or a major area is broadly unusable, data loss is irreversible, or there is serious security or privacy exposure.
- 10.0: catastrophic system-wide loss or compromise affecting most users; reserve this score for the worst credible incidents.

Choose the band from observed user impact first. Within that band, use the lower end for isolated, intermittent, or easily recoverable impact and the upper end for widespread, reliable, or costly-to-recover impact. Do not increase severity because the implementation looks complex, logs are noisy, or many artifacts were captured. If impact is uncertain, use the lowest score supported by the evidence.`;

const reportingGuide = `# Reporting findings with bugspray

${findingBar}

Use this sequence:

1. Observe the application until its real final state. Wait for app-specific ready markers, relevant responses, and loading indicators to settle.
2. Do not report spinners, skeletons, intermediate renders, or still-pending responses as bugs. For a failure-to-load finding, wait through the normal timeout and reproduce it after a fresh reload.
3. Capture and inspect a screenshot of the settled final state. Submit only when it still shows the symptom.
4. Keep repro steps to the shortest deterministic sequence from a known starting state to the symptom. Include only required user actions and the final observation. Omit diagnostics, evidence capture, optional setup, alternative paths, commentary, and cleanup.
5. Call search_findings before submitting. Inspect plausible matches with get_finding and do not create duplicates.
6. For protected pages, call list_auth_profiles and select a matching ready profile. If a configured profile needs a session and the user agrees to an interactive sign-in, call authenticate_profile while they are present, then list profiles again. Otherwise declare authentication required without inventing state.
7. Call submit_finding with one reproducible, user-impacting bug and real artifacts only.

Descriptions must contain these labeled sections: What happened, Expected behavior, Actual behavior, User impact, and Evidence. Use an absolute http(s) bug-page URL, severity from 1.0 to 10.0, and non-empty repro steps. Never include secrets or unrelated tokens in metadata or artifacts.

${severityRubric}

Supported artifacts are WebM or MP4 video, Playwright trace zip, PNG/JPEG/WebP screenshots, JSON console and network logs, and one .ts, .js, or .mjs Playwright repro. Prefer a video for visual/UI bugs. Prefer a Playwright repro whenever the bug can be checked automatically. Omit optional artifact fields when no real artifact exists; never fabricate one.

## Deterministic Playwright repros

Attach one self-contained .spec.ts, .js, or .mjs file of at most 2 MB. Do not import target-repository helpers because bugspray stores and runs the uploaded file independently. The runner supplies APP_BASE_URL, QA_FINDING_ID, QA_REPRO_RUN_ID, QA_REPRO_RESULT_PATH, QA_REPRO_OUTPUT_DIR, and QA_REPRO_TIMEOUT_SECONDS. BugSpray loads the selected authentication profile through Playwright configuration; repro scripts must not contain credentials or perform login.

- Use semantic locators or stable data-testid values and Playwright web-first assertions.
- Never use waitForTimeout. Wait for the real ready state and the specific final-state signal for each action.
- Do not depend on list order, wall-clock timing, or shared mutable records. Use QA_REPRO_RUN_ID for unique data when creating records.
- Write screenshots through testInfo.outputPath(...); bugspray collects them automatically.
- Always write JSON to QA_REPRO_RESULT_PATH with outcome, summary, and error. Allowed outcomes are reproduced, not_reproduced, inconclusive, and failed_to_run.
- Use inconclusive when the settled final state cannot be reached or verified. A readiness timeout is not reproduced unless failure to finish loading is the finding and it repeats after a fresh reload.

Minimal shape:

\`\`\`ts
import { expect, test } from "@playwright/test";
import { writeFileSync } from "node:fs";

const baseUrl = process.env.APP_BASE_URL;
const resultPath = process.env.QA_REPRO_RESULT_PATH;
if (!baseUrl || !resultPath) throw new Error("Missing bugspray repro environment.");

type Outcome = "reproduced" | "not_reproduced" | "inconclusive" | "failed_to_run";
const finish = (outcome: Outcome, summary: string, error: string | null = null) =>
  writeFileSync(resultPath, JSON.stringify({ outcome, summary, error }));

test("bug remains after the page settles", async ({ page }, testInfo) => {
  try {
    await page.goto(new URL("/replace-with-bug-route", baseUrl).href);
    await expect(page.getByTestId("replace-with-ready-marker")).toBeVisible();
    await expect(page.getByTestId("replace-with-loading-indicator")).toBeHidden();
    // Perform the repro actions and wait for their specific final-state signal.
    const reproduced = await page.getByTestId("replace-with-bug-symptom").isVisible();
    await page.screenshot({ path: testInfo.outputPath("final-state.png"), fullPage: true });
    finish(reproduced ? "reproduced" : "not_reproduced", reproduced ? "The settled state shows the symptom." : "The settled state does not show the symptom.");
  } catch (error) {
    await page.screenshot({ path: testInfo.outputPath("inconclusive.png"), fullPage: true }).catch(() => {});
    finish("inconclusive", "Could not verify the settled final state.", error instanceof Error ? error.message : String(error));
  }
});
\`\`\`

## Submission errors

Read descriptive tool errors instead of guessing. Schema and upload failures include field-level details and the live ingestion contract. Fix the payload and retry once. If the retry fails, call get_ingestion_stats and report the returned details plus whether the failure was schema_error, upload_error, or server_error.
`;

const httpUrl = z.string().url().refine(
  (value) => ["http:", "https:"].includes(new URL(value).protocol),
  "Must use http or https."
);

const authenticationSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("none") }).describe("The finding must run logged out."),
  z.object({ mode: z.literal("required") }).describe("The finding needs authentication, but no configured profile matches yet."),
  z.object({
    mode: z.literal("profile"),
    profileId: z.string().trim().min(1).describe("A ready profile ID returned by list_auth_profiles.")
  }).describe("Run with a specific server-managed authentication profile.")
]);
const readOnlyAnnotations = { readOnlyHint: true, idempotentHint: true, openWorldHint: false } as const;

const submitSchema = z.object({
  title: z.string().trim().min(1).describe("Short user-visible symptom, preferably [Area] Symptom."),
  description: z.string().trim().min(1).describe(
    "Include What happened, Expected behavior, Actual behavior, User impact, and Evidence sections."
  ),
  url: httpUrl.describe("Exact absolute page URL where the bug remains visible."),
  severity: z.number().min(1).max(10).describe(severityRubric),
  reproSteps: z.array(z.string().trim().min(1)).min(1).describe(
    "The shortest deterministic sequence from a known start to the symptom: required user actions plus the final observation only. Omit diagnostics, evidence capture, optional setup, alternatives, commentary, and cleanup."
  ),
  tags: z.array(z.string().trim().min(1).max(32)).max(10)
    .refine((tags) => new Set(tags).size === tags.length, "Tags must be unique.")
    .optional(),
  agentName: z.string().trim().min(1).optional(),
  sourceRunId: z.string().trim().min(1).optional(),
  appBaseUrl: httpUrl.optional(),
  authentication: authenticationSchema.describe(
    "Declare whether the finding runs logged out, needs an unassigned profile, or uses a configured profile."
  ),
  finalStateVerified: z.literal(true).describe(
    "Set true only after waiting for and inspecting the settled final state."
  ),
  failureToLoad: z.boolean().default(false).describe(
    "Set true only when failure to finish loading is the reported symptom."
  ),
  freshReloadVerified: z.boolean().optional().describe(
    "Must be true for failure-to-load findings after reproducing on a fresh reload."
  ),
  screenshotPaths: z.array(z.string().min(1)).min(1).max(20).describe(
    "Absolute paths to PNG, JPEG, or WebP final-state screenshots that visibly verify the symptom."
  ),
  videoPath: z.string().min(1).optional().describe(
    "Absolute path to a WebM or MP4 video. Prefer video evidence for visual/UI bugs."
  ),
  tracePath: z.string().min(1).optional().describe("Absolute path to a Playwright trace zip."),
  consoleLogPath: z.string().min(1).optional().describe("Absolute path to JSON console entries."),
  networkLogPath: z.string().min(1).optional().describe("Absolute path to JSON network entries."),
  reproScriptPath: z.string().min(1).optional().describe(
    "Absolute path to a deterministic, self-contained Playwright .ts, .js, or .mjs file of at most 2 MB. Prefer this whenever the bug can be checked automatically."
  )
}).superRefine((value, context) => {
  if (value.failureToLoad && value.freshReloadVerified !== true) {
    context.addIssue({
      code: "custom",
      path: ["freshReloadVerified"],
      message: "Failure-to-load findings must be reproduced after a fresh reload."
    });
  }
});

const server = new McpServer(
  { name: "bugspray", version: "0.1.0" },
  {
    instructions:
      `${findingBar}\n\nApply this bar before investigating or collecting evidence. Call get_reporting_guide first. Search for duplicates before submitting and inspect candidates with get_finding. submit_finding requires a verified settled state and final-state screenshot; never report a transient loading state.`
  }
);

server.registerTool(
  "get_reporting_guide",
  {
    title: "Get bugspray reporting guide",
    description:
      "Return the complete bugspray workflow, deterministic Playwright guidance, and live ingestion schema. Call this before reporting a finding.",
    inputSchema: z.object({}),
    annotations: readOnlyAnnotations
  },
  async () => {
    try {
      const schema = await api("/findings/schema");
      return toolResult({ guide: reportingGuide, schema, bugsprayUrl: bugsprayUrl.href });
    } catch (error) {
      return toolResult({
        guide: reportingGuide,
        bugsprayUrl: bugsprayUrl.href,
        connectionError: error instanceof Error ? error.message : String(error)
      });
    }
  }
);

server.registerTool(
  "search_findings",
  {
    title: "Search bugspray findings",
    description: "Search existing findings before submission to prevent duplicates. Matches title, description, URL, and tags.",
    inputSchema: z.object({
      query: z.string().trim().optional(),
      status: z.enum(["open", "addressed", "dismissed", "duplicate", "needs_review"]).optional(),
      minSeverity: z.number().min(1).max(10).optional(),
      maxSeverity: z.number().min(1).max(10).optional(),
      sort: z.enum(["createdAt", "severity", "status"]).default("createdAt"),
      direction: z.enum(["asc", "desc"]).default("desc")
    }),
    annotations: readOnlyAnnotations
  },
  async (input) => {
    const query = new URLSearchParams();
    if (input.query) query.set("q", input.query);
    if (input.status) query.set("status", input.status);
    if (input.minSeverity !== undefined) query.set("minSeverity", String(input.minSeverity));
    if (input.maxSeverity !== undefined) query.set("maxSeverity", String(input.maxSeverity));
    query.set("sort", input.sort);
    query.set("direction", input.direction);
    return toolResult(await api(`/findings?${query}`));
  }
);

server.registerTool(
  "get_finding",
  {
    title: "Get bugspray finding",
    description:
      "Get one finding with its artifacts, logs, and repro history. Use this to inspect possible duplicates returned by search_findings.",
    inputSchema: z.object({ id: z.string().trim().min(1) }),
    annotations: readOnlyAnnotations
  },
  async ({ id }) => toolResult(await api(`/findings/${encodeURIComponent(id)}`))
);

server.registerTool(
  "get_ingestion_stats",
  {
    title: "Get bugspray ingestion stats",
    description: "Inspect recent submission successes and descriptive schema, upload, or server errors.",
    inputSchema: z.object({}),
    annotations: readOnlyAnnotations
  },
  async () => toolResult(await api("/ingestion-stats"))
);

server.registerTool(
  "list_auth_profiles",
  {
    title: "List bugspray authentication profiles",
    description:
      "List safe authentication profile metadata before submitting a protected finding. State files, cookies, credentials, and server paths are never returned.",
    inputSchema: z.object({}),
    annotations: readOnlyAnnotations
  },
  async () => {
    const result = await api("/auth-profiles") as { authProfiles?: Array<Record<string, unknown>> };
    return toolResult({
      authProfiles: (result.authProfiles || []).map((profile) => ({
        id: profile.id,
        name: profile.name,
        origin: typeof profile.verifyUrl === "string" ? new URL(profile.verifyUrl).origin : null,
        status: profile.status,
        localAuthenticationInProgress: localAuthProcesses.has(String(profile.id))
      }))
    });
  }
);

server.registerTool(
  "authenticate_profile",
  {
    title: "Authenticate a bugspray profile",
    description:
      "Open visible Chrome on this machine for a configured profile. Use only while the user is present and agrees to complete sign-in. When they close Chrome, the local MCP server uploads the session to bugspray over its protected API.",
    inputSchema: z.object({ profileId: z.string().trim().min(1) }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  },
  async ({ profileId }) => {
    if (localAuthProcesses.has(profileId)) throw new Error("Authentication is already running for this profile.");
    if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      throw new Error("Visible browser authentication requires a desktop session (DISPLAY or WAYLAND_DISPLAY).");
    }

    const profile = await api(`/auth-profiles/${encodeURIComponent(profileId)}`) as AuthProfile;
    const tempDir = await mkdtemp(path.join(tmpdir(), "bugspray-auth-"));
    const statePath = path.join(tempDir, "storage-state.json");
    await writeFile(statePath, "", { mode: 0o600 });
    const args = ["exec", "playwright", "open"];
    if (localChromeChannel()) args.push("--channel", "chrome");
    args.push("--save-storage", statePath, profile.loginUrl);

    const child = spawn("pnpm", args, {
      cwd: rootDir,
      env: process.env,
      stdio: "ignore"
    });
    localAuthProcesses.set(profile.id, child);
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        child.once("error", onError);
        child.once("spawn", () => {
          child.off("error", onError);
          resolve();
        });
      });
    } catch (error) {
      localAuthProcesses.delete(profile.id);
      await rm(tempDir, { recursive: true, force: true });
      throw new Error("Could not open the local authentication browser.", { cause: error });
    }
    let settled = false;
    const finish = async (exitCode: number | null, launchError?: Error) => {
      if (settled) return;
      settled = true;
      try {
        if (launchError) throw launchError;
        if (exitCode !== 0) throw new Error("The authentication browser closed before saving a session.");
        const storageState = JSON.parse(await readFile(statePath, "utf8")) as unknown;
        await api(`/auth-profiles/${encodeURIComponent(profile.id)}/storage-state`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(storageState)
        });
      } catch (error) {
        console.error(`Could not authenticate bugspray profile ${profile.id}:`, error instanceof Error ? error.message : error);
      } finally {
        localAuthProcesses.delete(profile.id);
        await rm(tempDir, { recursive: true, force: true });
      }
    };
    child.once("error", (error) => void finish(null, error));
    child.once("close", (code) => void finish(code));

    return toolResult({
      profileId: profile.id,
      status: "authentication_started",
      instructions: "Complete sign-in in the visible Chrome window, then close it. Call list_auth_profiles again after the session is uploaded."
    });
  }
);

server.registerTool(
  "submit_finding",
  {
    title: "Submit verified bugspray finding",
    description:
      "Submit one real, non-duplicate bug that meets the finding bar after the application has settled. Requires inspection of at least one attached final-state screenshot. Never submit cosmetic or best-practice-only observations, minor accessibility or keyboard-navigation gaps that do not materially impair a workflow, a spinner, skeleton, intermediate render, pending response, speculation, unrelated console noise, fabricated artifact, or unverified timeout.",
    inputSchema: submitSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  },
  async (input) => {
    const form = new FormData();
    form.append("metadata", JSON.stringify({
      title: input.title,
      description: input.description,
      url: input.url,
      severity: input.severity,
      reproSteps: input.reproSteps,
      tags: input.tags || [],
      agentName: input.agentName || "bugspray-mcp",
      sourceRunId: input.sourceRunId || null,
      appBaseUrl: input.appBaseUrl || null,
      requiresAuth: input.authentication.mode !== "none",
      authProfileId: input.authentication.mode === "profile" ? input.authentication.profileId : null
    }));
    await appendFiles(form, "screenshot", input.screenshotPaths);
    await appendFiles(form, "video", input.videoPath ? [input.videoPath] : []);
    await appendFiles(form, "trace", input.tracePath ? [input.tracePath] : []);
    await appendFiles(form, "consoleLog", input.consoleLogPath ? [input.consoleLogPath] : []);
    await appendFiles(form, "networkLog", input.networkLogPath ? [input.networkLogPath] : []);
    await appendFiles(form, "reproScript", input.reproScriptPath ? [input.reproScriptPath] : []);
    return toolResult(await api("/findings", { method: "POST", body: form }));
  }
);

server.registerResource(
  "reporting-guide",
  "bugspray://reporting-guide",
  {
    title: "bugspray reporting guide",
    description: "Complete skill-free workflow for verified findings and deterministic Playwright repros.",
    mimeType: "text/markdown"
  },
  async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: reportingGuide }] })
);

server.registerResource(
  "live-ingestion-schema",
  "bugspray://ingestion-schema",
  {
    title: "bugspray live ingestion schema",
    description: "The authoritative schema and artifact limits from the running bugspray API.",
    mimeType: "application/json"
  },
  async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(await api("/findings/schema"), null, 2) }]
  })
);

server.registerPrompt(
  "report_verified_bug",
  {
    title: "Report a verified bug",
    description:
      "Guide an agent through settled-state verification, duplicate checking, evidence capture, and submission.",
    argsSchema: { candidate: z.string().describe("The observed symptom and any evidence already collected.") }
  },
  ({ candidate }) => ({
    messages: [{
      role: "user" as const,
      content: {
        type: "text" as const,
        text: `${reportingGuide}\n\nCandidate observation:\n${candidate}\n\nUse the bugspray MCP tools to verify and submit only if every requirement is met.`
      }
    }]
  })
);

async function api(pathname: string, init?: RequestInit) {
  const url = new URL(`api${pathname}`, bugsprayUrl.href.endsWith("/") ? bugsprayUrl : `${bugsprayUrl.href}/`);
  const headers = new Headers(init?.headers);
  if (process.env.QA_SUITE_TOKEN) headers.set("Authorization", `Bearer ${process.env.QA_SUITE_TOKEN}`);
  if (cfAccessClientId) {
    headers.set("CF-Access-Client-Id", cfAccessClientId);
    headers.set("CF-Access-Client-Secret", cfAccessClientSecret);
  }
  let response: Response;
  try {
    response = await fetch(url, { ...init, headers });
  } catch (error) {
    throw new Error(`Cannot reach bugspray at ${bugsprayUrl.href}. Start it with pnpm dev.`, { cause: error });
  }
  const text = await response.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // Preserve non-JSON error bodies for diagnosis.
  }
  if (!response.ok) {
    throw new Error(`bugspray ${response.status}: ${typeof body === "string" ? body : JSON.stringify(body)}`);
  }
  return body;
}

function localChromeChannel() {
  return process.env.BUGSPRAY_PLAYWRIGHT_CHANNEL === "chrome" ||
    ["/usr/bin/google-chrome-stable", "/usr/bin/google-chrome"].some(existsSync);
}

function toolResult(data: unknown) {
  const structuredContent = data && typeof data === "object" && !Array.isArray(data)
    ? data as Record<string, unknown>
    : { data };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent
  };
}

async function appendFiles(form: FormData, field: string, paths: string[]) {
  for (const filePath of paths) {
    if (!path.isAbsolute(filePath)) throw new Error(`${field} path must be absolute: ${filePath}`);
    const fileStat = await stat(filePath);
    if (!fileStat.isFile()) throw new Error(`${field} path is not a file: ${filePath}`);
    form.append(field, await openAsBlob(filePath, { type: mimeType(field, filePath) }), path.basename(filePath));
  }
}

function mimeType(field: string, filePath: string) {
  const extension = path.extname(filePath).toLowerCase();
  if (field === "video") {
    if (extension === ".mp4") return "video/mp4";
    if (extension === ".webm") return "video/webm";
  }
  if (field === "trace" && extension === ".zip") return "application/zip";
  if (field === "screenshot") {
    if (extension === ".png") return "image/png";
    if (extension === ".webp") return "image/webp";
    if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  }
  if ((field === "consoleLog" || field === "networkLog") && extension === ".json") {
    return "application/json";
  }
  if (field === "reproScript" && [".ts", ".js", ".mjs"].includes(extension)) return "text/plain";
  throw new Error(`${field} has an unsupported extension: ${extension || "none"}`);
}

await server.connect(new StdioServerTransport());
