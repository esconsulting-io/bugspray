import assert from "node:assert/strict";
import { findingMetadataFits } from "./finding-header-layout.js";

assert.equal(findingMetadataFits(500, 500, 45, 45), true);
assert.equal(findingMetadataFits(500, 501, 45, 45), false);
assert.equal(findingMetadataFits(500, 500, 45, 90), false);
console.log("finding header layout self-check passed");
