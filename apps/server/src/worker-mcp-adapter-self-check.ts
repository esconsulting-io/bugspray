import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { BugsprayBindings, SqlValue } from "./cloudflare-storage.js";
import { createWorkerMcpApiRequest } from "./worker-app.js";

const rootDir = path.resolve(import.meta.dirname, "../../..");
const database = new DatabaseSync(":memory:");
database.exec("PRAGMA foreign_keys = ON");
database.exec(await readFile(path.join(rootDir, "migrations/0001_initial.sql"), "utf8"));

function boundStatement(sql: string, values: SqlValue[]) {
  const prepared = database.prepare(sql);
  return {
    first: async () => (prepared.get(...values) as Record<string, unknown> | undefined) || null,
    all: async () => ({ results: prepared.all(...values) as Record<string, unknown>[], success: true }),
    run: async () => {
      const result = prepared.run(...values);
      return { success: true, meta: { changes: Number(result.changes) }, results: [] };
    }
  };
}

const db = {
  prepare(sql: string) {
    return {
      bind(...values: SqlValue[]) {
        return boundStatement(sql, values);
      }
    };
  },
  async batch(statements: Array<ReturnType<typeof boundStatement>>) {
    database.exec("BEGIN");
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      database.exec("COMMIT");
      return results;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }
};

const objects = new Map<string, Uint8Array>();
const artifacts = {
  async put(key: string, value: ArrayBuffer | ArrayBufferView | string) {
    const bytes = typeof value === "string"
      ? new TextEncoder().encode(value)
      : value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    objects.set(key, Uint8Array.from(bytes));
    return {};
  },
  async delete(keys: string | string[]) {
    for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
  }
};

const bindings = {
  ARTIFACTS: artifacts,
  DB: db,
  BUGSPRAY_ADMIN_PASSWORD: "local-cloudflare-password",
  BUGSPRAY_DATA_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  QA_SUITE_PUBLIC_URL: "https://www.bugspray.io",
  QA_SUITE_TOKEN: "local-cloudflare-token-at-least-32-characters"
} as unknown as BugsprayBindings;
const api = createWorkerMcpApiRequest(bindings);
const metadata = {
  title: "Worker MCP adapter self-check",
  description: [
    "What happened:\nThe control stayed disabled.",
    "Expected behavior:\nThe control becomes enabled.",
    "Actual behavior:\nThe control remained disabled.",
    "User impact:\nUsers cannot complete the workflow.",
    "Evidence:\nSee final-state.png."
  ].join("\n\n"),
  url: "https://app.example.com/settings",
  severity: 5,
  reproSteps: ["Open Settings", "Observe the disabled control"],
  tags: ["worker"],
  requiresAuth: false,
  authProfileId: null
};
const inlineFiles = [{
  field: "screenshot",
  filename: "final-state.png",
  dataBase64: Buffer.from("verified screenshot").toString("base64")
}];

const created = await api("/findings", {
  method: "POST",
  body: JSON.stringify({ metadata, inlineFiles })
}) as { id: string; status: string };
assert.match(created.id, /^finding_/);
assert.equal(created.status, "needs_review");
assert.equal(objects.size, 1);

const detail = await api(`/findings/${created.id}`) as { title: string; artifacts: Array<{ filename: string }> };
assert.equal(detail.title, metadata.title);
assert.deepEqual(detail.artifacts.map((artifact) => artifact.filename), ["final-state.png"]);
const search = await api("/findings?q=worker") as { findings: Array<{ id: string }> };
assert.deepEqual(search.findings.map((finding) => finding.id), [created.id]);
const stats = await api("/ingestion-stats") as { successes: number; errors: number };
assert.deepEqual({ successes: stats.successes, errors: stats.errors }, { successes: 1, errors: 0 });

await assert.rejects(() => api("/findings", {
  method: "POST",
  body: JSON.stringify({ metadata: { ...metadata, title: "" }, inlineFiles })
}), /finding schema/);
assert.equal(objects.size, 1, "a rejected submission should remove its uploaded R2 object");
const statsAfterFailure = await api("/ingestion-stats") as { successes: number; errors: number };
assert.deepEqual({ successes: statsAfterFailure.successes, errors: statsAfterFailure.errors }, { successes: 1, errors: 1 });

database.close();
console.log("Worker MCP adapter self-check passed");
