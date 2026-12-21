import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { exportJWK, generateKeyPair } from "jose";
import { brokerPromptedSecretNames, brokerSecretNames, brokerSigningSecretName, parseExternallyManagedSecrets } from "./broker-secrets.js";
import { repositoryRoot } from "./operations-paths.js";

// Argument parsing.
assert.deepEqual([...parseExternallyManagedSecrets([])], []);
assert.deepEqual(
  [...parseExternallyManagedSecrets(["--externally-managed", "BUGSPRAY_SLACK_CLIENT_ID, BUGSPRAY_LINEAR_CLIENT_SECRET"])],
  ["BUGSPRAY_SLACK_CLIENT_ID", "BUGSPRAY_LINEAR_CLIENT_SECRET"]
);
assert.deepEqual([...parseExternallyManagedSecrets([`--externally-managed=${brokerSigningSecretName}`])], [brokerSigningSecretName]);
assert.throws(() => parseExternallyManagedSecrets(["--externally-managed", "BUGSPRAY_SLACK_CLIENT_IDX"]), /unknown broker secret BUGSPRAY_SLACK_CLIENT_IDX/);
assert.throws(() => parseExternallyManagedSecrets(["--externally-managed", "BUGSPRAY_DATA_KEY"]), /unknown broker secret BUGSPRAY_DATA_KEY/);
assert.throws(() => parseExternallyManagedSecrets(["--externally-managed", "CF_ACCESS_CLIENT_ID,,CF_ACCESS_CLIENT_SECRET"]), /empty secret name/);
assert.throws(() => parseExternallyManagedSecrets(["--externally-managed="]), /empty secret name/);
assert.throws(() => parseExternallyManagedSecrets(["--externally-managed", "CF_ACCESS_CLIENT_ID,CF_ACCESS_CLIENT_ID"]), /more than once/);
assert.throws(() => parseExternallyManagedSecrets(["--externally-managed"]), /requires a comma-separated list/);
assert.throws(() => parseExternallyManagedSecrets(["--externally-managed", "--other"]), /requires a comma-separated list/);
assert.throws(
  () => parseExternallyManagedSecrets(["--externally-managed", "CF_ACCESS_CLIENT_ID", "--externally-managed", "CF_ACCESS_CLIENT_SECRET"]),
  /once/
);
assert.throws(() => parseExternallyManagedSecrets(["CF_ACCESS_CLIENT_ID"]), /Unknown broker:secrets argument/);

// End to end: run broker:secrets against a synthetic operations store with a recording `pnpm`
// stub, so no Wrangler or Cloudflare call is made and only secret names are recorded.
const temporary = realpathSync(mkdtempSync(path.join(os.tmpdir(), "bugspray-broker-secrets-")));
const generatedConfig = path.join(repositoryRoot, ".wrangler", "broker.json");
const priorConfig = existsSync(generatedConfig) ? readFileSync(generatedConfig) : null;
try {
  const operations = path.join(temporary, "operations");
  mkdirSync(path.join(operations, "broker"), { recursive: true });
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  writeFileSync(path.join(operations, "broker", "manifest.json"), JSON.stringify({
    accountId: "11111111111111111111111111111111",
    workerName: "synthetic-broker",
    publicUrl: "https://broker.example.invalid",
    mcpPublicUrl: "https://mcp.example.invalid",
    portalPublicUrl: "https://portal.example.invalid",
    databaseName: "synthetic-broker",
    databaseId: "11111111-1111-4111-8111-111111111111",
    publicJwk: JSON.stringify({ ...await exportJWK(publicKey), alg: "ES256", use: "sig" }),
    accessServiceTokenId: null
  }));
  writeFileSync(path.join(operations, "broker", "signing-private.jwk"), JSON.stringify(await exportJWK(privateKey)), { mode: 0o600 });

  const bin = path.join(temporary, "bin");
  const log = path.join(temporary, "wrangler.log");
  mkdirSync(bin);
  // Record `exec wrangler secret put NAME`; never read or echo the secret value on stdin.
  writeFileSync(path.join(bin, "pnpm"), `#!/bin/sh\nif [ "$1 $2 $3 $4" = "exec wrangler secret put" ]; then echo "$5" >> "$BROKER_SECRETS_SELF_CHECK_LOG"; exit 0; fi\necho "unexpected pnpm $*" >&2\nexit 9\n`);
  chmodSync(path.join(bin, "pnpm"), 0o755);

  const run = (args: string[]) => {
    rmSync(log, { force: true });
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/broker.ts", "secrets", ...args], {
      cwd: repositoryRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
        BUGSPRAY_OPERATIONS_DIR: operations,
        BROKER_SECRETS_SELF_CHECK_LOG: log
      }
    });
    const written = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
    return { ...result, written };
  };

  const defaults = run([]);
  assert.equal(defaults.status, 0, defaults.stderr);
  const standard = [brokerSigningSecretName, ...brokerPromptedSecretNames];
  assert.deepEqual(defaults.written, standard);
  const oauth = run(["--", "--personal-github-only"]);
  assert.equal(oauth.status, 0, oauth.stderr);
  assert.deepEqual(oauth.written, ["BUGSPRAY_GITHUB_USER_CLIENT_ID", "BUGSPRAY_GITHUB_USER_CLIENT_SECRET"]);
  assert.ok(oauth.written.every(name => !defaults.written.includes(name)));

  const external = [
    "BUGSPRAY_SLACK_CLIENT_ID",
    "BUGSPRAY_SLACK_CLIENT_SECRET",
    "BUGSPRAY_SLACK_SIGNING_SECRET",
    "BUGSPRAY_LINEAR_CLIENT_ID",
    "BUGSPRAY_LINEAR_CLIENT_SECRET",
    "BUGSPRAY_GITHUB_APP_PRIVATE_KEY"
  ];
  const managed = run(["--", "--externally-managed", external.join(",")]);
  assert.equal(managed.status, 0, managed.stderr);
  assert.deepEqual(managed.written, standard.filter((name) => !external.includes(name)));
  for (const name of external) assert.match(managed.stdout, new RegExp(`Skipping externally managed ${name}\\.`));
  for (const name of external) assert.doesNotMatch(managed.stdout, new RegExp(`Enter ${name} `));

  const allExternal = run([`--externally-managed=${brokerSecretNames.join(",")}`]);
  assert.equal(allExternal.status, 0, allExternal.stderr);
  assert.deepEqual(allExternal.written, []);

  const personal = run(["--personal-github-only", "--externally-managed", "BUGSPRAY_GITHUB_USER_CLIENT_ID,BUGSPRAY_GITHUB_USER_CLIENT_SECRET"]);
  assert.equal(personal.status, 0, personal.stderr);
  assert.ok(!personal.written.includes("BUGSPRAY_GITHUB_USER_CLIENT_ID"));
  assert.ok(!personal.written.includes("BUGSPRAY_GITHUB_USER_CLIENT_SECRET"));

  const unknown = run(["--externally-managed", `${brokerPromptedSecretNames[0]},BUGSPRAY_SLACK_CLIENT_SECRT`]);
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /unknown broker secret BUGSPRAY_SLACK_CLIENT_SECRT/);
  assert.deepEqual(unknown.written, [], "An invalid list fails before any secret is written");

  console.log("Broker externally managed secret checks passed.");
} finally {
  if (priorConfig) writeFileSync(generatedConfig, priorConfig);
  else rmSync(generatedConfig, { force: true });
  rmSync(temporary, { recursive: true, force: true });
}
