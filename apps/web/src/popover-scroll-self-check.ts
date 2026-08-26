import assert from "node:assert/strict";
import { dismissPopoversOnScroll } from "./popover-scroll.js";

let scrollListener: EventListener | null = null;
const scrollTarget = {
  addEventListener(type: string, listener: EventListener, options?: boolean | AddEventListenerOptions) {
    assert.equal(type, "scroll");
    assert.equal(options, true);
    scrollListener = listener;
  },
  removeEventListener(type: string, listener: EventListener, options?: boolean | EventListenerOptions) {
    assert.equal(type, "scroll");
    assert.equal(listener, scrollListener);
    assert.equal(options, true);
    scrollListener = null;
  }
};
let hiddenPopovers = 0;
const popoverContent = new EventTarget();
const cleanup = dismissPopoversOnScroll(scrollTarget, () => [
  {
    contains: (target) => target === popoverContent,
    hidePopover: () => { hiddenPopovers += 1; }
  }
]);

assert.ok(scrollListener, "scroll dismissal should register a capture listener");
const internalScroll = new Event("scroll");
Object.defineProperty(internalScroll, "target", { value: popoverContent });
(scrollListener as EventListener)(internalScroll);
assert.equal(hiddenPopovers, 0, "scrolling inside a popover should keep it open");

(scrollListener as EventListener)(new Event("scroll"));
assert.equal(hiddenPopovers, 1, "scrolling the page should close the open popover");

cleanup();
assert.equal(scrollListener, null, "cleanup should remove the scroll listener");

let hiddenPopoverGroup = 0;
const cleanupGroup = dismissPopoversOnScroll(scrollTarget, () => [
  { contains: () => false, hidePopover: () => { hiddenPopoverGroup += 1; } },
  { contains: () => false, hidePopover: () => { hiddenPopoverGroup += 1; } }
]);
(scrollListener as EventListener)(new Event("scroll"));
assert.equal(hiddenPopoverGroup, 2, "scrolling the page should close every open popover");
cleanupGroup();

console.log("popover scroll self-check passed");
