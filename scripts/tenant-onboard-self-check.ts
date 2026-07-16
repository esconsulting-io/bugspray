import assert from "node:assert/strict";
import { missingSecrets, nextDeployCommand, parseOnboardArgs } from "./tenant-onboard.js";

assert.deepEqual(
  parseOnboardArgs(["abccorp", "ABC Corp", "abccorp.bugspray.io"]),
  {
    mode: "prepare",
    id: "abccorp",
    name: "ABC Corp",
    hostname: "abccorp.bugspray.io",
    tier: "production"
  }
);
assert.equal(parseOnboardArgs(["canary", "Bugspray Canary", "canary.bugspray.io", "canary"]).mode, "prepare");
assert.deepEqual(
  parseOnboardArgs(["abccorp", "--deploy", "--backup-dir", "/secure/backups", "--canary", "canary"]),
  {
    mode: "deploy",
    id: "abccorp",
    backupDir: "/secure/backups",
    canaryId: "canary",
    releaseArgs: ["abccorp", "--deploy", "--backup-dir", "/secure/backups", "--canary", "canary"]
  }
);
assert.throws(() => parseOnboardArgs(["abccorp", "--deploy"]), /--backup-dir/);
assert.throws(
  () => parseOnboardArgs(["abccorp", "--deploy", "--backup-dir", "/secure/backups", "--unknown"]),
  /Unknown/
);
assert.throws(() => parseOnboardArgs(["abccorp", "ABC Corp"]), /tenant:onboard/);
assert.throws(
  () => parseOnboardArgs(["abccorp", "ABC Corp", "abccorp.bugspray.io", "staging"]),
  /canary or production/
);
assert.deepEqual(
  missingSecrets(["BUGSPRAY_DATA_KEY", "QA_SUITE_TOKEN"], new Set(["QA_SUITE_TOKEN"])),
  ["BUGSPRAY_DATA_KEY"]
);
assert.equal(
  nextDeployCommand("abccorp", "production"),
  "pnpm tenant:onboard -- abccorp --deploy --backup-dir /secure/bugspray-backups --canary canary"
);
assert.equal(
  nextDeployCommand("canary", "canary"),
  "pnpm tenant:onboard -- canary --deploy --backup-dir /secure/bugspray-backups"
);

console.log("tenant onboard self-check passed");
