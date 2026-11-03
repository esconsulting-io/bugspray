import path from "node:path";
import { fileURLToPath } from "node:url";

/** Run a standalone CLI entry point, preserving import safety and a nonzero exit on failure. */
export async function runMain(moduleUrl: string, action: () => Promise<void>) {
  if (!process.argv[1] || fileURLToPath(moduleUrl) !== path.resolve(process.argv[1])) return;
  try {
    await action();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
