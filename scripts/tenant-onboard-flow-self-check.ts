import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { onboardTenant } from "./tenant-onboard-flow.js";
import { runMain } from "./run-main.js";

const argv = ["acme", "Acme", "acme.bugspray.io", "--owner", "Owner@acme.test"];
const fakeCommands = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const assert = require('node:assert/strict');
const base = path.dirname(path.dirname(process.argv[1]));
const stateFile = path.join(base, 'state.json');
const state = JSON.parse(fs.readFileSync(stateFile));
const args = process.argv.slice(2);
const git = (values, input) => execFileSync('git', values, {encoding:'utf8', input}).trim();
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));
assert.equal(process.env.UNRELATED_SECRET, undefined);
if (path.basename(process.argv[1]) === 'pnpm') {
  if (args.includes('scripts/tenant-onboard.ts')) {
    if (args.includes('--deploy')) {
      assert.equal(process.env.CLOUDFLARE_API_TOKEN, 'fake-cloudflare-token');
      assert.equal(process.env.BUGSPRAY_BACKUP_KEY, Buffer.alloc(32, 4).toString('base64url'));
      assert.equal(git(['branch','--show-current']), 'main');
      assert.equal(git(['status','--porcelain']), '');
      assert.equal(git(['rev-parse','HEAD']), git(['rev-parse','origin/main']));
      assert.deepEqual(args.slice(-2), ['--canary','canary']);
      state.deployments++;
      save();
      process.exit(state.failDeployment ? 9 : 0);
    }
    assert.equal(process.env.CLOUDFLARE_API_TOKEN, 'fake-cloudflare-token');
    assert.equal(process.env.BUGSPRAY_BACKUP_KEY, undefined);
    state.provisions++;
    const manifest = {id:'acme',name:'Acme',publicUrl:'https://acme.bugspray.io',deploymentTier:'production',humanAccess:{serviceTokenId:'runner-id'}};
    fs.mkdirSync('tenants',{recursive:true});
    fs.writeFileSync('tenants/acme.json', JSON.stringify(manifest));
    fs.writeFileSync(path.join(base,'secrets','acme.json'),JSON.stringify({version:1,tenantId:'acme',
      createdAt:'2026-11-03T00:00:00Z',updatedAt:'2026-11-03T00:00:00Z',accessServiceTokenId:'runner-id',
      secrets:{BUGSPRAY_DATA_KEY:'A'.repeat(43),QA_SUITE_TOKEN:'B'.repeat(32),
        BUGSPRAY_BOOTSTRAP_OWNER_EMAIL:'owner@acme.test',CF_ACCESS_CLIENT_ID:'client-id',CF_ACCESS_CLIENT_SECRET:'client-secret'}}),{mode:0o600});
    const fail = state.failProvision;
    state.failProvision = false;
    save();
    process.exit(fail ? 8 : 0);
  }
  assert.equal(process.env.CLOUDFLARE_API_TOKEN, undefined);
  assert.equal(process.env.BUGSPRAY_BACKUP_KEY, undefined);
  process.exit(0);
}
assert.equal(process.env.CLOUDFLARE_API_TOKEN, undefined);
assert.equal(process.env.CF_API_TOKEN, undefined);
assert.equal(process.env.BUGSPRAY_BACKUP_KEY, undefined);
if (args[0] === 'repo') {
  console.log(JSON.stringify({nameWithOwner:'example/bugspray',url:'https://github.com/example/bugspray',viewerPermission:'WRITE'}));
} else if (args[1] === 'list') {
  console.log(JSON.stringify(state.pull ? [state.pull] : []));
} else if (args[1] === 'create') {
  state.pull={url:'https://github.com/example/bugspray/pull/1',state:'OPEN',headRefOid:git(['rev-parse','HEAD']),baseRefName:'main'};
  state.prs++;
  save();
  console.log(state.pull.url);
} else if (args[1] === 'view') {
  if (state.closed) state.pull.state='CLOSED';
  else if (state.openReads > 0) state.openReads--;
  else if (state.pull.state !== 'MERGED') {
    const remote = path.join(base,'remote.git');
    let commit = state.pull.headRefOid;
    if (state.alterManifest) {
      const changed = JSON.parse(fs.readFileSync('tenants/acme.json'));
      changed.humanAccess.serviceTokenId = 'unapproved-runner';
      const blob = git(['--git-dir',remote,'hash-object','-w','--stdin'],JSON.stringify(changed));
      git(['--git-dir',remote,'read-tree',commit]);
      git(['--git-dir',remote,'update-index','--add','--cacheinfo','100644,'+blob+',tenants/acme.json']);
      const tree = git(['--git-dir',remote,'write-tree']);
      commit = git(['--git-dir',remote,'commit-tree',tree,'-p',commit,'-m','Alter reviewed manifest']);
    }
    git(['--git-dir',remote,'update-ref','refs/heads/main',commit]);
    state.pull.state='MERGED';
  }
  if (state.changeHead) state.pull.headRefOid='f'.repeat(40);
  save();
  console.log(JSON.stringify(state.pull));
} else process.exit(10);
`;

async function fixture(body: (context: {
  root: string; base: string; state: () => any; update: (value: object) => void; run: () => Promise<void>; operations: string;
}) => Promise<void>) {
  const base = mkdtempSync(path.join(tmpdir(), "bugspray-onboard-flow-"));
  const root = path.join(base, "source checkout");
  const previous = { ...process.env };
  const git = (values: string[]) => execFileSync("git", values, { encoding: "utf8", stdio: "pipe" }).trim();
  try {
    git(["init", "--bare", "--initial-branch=main", path.join(base, "remote.git")]);
    git(["init", "--initial-branch=main", root]);
    for (const directory of [root, path.join(base, "remote.git")]) {
      git(["-C", directory, "config", "user.name", "Onboarding self-check"]);
      git(["-C", directory, "config", "user.email", "self-check@example.test"]);
    }
    writeFileSync(path.join(root, ".gitignore"), "node_modules/\n.wrangler/\n");
    git(["-C", root, "add", ".gitignore"]);
    git(["-C", root, "commit", "-m", "Fixture baseline"]);
    git(["-C", root, "remote", "add", "origin", path.join(base, "remote.git")]);
    git(["-C", root, "push", "-u", "origin", "main"]);
    const config = path.join(base, "config", "bugspray");
    const bin = path.join(base, "bin");
    for (const directory of [config, bin, path.join(base, "secrets"), path.join(base, "backups")]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    const envFile = path.join(base, "operator.env");
    const backupKeyFile = path.join(base, "backup-key");
    writeFileSync(envFile, "CF_API_TOKEN='fake-cloudflare-token'\nUNRELATED_SECRET=must-not-load\n", { mode: 0o600 });
    writeFileSync(backupKeyFile, Buffer.alloc(32, 4).toString("base64url"), { mode: 0o600 });
    writeFileSync(path.join(config, "operator.json"), JSON.stringify({ envFile, backupKeyFile,
      tenantSecretsDir: path.join(base, "secrets"), backupDir: path.join(base, "backups") }), { mode: 0o600 });
    for (const command of ["gh", "pnpm"]) {
      const file = path.join(bin, command);
      writeFileSync(file, fakeCommands);
      chmodSync(file, 0o700);
    }
    const stateFile = path.join(base, "state.json");
    writeFileSync(stateFile, JSON.stringify({ provisions: 0, deployments: 0, prs: 0, openReads: 0 }));
    process.env.XDG_CONFIG_HOME = path.join(base, "config");
    process.env.XDG_DATA_HOME = path.join(base, "data");
    process.env.PATH = `${bin}${path.delimiter}${previous.PATH}`;
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CF_API_TOKEN;
    process.env.BUGSPRAY_BACKUP_KEY = "must-not-reach-github-or-provisioning";
    const state = () => JSON.parse(readFileSync(stateFile, "utf8"));
    await body({ root, base, state, update: (value) => writeFileSync(stateFile, JSON.stringify({ ...state(), ...value })),
      run: () => onboardTenant({ root, argv }),
      operations: path.join(base, "data", "bugspray", "onboarding", "example--bugspray", "acme", "operations") });
  } finally {
    process.env = previous;
    rmSync(base, { recursive: true, force: true });
  }
}

await test("provisions, publishes only the manifest, and deploys reviewed main with scoped credentials", async () => {
  await fixture(async ({ root, operations, state, run }) => {
    writeFileSync(path.join(root, "unrelated.txt"), "Operator work must remain untouched.");
    await run();
    assert.deepEqual([state().provisions, state().prs, state().deployments], [1, 1, 1]);
    assert.equal(execFileSync("git", ["-C", operations, "show", "--format=", "--name-only", "HEAD"], { encoding: "utf8" }).trim(), "tenants/acme.json");
    assert.equal(readFileSync(path.join(root, "unrelated.txt"), "utf8"), "Operator work must remain untouched.");
  });
});

await test("waits for a human merge before starting deployment", async (context) => {
  await fixture(async ({ state, update, run }) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    update({ openReads: 2 });
    const completion = run();
    assert.equal(state().deployments, 0);
    assert.equal(state().pull.state, "OPEN");
    context.mock.timers.tick(15_000);
    await completion;
    assert.equal(state().deployments, 1);
  });
});

await test("a closed PR stops release and can resume after the operator reopens it without reprovisioning", async () => {
  await fixture(async ({ state, update, run }) => {
    update({ closed: true });
    await assert.rejects(run(), /closed without merging/);
    assert.equal(state().deployments, 0);
    update({ closed: false });
    await run();
    assert.deepEqual([state().provisions, state().prs, state().deployments], [1, 1, 1]);
  });
});

await test("a provisioning failure preserves its manifest and retries before publishing a PR", async () => {
  await fixture(async ({ operations, state, update, run }) => {
    update({ failProvision: true });
    await assert.rejects(run(), /onboarding state was retained/);
    assert.equal(JSON.parse(readFileSync(path.join(operations, "tenants/acme.json"), "utf8")).id, "acme");
    assert.equal(state().prs, 0);
    await run();
    assert.deepEqual([state().provisions, state().prs, state().deployments], [2, 1, 1]);
  });
});

await test("unrelated local or committed changes stop resumption without deleting operator files", async () => {
  await fixture(async ({ operations, state, update, run }) => {
    update({ closed: true });
    await assert.rejects(run(), /closed without merging/);
    writeFileSync(path.join(operations, "keep.txt"), "Uncommitted operator work");
    await assert.rejects(run(), /Unrelated changes/);
    assert.equal(state().provisions, 1);
    assert.equal(readFileSync(path.join(operations, "keep.txt"), "utf8"), "Uncommitted operator work");
    execFileSync("git", ["-C", operations, "add", "keep.txt"]);
    execFileSync("git", ["-C", operations, "commit", "-m", "Unrelated operator change"]);
    await assert.rejects(run(), /only the tenant manifest change/);
    assert.equal(state().deployments, 0);
  });
});

await test("a changed merged manifest cannot reach deployment", async () => {
  await fixture(async ({ state, update, run }) => {
    update({ alterManifest: true });
    await assert.rejects(run(), /approved main manifest differs/);
    assert.equal(state().deployments, 0);
  });
});

await test("a changed PR head cannot authorize deployment", async () => {
  await fixture(async ({ state, update, run }) => {
    update({ changeHead: true });
    await assert.rejects(run(), /identity, head or base changed/);
    assert.equal(state().deployments, 0);
  });
});

await test("a failed deployment propagates failure without repeating provisioning on retry", async () => {
  await fixture(async ({ state, update, run }) => {
    update({ failDeployment: true });
    await assert.rejects(run(), /onboarding state was retained/);
    update({ failDeployment: false });
    await run();
    assert.deepEqual([state().provisions, state().prs, state().deployments], [1, 1, 2]);
  });
});

await test("unprotected credential files stop onboarding before provisioning or publishing a PR", async () => {
  await fixture(async ({ base, state, run }) => {
    chmodSync(path.join(base, "operator.env"), 0o644);
    await assert.rejects(run(), /credential file must be owner-only/);
    assert.deepEqual([state().provisions, state().prs, state().deployments], [0, 0, 0]);
  });
});

await test("recovery and backup storage cannot be redirected into a repository checkout", async () => {
  await fixture(async ({ root, base, state, run }) => {
    const file = path.join(base, "config", "bugspray", "operator.json");
    const config = JSON.parse(readFileSync(file, "utf8"));
    config.backupDir = path.join(root, "backups");
    mkdirSync(config.backupDir);
    writeFileSync(file, JSON.stringify(config));
    await assert.rejects(run(), /storage must be outside repository checkouts/);
    assert.deepEqual([state().provisions, state().prs, state().deployments], [0, 0, 0]);
  });
});

await test("resuming with a different access list stops before reusing the old approval", async () => {
  await fixture(async ({ root, state, update, run }) => {
    update({ closed: true });
    await assert.rejects(run(), /closed without merging/);
    update({ closed: false });
    await assert.rejects(onboardTenant({ root, argv: [...argv, "--allow-email", "colleague@acme.test"] }), /arguments differ from the saved request/);
    assert.deepEqual([state().provisions, state().prs, state().deployments], [1, 1, 0]);
  });
});

await test("importing a CLI entry point does not run its action", async () => {
  let called = false;
  await runMain(pathToFileURL(path.join(tmpdir(), "another-entry.ts")).href, async () => { called = true; });
  assert.equal(called, false);
});

await test("standalone CLI failures report the error and retain a failing exit status", async (context) => {
  const previous = process.exitCode;
  const messages: unknown[] = [];
  context.mock.method(console, "error", (message: unknown) => messages.push(message));
  try {
    await runMain(pathToFileURL(path.resolve(process.argv[1])).href, async () => { throw new Error("Synthetic CLI failure"); });
    assert.equal(process.exitCode, 1);
    assert.deepEqual(messages, ["Synthetic CLI failure"]);
  } finally {
    process.exitCode = previous;
  }
});
