import assert from "node:assert/strict";
import { findingMetadataCollapse, findingMetadataFits, firstWrappedControlSlot } from "./finding-header-layout.js";

assert.equal(findingMetadataFits(500, 500, 45, 45), true);
assert.equal(findingMetadataFits(500, 501, 45, 45), false);
assert.equal(findingMetadataFits(500, 500, 45, 90), false);
assert.equal(firstWrappedControlSlot(0, [{ left: 700, top: 0 }]), null);
assert.deepEqual(firstWrappedControlSlot(0, [
  { left: 700, top: 0 },
  { left: 820, top: 40 },
  { left: 620, top: 40 },
  { left: 900, top: 80 }
]), { left: 620, top: 40 });
assert.equal(findingMetadataCollapse(48, 108, 80), 28);
assert.equal(findingMetadataCollapse(48, 133, 80), 48);
console.log("finding header layout self-check passed");
