import { spawnSync } from "node:child_process";

// Runs a Wrangler secret command with its value on stdin so secrets never appear in arguments.
export function wranglerWithInput(cwd: string, env: NodeJS.ProcessEnv, args: string[], input: string, failure: string) {
  const result = spawnSync("pnpm", ["exec", "wrangler", ...args], { cwd, encoding: "utf8", env, input });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) throw new Error(failure);
}

export function putWranglerSecret(cwd: string, env: NodeJS.ProcessEnv, config: string, name: string, value: string) {
  wranglerWithInput(cwd, env, ["secret", "put", name, "--config", config], `${value}\n`, `Could not set ${name}.`);
}
