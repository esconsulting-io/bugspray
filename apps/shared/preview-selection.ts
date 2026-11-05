import { selectedBackendSchema } from "./devnext-default.js";

// Explicit selectors occupy the whole comment; prose and code cannot change a backend.
export function previewBackendCommand(body: string) {
  const command = /^(?:\/preview|@bugspray) api=(\S+)$/.exec(body.trim());
  if (!command) return null;
  if (command[1] === "default") return selectedBackendSchema.parse({ kind: "dev-next", origin: "https://api.next.syncly-dev.net" });
  // Match the existing frontend controller's numeric, repository and origin selectors.
  const match = /^(?:(?:SynclyUS\/api#)?([1-9][0-9]{0,9})|https:\/\/api-pr-([1-9][0-9]{0,9})\.syncly-dev\.net\/?)$/.exec(command[1]);
  if (!match) return null;
  const apiPr = Number(match[1] ?? match[2]);
  if (apiPr >= 2147483647) return null;
  return selectedBackendSchema.parse({ kind: "api-pr", apiPr, origin: `https://api-pr-${apiPr}.syncly-dev.net` });
}
