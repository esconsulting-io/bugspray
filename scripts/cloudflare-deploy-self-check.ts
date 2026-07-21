import assert from "node:assert/strict";
import { classifyRolloutStatus, containerApplicationName } from "./cloudflare-deploy.js";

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

console.log("Cloudflare deploy self-check passed");
