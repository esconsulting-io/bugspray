import assert from "node:assert/strict";
import path from "node:path";
import {
  classifyRolloutStatus,
  cloudflare,
  containerApplicationName,
  deployArguments,
  waitForRollout,
  wranglerConfigPath
} from "./cloudflare-deploy.js";

assert.equal(containerApplicationName({
  account_id: "account",
  name: "bugspray",
  containers: [{ class_name: "BugsprayContainer" }]
}), "bugspray-bugspraycontainer");
assert.equal(containerApplicationName({
  account_id: "account",
  name: "bugspray",
  containers: [{ class_name: "BugsprayContainer", name: "custom-runner" }]
}), "custom-runner");
assert.equal(classifyRolloutStatus("pending"), "wait");
assert.equal(classifyRolloutStatus("progressing"), "wait");
assert.equal(classifyRolloutStatus("completed"), "success");
assert.equal(classifyRolloutStatus("replaced"), "success");
assert.equal(classifyRolloutStatus("reverted"), "failure");
assert.throws(() => classifyRolloutStatus("unknown"), /unknown container rollout status/);
assert.deepEqual(deployArguments(["--", "--config", "tenant.json"]), ["--config", "tenant.json"]);
assert.equal(wranglerConfigPath(["--config", "tenant.json"]), path.resolve("tenant.json"));
assert.throws(() => wranglerConfigPath([]), /explicit --config/);
assert.throws(() => wranglerConfigPath(["--config"]), /requires a Wrangler config path/);

const originalFetch = globalThis.fetch;
try {
  let requestedUrl = "";
  globalThis.fetch = async (input) => {
    requestedUrl = String(input);
    return Response.json({ success: true, result: [
      { id: "other", status: "reverted" },
      { id: "rollout", status: "completed" }
    ] });
  };
  await waitForRollout("account", "application", "rollout", "token");
  assert.equal(requestedUrl, "https://api.cloudflare.com/client/v4/accounts/account/containers/applications/application/rollouts");

  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    if (requests === 1) throw new TypeError("fetch failed");
    return Response.json({ success: true, result: ["recovered"] });
  };
  assert.deepEqual(await cloudflare<string[]>("https://api.example.test", "token", 0), ["recovered"]);
  assert.equal(requests, 2);

  requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return requests === 1
      ? Response.json({ success: false }, { status: 503 })
      : Response.json({ success: true, result: ["recovered"] });
  };
  assert.deepEqual(await cloudflare<string[]>("https://api.example.test", "token", 0), ["recovered"]);
  assert.equal(requests, 2);

  requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return Response.json({ success: false, errors: [{ message: "Unauthorized" }] }, { status: 401 });
  };
  await assert.rejects(cloudflare("https://api.example.test", "token", 0), /Unauthorized/);
  assert.equal(requests, 1);
} finally {
  globalThis.fetch = originalFetch;
}

console.log("Cloudflare deploy self-check passed");
