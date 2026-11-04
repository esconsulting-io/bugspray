import path from "node:path";
import { fileURLToPath } from "node:url";

export function reportCommandFailure(error: unknown) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

export async function runCommandLine(moduleUrl: string, main: () => void | Promise<void>) {
  if (!process.argv[1] || fileURLToPath(moduleUrl) !== path.resolve(process.argv[1])) return;
  try {
    await main();
  } catch (error) {
    reportCommandFailure(error);
  }
}
