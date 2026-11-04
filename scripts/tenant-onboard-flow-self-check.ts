import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { onboardTenant } from "./tenant-onboard-flow.js";

const argv = ["acme", "Acme", "acme.bugspray.io", "--owner", "Owner@acme.test"];
const workflow = `on:
  workflow_dispatch:
    inputs:
      tenant:
        description: Registered tenant ID
        type: choice
        required: true
        options: [canary, lumon]
      mode:
        type: choice
        options: [config, verify, plan, deploy]
`;
const fakeCommands = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const assert = require('node:assert/strict');
const base = path.dirname(path.dirname(process.argv[1]));
const stateFile = path.join(base, 'state.json');
const state = JSON.parse(fs.readFileSync(stateFile));
const args = process.argv.slice(2);
const git = values => execFileSync('git', values, {encoding:'utf8'}).trim();
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));
assert.equal(process.env.UNRELATED_SECRET, undefined);
assert.equal(process.env.BUGSPRAY_BACKUP_KEY, undefined);
assert(!args.includes('--deploy'));
if (path.basename(process.argv[1]) !== 'gh') {
  assert.equal(process.env.GH_TOKEN, undefined);
  assert.equal(process.env.GITHUB_TOKEN, undefined);
}
if (path.basename(process.argv[1]) === 'pnpm' && args.includes('scripts/tenant-onboard.ts')) {
  assert.equal(process.env.CLOUDFLARE_API_TOKEN, 'fake-cloudflare-token');
  assert.equal(process.cwd(), path.join(base, 'application checkout'));
  const manifest = {id:'acme',name:'Acme',publicUrl:'https://acme.bugspray.io',deploymentTier:args.includes('canary')?'canary':'production',humanAccess:{serviceTokenId:'runner-id'}};
  const operations = process.env.BUGSPRAY_OPERATIONS_DIR;
  assert.equal(git(['-C',operations,'branch','--show-current']), 'ops/bugspray-tenant-acme');
  fs.mkdirSync(path.join(operations,'tenants'),{recursive:true});
  fs.writeFileSync(path.join(operations,'tenants/acme.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(base,'secrets/acme.json'),JSON.stringify({version:1,tenantId:'acme',
    createdAt:'2026-11-03T00:00:00Z',updatedAt:'2026-11-03T00:00:00Z',accessServiceTokenId:'runner-id',
    secrets:{BUGSPRAY_DATA_KEY:'A'.repeat(43),QA_SUITE_TOKEN:'B'.repeat(32),
      BUGSPRAY_BOOTSTRAP_OWNER_EMAIL:'owner@acme.test',CF_ACCESS_CLIENT_ID:'client-id',CF_ACCESS_CLIENT_SECRET:'client-secret'}}),{mode:0o600});
  state.provisions++;
  const fail = state.failProvision;
  state.failProvision = false;
  save();
  process.exit(fail ? 8 : 0);
}
assert.equal(process.env.CLOUDFLARE_API_TOKEN, undefined);
assert.equal(process.env.CF_API_TOKEN, undefined);
if (path.basename(process.argv[1]) === 'pnpm') {
  assert.deepEqual(args, ['exec','tsx','scripts/tenant.ts','config','acme']);
  assert(process.env.BUGSPRAY_OPERATIONS_DIR.endsWith('/operations/bugspray'));
} else if (path.basename(process.argv[1]) === 'python3') {
  assert.deepEqual(args, ['bugspray/operations.py','validate']);
  assert(fs.existsSync('bugspray/tenants/acme.json'));
  state.validations++;
  save();
  process.exit(state.failValidation ? 7 : 0);
} else if (args[0] === 'repo') {
  assert.equal(process.cwd(), path.join(base, 'infrastructure checkout'));
  assert.equal(args[2], path.join(base, 'infrastructure checkout.git'));
  console.log(JSON.stringify({nameWithOwner:'example/infrastructure',url:'https://github.com/example/infrastructure',viewerPermission:'WRITE',isPrivate:state.isPrivate}));
} else {
  assert.deepEqual(args.slice(args.indexOf('--repo'),args.indexOf('--repo')+2), ['--repo','example/infrastructure']);
  if (args[1] === 'list') console.log(JSON.stringify(state.pull ? [state.pull] : []));
  else if (args[1] === 'create') {
    assert.equal(args[args.indexOf('--base')+1], 'dev');
    assert.equal(args[args.indexOf('--head')+1], 'ops/bugspray-tenant-acme');
    const body = fs.readFileSync(args[args.indexOf('--body-file')+1], 'utf8');
    assert(body.includes('separate CI Access verification identity'));
    assert(!body.includes('fake-cloudflare-token'));
    if (state.failPR) { state.failPR=false; save(); process.exit(6); }
    state.pull={url:'https://github.com/example/infrastructure/pull/1',state:'OPEN',headRefOid:git(['rev-parse','HEAD']),baseRefName:'dev'};
    state.prs++;
    save();
    console.log(state.pull.url);
  } else if (args[1] === 'view') console.log(JSON.stringify(state.pull));
  else process.exit(10);
}
`;

function fixture(body: (context: {
  root: string; infrastructure: string; base: string; operations: string;
  state: () => any; update: (value: object) => void; run: () => void;
}) => void, initial: { registered?: boolean; workflow?: string } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "bugspray-onboard-flow-"));
  const root = path.join(base, "application checkout");
  const infrastructure = path.join(base, "infrastructure checkout");
  const previous = { ...process.env };
  const git = (values: string[]) => execFileSync("git", values, { encoding: "utf8", stdio: "pipe" }).trim();
  try {
    for (const [directory, branch] of [[root, "main"], [infrastructure, "dev"]]) {
      git(["init", "--bare", `--initial-branch=${branch}`, `${directory}.git`]);
      git(["init", `--initial-branch=${branch}`, directory]);
      git(["-C", directory, "config", "user.name", "Onboarding self-check"]);
      git(["-C", directory, "config", "user.email", "onboarding@example.test"]);
      writeFileSync(path.join(directory, "README.md"), "Fixture\n");
      if (directory === infrastructure) {
        mkdirSync(path.join(directory, "bugspray", "tenants"), { recursive: true });
        writeFileSync(path.join(directory, "bugspray", "operations.py"), "# Fake metadata validation\n");
        if (initial.registered) writeFileSync(path.join(directory, "bugspray", "tenants", "acme.json"), "{}\n");
        mkdirSync(path.join(directory, ".github", "workflows"), { recursive: true });
        writeFileSync(path.join(directory, ".github", "workflows", "bugspray-release.yml"), initial.workflow || workflow);
      }
      git(["-C", directory, "add", "."]);
      git(["-C", directory, "commit", "-m", "Initial fixture"]);
      git(["-C", directory, "remote", "add", "origin", `${directory}.git`]);
      git(["-C", directory, "push", "-u", "origin", branch]);
    }
    for (const directory of ["bin", "secrets", "config/bugspray"]) mkdirSync(path.join(base, directory), { recursive: true });
    for (const command of ["pnpm", "gh", "python3"]) writeFileSync(path.join(base, "bin", command), fakeCommands, { mode: 0o700 });
    writeFileSync(path.join(base, "operator.env"), "CF_API_TOKEN=fake-cloudflare-token\nUNRELATED_SECRET=do-not-forward\n", { mode: 0o600 });
    writeFileSync(path.join(base, "config/bugspray/operator.json"), JSON.stringify({
      operationsDir: path.join(infrastructure, "bugspray"), envFile: path.join(base, "operator.env"), tenantSecretsDir: path.join(base, "secrets")
    }), { mode: 0o600 });
    const stateFile = path.join(base, "state.json");
    writeFileSync(stateFile, JSON.stringify({ provisions: 0, prs: 0, validations: 0, isPrivate: true }));
    process.env.PATH = `${path.join(base, "bin")}${path.delimiter}${previous.PATH}`;
    process.env.XDG_CONFIG_HOME = path.join(base, "config");
    process.env.XDG_DATA_HOME = path.join(base, "data");
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CF_API_TOKEN;
    process.env.BUGSPRAY_BACKUP_KEY = "must-not-forward";
    process.env.GH_TOKEN = "github-only";
    process.env.GITHUB_TOKEN = "github-only";
    const state = () => JSON.parse(readFileSync(stateFile, "utf8"));
    body({ root, infrastructure, base, state, operations: path.join(base, "data/bugspray/onboarding/example--infrastructure/acme/operations"),
      update: (value) => writeFileSync(stateFile, JSON.stringify({ ...state(), ...value })), run: () => onboardTenant({ root, argv }) });
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in previous)) delete process.env[name];
    Object.assign(process.env, previous);
    rmSync(base, { recursive: true, force: true });
  }
}

await test("publish only private metadata and the tenant release choice, then return without merge or deployment", () => {
  fixture(({ root, infrastructure, operations, state, run }) => {
    run();
    assert.deepEqual([state().provisions, state().prs, state().validations], [1, 1, 1]);
    assert.equal(state().pull.state, "OPEN");
    assert.equal(execFileSync("git", ["-C", root, "status", "--porcelain"], { encoding: "utf8" }), "");
    assert.equal(execFileSync("git", ["-C", infrastructure, "status", "--porcelain"], { encoding: "utf8" }), "");
    assert.deepEqual(execFileSync("git", ["-C", operations, "diff", "--name-only", "origin/dev...HEAD"], { encoding: "utf8" }).trim().split("\n"),
      [".github/workflows/bugspray-release.yml", "bugspray/tenants/acme.json"]);
    assert.equal(readFileSync(path.join(operations, ".github/workflows/bugspray-release.yml"), "utf8"), workflow.replace("canary, lumon", "canary, lumon, acme"));
  });
});

await test("resuming an existing PR does not repeat provisioning or publish a duplicate", () => {
  fixture(({ state, run }) => { run(); run(); assert.deepEqual([state().provisions, state().prs], [1, 1]); });
});

await test("a new canary uses the same private review handoff without a production approval prompt", () => {
  fixture(({ root, state }) => {
    onboardTenant({ root, argv: [...argv, "canary"] });
    assert.deepEqual([state().provisions, state().prs], [1, 1]);
  });
});

await test("partial provisioning is retained and retried before opening a PR", () => {
  fixture(({ operations, state, update, run }) => {
    update({ failProvision: true });
    assert.throws(run, /onboarding state was retained/);
    assert(existsSync(path.join(operations, "bugspray/tenants/acme.json")));
    assert.equal(state().prs, 0);
    run();
    assert.deepEqual([state().provisions, state().prs], [2, 1]);
  });
});

await test("failed private metadata validation prevents PR publication", () => {
  fixture(({ state, update, run }) => {
    update({ failValidation: true });
    assert.throws(run, /onboarding state was retained/);
    assert.equal(state().prs, 0);
    update({ failValidation: false });
    run();
    assert.equal(state().prs, 1);
  });
});

await test("PR creation can be retried after the manifest was committed and pushed", () => {
  fixture(({ state, update, run }) => {
    update({ failPR: true });
    assert.throws(run, /onboarding state was retained/);
    run();
    assert.equal(state().prs, 1);
  });
});

await test("unrelated local and committed changes stop resumption without deleting operator files", () => {
  fixture(({ operations, state, run }) => {
    run();
    writeFileSync(path.join(operations, "keep.txt"), "Operator work");
    assert.throws(run, /Unrelated changes/);
    assert.equal(readFileSync(path.join(operations, "keep.txt"), "utf8"), "Operator work");
    execFileSync("git", ["-C", operations, "add", "keep.txt"]);
    execFileSync("git", ["-C", operations, "commit", "-m", "Unrelated operator change"]);
    assert.throws(run, /Unrelated changes/);
    assert.equal(state().provisions, 1);
  });
});

await test("closed, retargeted or changed PRs stop resumption", () => {
  fixture(({ state, update, run }) => {
    run();
    const original = state().pull;
    for (const [patch, error] of [
      [{ state: "CLOSED" }, /closed without merging/], [{ headRefOid: "f".repeat(40) }, /identity, head or base changed/],
      [{ baseRefName: "main" }, /identity, head or base changed/], [{ url: "https://github.com/example/bugspray/pull/1" }, /identity, head or base changed/]
    ] as const) {
      update({ pull: { ...original, ...patch } });
      assert.throws(run, error);
    }
    assert.equal(state().provisions, 1);
  });
});

await test("public configuration repositories are rejected before provisioning", () => {
  fixture(({ state, update, run }) => {
    update({ isPrivate: false });
    assert.throws(run, /private infrastructure repository/);
    assert.equal(state().provisions, 0);
  });
});

await test("a separate push destination is rejected before provisioning or publishing private metadata", () => {
  fixture(({ infrastructure, root, state, run }) => {
    execFileSync("git", ["-C", infrastructure, "config", "remote.origin.pushurl", `${root}.git`]);
    assert.throws(run, /push destination must match/);
    assert.equal(state().provisions, 0);
    assert.equal(state().prs, 0);
  });
});

await test("local edits to an already published manifest cannot be mistaken for the PR contents", () => {
  fixture(({ operations, state, run }) => {
    run();
    const file = path.join(operations, "bugspray/tenants/acme.json");
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...manifest, databaseId: "unpublished-database" }));
    assert.throws(run, /published configuration has local changes/);
    assert.equal(state().provisions, 1);
  });
});

await test("unprotected credential files stop onboarding", () => {
  fixture(({ base, state, run }) => {
    chmodSync(path.join(base, "operator.env"), 0o644);
    assert.throws(run, /credential file must be owner-only/);
    assert.equal(state().provisions, 0);
  });
});

await test("recovery storage is rejected inside either repository", () => {
  fixture(({ root, infrastructure, base, state, run }) => {
    const file = path.join(base, "config/bugspray/operator.json");
    const config = JSON.parse(readFileSync(file, "utf8"));
    for (const repository of [root, infrastructure]) {
      config.tenantSecretsDir = repository;
      writeFileSync(file, JSON.stringify(config));
      assert.throws(run, /recovery storage must be outside/);
    }
    assert.equal(state().provisions, 0);
  });
});

await test("a symlinked state directory cannot put private operations inside the application checkout", () => {
  fixture(({ root, base, state, run }) => {
    const link = path.join(base, "state-link");
    symlinkSync(root, link, "dir");
    process.env.XDG_DATA_HOME = link;
    assert.throws(run, /Private operations must be separate/);
    assert.equal(state().provisions, 0);
  });
});

await test("changed owner or access options cannot resume the saved request", () => {
  fixture(({ root, state, run }) => {
    run();
    assert.throws(() => onboardTenant({ root, argv: [...argv, "--allow-email", "colleague@acme.test"] }), /arguments differ/);
    assert.equal(state().provisions, 1);
  });
});

await test("existing registered tenants are not reprovisioned by a new onboarding request", () => {
  fixture(({ state, run }) => {
    assert.throws(run, /already registered in infrastructure dev/);
    assert.equal(state().provisions, 0);
  }, { registered: true });
});

await test("an unsupported workflow choice format fails before provisioning", () => {
  fixture(({ state, run }) => {
    assert.throws(run, /tenant choices changed format/);
    assert.equal(state().provisions, 0);
  }, { workflow: workflow.replace("options: [canary, lumon]", "options:\n          - canary\n          - lumon") });
});

await test("tenant:onboard deploy directs operators to the existing hosted release workflow", () => {
  assert.throws(() => onboardTenant({ root: tmpdir(), argv: ["acme", "--deploy", "--backup-dir", "/private/backups", "--canary", "canary"] }), /infrastructure Bugspray release workflow/);
});
