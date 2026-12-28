import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { exportJWK, generateKeyPair } from "jose";
import {
  assertContainerImage, containerImageReference, listedTags, publishReleaseImage, renderedContainerImage, type ImageCommandRunner
} from "./release-image.js";
import { syntheticTenantManifest } from "./tenant-test-fixture.js";

const account = "a".repeat(32);
const otherAccount = "b".repeat(32);
const sha = "0123456789abcdef0123456789abcdef01234567";
const otherSha = "f".repeat(40);
const ref = `registry.cloudflare.com/${account}/bugspray-repro:${sha}`;

assert.equal(containerImageReference(account, sha), ref);
assert.throws(() => containerImageReference("A".repeat(32), sha), /account id/);
assert.throws(() => containerImageReference(account, sha.slice(0, 12)), /40-character/);
assert.equal(assertContainerImage(ref, account, sha), ref);
for (const invalid of [
  "", "../../Dockerfile.repro", `https://${ref}`, `${ref}@sha256:${"0".repeat(64)}`, `registry.cloudflare.com/${account}/bugspray-repro:latest`,
  `registry.cloudflare.com/${account}/other:${sha}`, `docker.io/${account}/bugspray-repro:${sha}`, `registry.cloudflareXcom/${account}/bugspray-repro:${sha}`,
  `registry.cloudflare.com/${account}/bugspray-repro:${sha.toUpperCase()}`, ` ${ref}`, `${ref}\n`
]) assert.throws(() => assertContainerImage(invalid, account, sha), /must be registry\.cloudflare\.com/, invalid);
assert.throws(() => assertContainerImage(ref, otherAccount, sha), /another Cloudflare account/);
assert.throws(() => assertContainerImage(ref, account, otherSha), /does not match the release commit/);
assert.equal(renderedContainerImage(account, sha, {}), "../../Dockerfile.repro");
assert.equal(renderedContainerImage(account, sha, { BUGSPRAY_CONTAINER_IMAGE: ref }), ref);
assert.throws(() => renderedContainerImage(account, sha, { BUGSPRAY_CONTAINER_IMAGE: "" }), /must be/);

const listing = (tags: string[]) => `⛅️ wrangler banner\n${JSON.stringify([{ name: "bugspray-repro-old", tags: [sha] }, { name: "bugspray-repro", tags }])}\n`;
assert.deepEqual(listedTags(listing([sha, otherSha])), [sha, otherSha]);
assert.deepEqual(listedTags("[]"), []);
assert.deepEqual(listedTags(JSON.stringify([{ name: "bugspray-repro-old", tags: [sha] }])), []);
assert.throws(() => listedTags("no json here"), /JSON image list/);

// Publish flow is exercised with a fake runner; the self-check never invokes Docker or Wrangler.
const publish = (listings: string[][]) => {
  const calls: Array<{ command: string; args: string[]; input?: string }> = [];
  const run: ImageCommandRunner = (command, args, options = {}) => {
    calls.push({ command, args, input: options.input });
    if (args.includes("list")) {
      assert.deepEqual(args.slice(-2), ["--filter", `^${account}/bugspray-repro$`]);
      return listing(listings.shift() ?? []);
    }
    return "";
  };
  return { calls, result: () => publishReleaseImage(account, sha, run, () => "FROM scratch\n") };
};
const cached = publish([[sha]]);
assert.equal(cached.result(), ref);
assert.equal(cached.calls.length, 1);
const fresh = publish([[otherSha], [otherSha, sha]]);
assert.equal(fresh.result(), ref);
assert.deepEqual(fresh.calls.map(({ command, args }) => `${command} ${args.slice(0, 4).join(" ")}`), [
  "pnpm exec wrangler containers images", "docker build --load -t bugspray-repro:" + sha, "pnpm exec wrangler containers push", "pnpm exec wrangler containers images"
]);
assert.deepEqual(fresh.calls[1]?.args, ["build", "--load", "-t", `bugspray-repro:${sha}`, "--platform", "linux/amd64", "--provenance=false", "-f", "-", "."]);
assert.equal(fresh.calls[1]?.input, "FROM scratch\n");
assert.deepEqual(fresh.calls[2]?.args, ["exec", "wrangler", "containers", "push", `bugspray-repro:${sha}`]);
assert.throws(() => publish([[], []]).result(), /registry does not list it/);

// Renderer: tenant.ts config honors BUGSPRAY_CONTAINER_IMAGE and fails closed on any mismatch.
const root = path.resolve(import.meta.dirname, "..");
const operations = mkdtempSync(path.join(tmpdir(), "bugspray-release-image-"));
const id = `image-check-${randomUUID().slice(0, 8)}`;
const generated = path.join(root, ".wrangler", "tenants", `${id}.json`);
const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();
const render = (image?: string) => {
  const env: NodeJS.ProcessEnv = { ...process.env, BUGSPRAY_OPERATIONS_DIR: operations };
  if (image === undefined) delete env.BUGSPRAY_CONTAINER_IMAGE;
  else env.BUGSPRAY_CONTAINER_IMAGE = image;
  return spawnSync("pnpm", ["exec", "tsx", "scripts/tenant.ts", "config", "--", id], { cwd: root, encoding: "utf8", env });
};
const renderedImage = () => (JSON.parse(readFileSync(generated, "utf8")) as { containers: Array<{ image: string }> }).containers[0]?.image;
try {
  mkdirSync(path.join(operations, "tenants"));
  const { publicKey } = await generateKeyPair("ES256", { extractable: true });
  const publicJwk = JSON.stringify({ ...await exportJWK(publicKey), alg: "ES256", use: "sig" });
  writeFileSync(path.join(operations, "tenants", `${id}.json`), JSON.stringify(syntheticTenantManifest(id, publicJwk, "77777777-7777-4777-8777-777777777777")));
  let result = render();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(renderedImage(), "../../Dockerfile.repro");
  const headRef = containerImageReference(account, head);
  result = render(headRef);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim().split("\n").at(-1), generated);
  assert.equal(renderedImage(), headRef);
  for (const [image, error] of [
    [containerImageReference(otherAccount, head), /another Cloudflare account/],
    [containerImageReference(account, head === otherSha ? sha : otherSha), /does not match the release commit/],
    [`registry.cloudflare.com/${account}/bugspray-repro:latest`, /must be registry\.cloudflare\.com/],
    ["", /must be registry\.cloudflare\.com/]
  ] as const) {
    rmSync(generated, { force: true });
    result = render(image);
    assert.notEqual(result.status, 0, image);
    assert.match(result.stderr, error);
    assert.throws(() => readFileSync(generated), /ENOENT/, "a rejected image must not leave a rendered config");
  }
  console.log("Release image self-check passed.");
} finally {
  rmSync(operations, { recursive: true, force: true });
  rmSync(generated, { force: true });
}

// Batch plans must never publish a missing tag.
const lookup = (tags: string[]): ImageCommandRunner => (command, args) => {
  assert.equal(command, "pnpm");
  assert.ok(args.includes("list"));
  return listing(tags);
};
assert.equal(publishReleaseImage(account, sha, lookup([sha])), ref);
assert.throws(() => publishReleaseImage(account, sha, lookup([otherSha])), /Missing runner image/);
