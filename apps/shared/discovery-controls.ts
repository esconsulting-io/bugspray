import { z } from "zod";

export const MAX_DISCOVERY_UPLOAD_BYTES = 5 * 1024 * 1024;
export const MAX_DISCOVERY_ACTION_BYTES = 8 * 1024 * 1024;
export const MAX_DOWNLOAD_READ_BYTES = 64 * 1024;

/** Context settings replace the previous override; an empty object restores the defaults. */
export const discoveryEnvironmentSchema = z.object({
  viewport: z.object({
    width: z.number().int().min(240).max(4096),
    height: z.number().int().min(240).max(4096)
  }).strict().optional(),
  isMobile: z.boolean().optional(),
  hasTouch: z.boolean().optional(),
  locale: z.string().min(2).max(100).refine(value => {
    try { return Intl.getCanonicalLocales(value).length === 1; } catch { return false; }
  }, "Use a valid locale such as en-US.").optional(),
  timezoneId: z.string().min(1).max(100).refine(value => {
    try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; }
  }, "Use a supported timezone such as America/New_York.").optional(),
  colorScheme: z.enum(["light", "dark", "no-preference"]).optional(),
  reducedMotion: z.enum(["reduce", "no-preference"]).optional(),
  fixedTime: z.iso.datetime({ offset: true }).optional()
}).strict();

export type DiscoveryEnvironment = z.infer<typeof discoveryEnvironmentSchema>;

/** Explicit defaults make a discovery's context reproducible outside its container. */
export function discoveryContextOptions(environment: DiscoveryEnvironment) {
  const { fixedTime: _fixedTime, ...options } = environment;
  return {
    viewport: { width: 1280, height: 720 },
    isMobile: false,
    hasTouch: false,
    locale: "en-US",
    timezoneId: "UTC",
    colorScheme: "light" as const,
    reducedMotion: "no-preference" as const,
    ...options
  };
}

const base64Pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export const discoveryFileSchema = z.object({
  name: z.string().min(1).max(200).refine(value => !/[\\/\x00-\x1f\x7f]/.test(value) && ![".", ".."].includes(value), "Use a filename without a directory or control characters."),
  mimeType: z.string().min(1).max(100).regex(/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/),
  content: z.string().max(Math.ceil(MAX_DISCOVERY_UPLOAD_BYTES / 3) * 4),
  encoding: z.enum(["utf8", "base64"]).default("utf8")
}).strict().superRefine((file, context) => {
  if (file.encoding === "base64" && !base64Pattern.test(file.content)) {
    context.addIssue({ code: "custom", path: ["content"], message: "content must be valid padded base64." });
  }
  if (discoveryFileSize(file) > MAX_DISCOVERY_UPLOAD_BYTES) {
    context.addIssue({ code: "custom", path: ["content"], message: "Files must be at most 5 MiB." });
  }
});

/** Count decoded bytes before allocation or transfer to the protected browser. */
export function discoveryFileSize(file: { content: string; encoding: "utf8" | "base64" }) {
  return file.encoding === "utf8" ? new TextEncoder().encode(file.content).length
    : file.content.length / 4 * 3 - (file.content.endsWith("==") ? 2 : file.content.endsWith("=") ? 1 : 0);
}

export const discoveryFilesSchema = z.array(discoveryFileSchema).max(5).refine(
  files => files.reduce((size, file) => size + discoveryFileSize(file), 0) <= MAX_DISCOVERY_UPLOAD_BYTES,
  "All files together must be at most 5 MiB."
);

export const readDiscoveryDownloadSchema = z.object({
  downloadId: z.string().min(1).max(100),
  offset: z.number().int().min(0).default(0),
  maxBytes: z.number().int().min(1).max(MAX_DOWNLOAD_READ_BYTES).default(16 * 1024),
  encoding: z.enum(["utf8", "base64"]).default("utf8")
}).strict();
