import assert from "node:assert/strict";
import { theaterPanelTransform } from "./App.js";

assert.equal(
  theaterPanelTransform(
    { left: 20, top: 30, width: 800, height: 450 } as DOMRect,
    { left: 320, top: 100, width: 400, height: 225 } as DOMRect
  ),
  "translate(-300px, -70px) scale(2, 2)"
);

console.log("view transition self-check passed");
