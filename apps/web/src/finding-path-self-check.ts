import assert from "node:assert/strict";
import { canonicalFindingPath } from "@shared/findings";

assert.equal(canonicalFindingPath("/findings/finding_ee403", 247), "/findings/247");
assert.equal(canonicalFindingPath("/findings/247", 247), null);

console.log("finding path self-check passed");
