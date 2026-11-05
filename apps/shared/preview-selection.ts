import { selectedBackendSchema } from "./devnext-default.js";

// Deliberately the exact user command, not code blocks, mentions or arbitrary comments.
export function previewBackendCommand(body: string) {
  const match = /^\/preview\s+api=(default|[1-9][0-9]{0,9})$/.exec(body.trim());
  if (!match) return null;
  if (match[1] === "default") return selectedBackendSchema.parse({ kind: "dev-next", origin: "https://api.next.syncly-dev.net" });
  const apiPr = Number(match[1]);
  if (apiPr > 2147483647) return null;
  return selectedBackendSchema.parse({ kind: "api-pr", apiPr, origin: `https://api-pr-${apiPr}.syncly-dev.net` });
}
