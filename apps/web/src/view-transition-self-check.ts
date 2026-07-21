import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const appSource = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
const cssSource = readFileSync(new URL("./index.css", import.meta.url), "utf8");

assert.match(appSource, /classList\.add\("theater-transition"\)/);
assert.match(appSource, /classList\.remove\("theater-transition"\)/);
assert.match(cssSource, /html\.theater-transition main,?\s*\{\s*view-transition-name:\s*none;/);

console.log("view transition self-check passed");
