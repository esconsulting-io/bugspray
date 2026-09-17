import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

export function startTestServer(rootDir: string, env: NodeJS.ProcessEnv) {
  let output = "";
  const child = spawn("pnpm", ["exec", "tsx", "apps/server/src/index.ts"], {
    cwd: rootDir,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout?.on("data", (chunk) => { output += chunk; });
  child.stderr?.on("data", (chunk) => { output += chunk; });
  return { child, output: () => output };
}

export async function availablePort() {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const address = probe.address();
  assert(address && typeof address === "object");
  await new Promise<void>((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

export async function waitForServer(child: ChildProcess, baseUrl: string, output: () => string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Server exited early.\n${output()}`);
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {
      // Startup connection failures are expected while the child process initializes.
    }
    await delay(50);
  }
  throw new Error(`Server did not start.\n${output()}`);
}

export function jsonRequest(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  };
}

export function linearWorkflowStates(currentStateId: string) {
  return { data: { issue: { state: { id: currentStateId }, team: { states: { nodes: [
    { id: "state-backlog", type: "backlog", position: 0 },
    { id: "state-started", type: "started", position: 0 },
    { id: "state-completed", type: "completed", position: 0 },
    { id: "state-canceled", type: "canceled", position: 0 }
  ] } } } } };
}

export function isLinearAssigneeOrPriorityMutation(query: string) {
  return query.includes("BugsprayAssignIssue") || query.includes("BugsprayUpdateIssuePriority");
}

export function linearIssueUpdateSucceeded() {
  return { data: { issueUpdate: { success: true } } };
}
