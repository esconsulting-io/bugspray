import assert from "node:assert/strict";
import { createIssueInPopup, openExistingIssue } from "./issue-popup.js";

const opened: unknown[][] = [];
const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
Object.defineProperty(globalThis, "window", { configurable: true, value: { open: (...args: unknown[]) => opened.push(args) } });
function popup() {
  const state = { opener: {}, location: { href: "about:blank" }, closed: false, close() { this.closed = true; } };
  return { state, window: state as unknown as Window };
}
function pendingIssue() {
  let resolve!: (value: { issue: { url: string } }) => void;
  const promise = new Promise<{ issue: { url: string } }>((done) => { resolve = done; });
  return { promise, resolve };
}
try {
  assert.equal(openExistingIssue(null), false);
  assert.equal(openExistingIssue("https://example.invalid/existing"), true);
  assert.deepEqual(opened.pop(), ["https://example.invalid/existing", "_blank", "noopener"]);

  const first = popup();
  const second = popup();
  const firstIssue = pendingIssue();
  const secondIssue = pendingIssue();
  const reloaded: string[] = [];
  const requests = [
    createIssueInPopup(first.window, () => firstIssue.promise, async () => {
      assert.equal(first.state.opener, null, "detach opener before reloading");
      reloaded.push(first.state.location.href);
    }),
    createIssueInPopup(second.window, () => secondIssue.promise, async () => { reloaded.push(second.state.location.href); })
  ];
  secondIssue.resolve({ issue: { url: "https://example.invalid/second" } });
  await requests[1];
  assert.equal(first.state.location.href, "about:blank", "overlapping requests keep their own popup");
  firstIssue.resolve({ issue: { url: "https://example.invalid/first" } });
  await requests[0];
  assert.deepEqual(reloaded, ["https://example.invalid/second", "https://example.invalid/first"]);

  for (const stage of ["create", "reload"]) {
    const target = popup();
    const failure = new Error(stage);
    await assert.rejects(createIssueInPopup(target.window, async () => {
      if (stage === "create") throw failure;
      return { issue: { url: "https://example.invalid/new" } };
    }, async () => { throw failure; }), (error) => error === failure);
    assert.equal(target.state.closed, true, `${stage} failure closes the popup`);
  }
  await createIssueInPopup(null, async () => ({ issue: { url: "https://example.invalid/fallback" } }), async () => {});
  assert.deepEqual(opened.pop(), ["https://example.invalid/fallback", "_blank", "noopener"]);
} finally {
  if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
  else Reflect.deleteProperty(globalThis, "window");
}
console.log("issue popup self-check passed");
