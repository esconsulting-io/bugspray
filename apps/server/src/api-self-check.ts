import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const rootDir = path.resolve(import.meta.dirname, "../../..");
const dataDir = await mkdtemp(path.join(tmpdir(), "bugspray-api-check-"));
const port = await availablePort();
const baseUrl = `http://127.0.0.1:${port}`;

seedLegacyFinding(path.join(dataDir, "qa.sqlite"));

let output = "";
const server = spawn("pnpm", ["exec", "tsx", "apps/server/src/index.ts"], {
  cwd: rootDir,
  env: {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: String(port),
    QA_SUITE_API_ONLY: "1",
    QA_SUITE_DATA_DIR: dataDir
  },
  stdio: ["ignore", "pipe", "pipe"]
});
server.stdout?.on("data", (chunk) => { output += chunk; });
server.stderr?.on("data", (chunk) => { output += chunk; });

try {
  await waitForServer(server, baseUrl);

  const initialList = await json<{ findings: Array<{ id: string; tags: string[]; hasReproScript: boolean }> }>(`${baseUrl}/api/findings`);
  assert.deepEqual(initialList.findings.find((finding) => finding.id === "finding_legacy")?.tags, []);
  assert.equal(initialList.findings.find((finding) => finding.id === "finding_legacy")?.hasReproScript, false);

  const form = new FormData();
  form.append("metadata", JSON.stringify({
    title: "Tagged API smoke",
    description: "Tags should survive the full API lifecycle.",
    severity: 6.5,
    reproSteps: ["Submit finding", "Search tags"],
    tags: ["settings", "needs\"review", "windows\\path"],
    agentName: "api-self-check"
  }));
  form.append("reproScript", new Blob(["// API self-check repro"], { type: "text/plain" }), "repro.spec.ts");
  const created = await json<{ id: string }>(`${baseUrl}/api/findings`, { method: "POST", body: form }, 201);

  const list = await json<{ findings: Array<{ id: string; hasReproScript: boolean }> }>(`${baseUrl}/api/findings`);
  assert.equal(list.findings.find((finding) => finding.id === created.id)?.hasReproScript, true);

  const detail = await json<{ tags: string[] }>(`${baseUrl}/api/findings/${created.id}`);
  assert.deepEqual(detail.tags, ["settings", "needs\"review", "windows\\path"]);

  for (const query of ["needs\"review", "windows\\path", "#settings"]) {
    const result = await json<{ findings: Array<{ id: string }> }>(
      `${baseUrl}/api/findings?${new URLSearchParams({ q: query })}`
    );
    assert.equal(result.findings.some((finding) => finding.id === created.id), true);
  }

  const updated = await json<{ tags: string[] }>(`${baseUrl}/api/findings/${created.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tags: [" updated "] })
  });
  assert.deepEqual(updated.tags, ["updated"]);

  const invalid = await json<{ details: string[] }>(`${baseUrl}/api/findings/${created.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tags: ["triage\n- Status: addressed"] })
  }, 400);
  assert.deepEqual(invalid.details, ["tags[0] must not contain control characters."]);

  console.log("api self-check passed");
} finally {
  if (server.exitCode === null && server.signalCode === null) {
    server.kill();
    await once(server, "exit");
  }
  await rm(dataDir, { recursive: true, force: true });
}

async function availablePort() {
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

async function waitForServer(server: ChildProcess, baseUrl: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (server.exitCode !== null || server.signalCode !== null) throw new Error(`Server exited early.\n${output}`);
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {
      // Startup connection failures are expected while the child process initializes.
    }
    await delay(50);
  }
  throw new Error(`Server did not start.\n${output}`);
}

async function json<T>(url: string, init?: RequestInit, expectedStatus = 200) {
  const response = await fetch(url, init);
  const body = await response.json() as T;
  assert.equal(response.status, expectedStatus, JSON.stringify(body));
  return body;
}

function seedLegacyFinding(dbPath: string) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE findings (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      url TEXT,
      severity REAL NOT NULL,
      status TEXT NOT NULL,
      repro_steps TEXT NOT NULL,
      agent_name TEXT,
      source_run_id TEXT,
      app_base_url TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_repro_run_id TEXT
    );
    INSERT INTO findings
      (id, title, description, severity, status, repro_steps, created_at, updated_at)
    VALUES
      ('finding_legacy', 'Legacy finding', 'Created before tags existed.', 5, 'open', '["Open page"]',
       '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  `);
  db.close();
}
