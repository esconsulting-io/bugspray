import { strict as assert } from "node:assert";
import { escapeLikePattern } from "./utils.js";

assert.equal(escapeLikePattern("100%_done\\ok"), "100\\%\\_done\\\\ok");

console.log("self-check passed");
