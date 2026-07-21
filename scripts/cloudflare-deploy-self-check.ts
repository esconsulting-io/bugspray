import assert from "node:assert/strict";
import path from "node:path";
import {
  classifyRolloutStatus,
  containerApplicationName,
  deployArguments,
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
assert.match(wranglerConfigPath([]), /wrangler\.jsonc$/);
assert.throws(() => wranglerConfigPath(["--config"]), /requires a Wrangler config path/);

console.log("Cloudflare deploy self-check passed");
