import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getPlatformProxy, unstable_splitSqlQuery } from "wrangler";

export type D1R2Platform = { DB: D1Database; ARTIFACTS: R2Bucket };

/**
 * Runs `check` against a local Cloudflare D1 database (every migration applied) bound as DB and an R2 bucket bound as
 * ARTIFACTS, through wrangler's platform proxy. The state lives in a temporary directory that is removed afterwards.
 */
export async function withMigratedD1AndR2(name: string, databaseId: string, check: (platform: D1R2Platform) => Promise<void>) {
  const root = path.resolve(import.meta.dirname, "../../..");
  const directory = await mkdtemp(path.join(tmpdir(), `bugspray-${name}-`));
  try {
    const configPath = path.join(directory, "wrangler.json");
    await writeFile(configPath, JSON.stringify({ name, compatibility_date: "2026-07-13", r2_buckets: [{ binding: "ARTIFACTS", bucket_name: name }],
      d1_databases: [{ binding: "DB", database_name: name, database_id: databaseId }] }));
    const proxy = await getPlatformProxy<D1R2Platform>({ configPath, envFiles: [], remoteBindings: false, persist: { path: path.join(directory, "state") } });
    try {
      const db = proxy.env.DB;
      for (const file of (await readdir(path.join(root, "migrations"))).filter(file => file.endsWith(".sql")).sort()) {
        await db.batch(unstable_splitSqlQuery(await readFile(path.join(root, "migrations", file), "utf8")).map(sql => db.prepare(sql)));
      }
      await check(proxy.env);
    } finally {
      await proxy.dispose();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
