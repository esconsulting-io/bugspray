import assert from "node:assert/strict";
import { applyWhileActive, createActionGate } from "./request-guards.js";

const applied: string[] = [];
const oldController = new AbortController();
const currentController = new AbortController();
let resolveOld!: (value: string) => void;
let resolveCurrent!: (value: string) => void;
const oldRequest = new Promise<string>((resolve) => { resolveOld = resolve; })
  .then((value) => applyWhileActive(oldController.signal, () => applied.push(value)));
const currentRequest = new Promise<string>((resolve) => { resolveCurrent = resolve; })
  .then((value) => applyWhileActive(currentController.signal, () => applied.push(value)));

oldController.abort();
resolveCurrent("current");
resolveOld("stale");
await Promise.all([oldRequest, currentRequest]);
assert.deepEqual(applied, ["current"]);

const gate = createActionGate();
assert.equal(gate.start(), true);
assert.equal(gate.start(), false);
gate.finish();
assert.equal(gate.start(), true);

console.log("request guards self-check passed");
