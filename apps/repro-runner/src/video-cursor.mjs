import { test } from "@playwright/test";
import { writeFileSync } from "node:fs";

const installVideoCursor = () => {
  const mount = () => {
    if (!document.documentElement || document.querySelector("[data-bugspray-video-cursor]")) return;

    const host = document.createElement("div");
    host.dataset.bugsprayVideoCursor = "";
    host.popover = "manual";
    host.style.cssText = "position:fixed;inset:0;margin:0;border:0;padding:0;background:transparent;overflow:visible;pointer-events:none;z-index:2147483647";
    const focusStyle = document.createElement("style");
    focusStyle.textContent = `
      [data-bugspray-video-hidden-focus] {
        border-color: color-mix(in srgb, currentColor 25%, transparent) !important;
        box-shadow: none !important;
        caret-color: transparent !important;
        outline: none !important;
      }
      [data-bugspray-video-hidden-focus]::selection { background: transparent !important; color: inherit !important; }
    `;
    document.documentElement.appendChild(focusStyle);
    const shadow = host.attachShadow({ mode: "closed" });
    shadow.innerHTML = `<style>
      .cursor {
        position: fixed;
        left: 50vw;
        top: 50vh;
        width: 40px;
        height: 49px;
        opacity: .5;
        transition: left 720ms cubic-bezier(.22,.8,.32,1), top 720ms cubic-bezier(.22,.8,.32,1), opacity 160ms ease;
        filter: drop-shadow(0 2px 2px rgb(0 0 0 / .45));
        will-change: left, top;
        z-index: 2;
      }
      .cursor.active { opacity: 1; }
      .click-ripple {
        position: fixed;
        box-sizing: border-box;
        width: 24px;
        height: 24px;
        border: 4px solid #ef4444;
        border-radius: 50%;
        opacity: 0;
        transform: translate(-50%, -50%);
        z-index: 1;
      }
      .typing-overlay { position: fixed; box-sizing: border-box; overflow: hidden; pointer-events: none; z-index: 0; }
      .click-ripple.active { animation: click-ripple 600ms ease-out; }
      @keyframes click-ripple {
        from { width: 24px; height: 24px; opacity: 1; }
        70% { opacity: .85; }
        to { width: 88px; height: 88px; opacity: 0; }
      }
      svg { display: block; width: 100%; height: 100%; overflow: visible; }
    </style>
    <div class="cursor" aria-hidden="true">
      <svg viewBox="0 0 24 24">
        <path d="M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z"
          fill="white" stroke="black" stroke-width="2.5" stroke-linejoin="round" />
      </svg>
    </div>
    <div class="click-ripple" aria-hidden="true"></div>`;
    document.documentElement.appendChild(host);
    const promoteCursor = () => {
      if (host.matches(":popover-open")) host.hidePopover();
      host.showPopover();
    };
    promoteCursor();
    new MutationObserver(promoteCursor).observe(document, {
      subtree: true,
      attributes: true,
      attributeFilter: ["open"]
    });
    document.addEventListener("toggle", (event) => {
      if (event.target !== host && event.newState === "open") promoteCursor();
    }, { capture: true });

    const cursor = shadow.querySelector(".cursor");
    const ripple = shadow.querySelector(".click-ripple");
    ripple.dataset.bugsprayVideoRipple = "";
    let rippleFinished = Promise.resolve();
    let scrollFinished = Promise.resolve();
    let typingFinished = Promise.resolve();
    let stopTyping = () => {};
    let visualActions = Promise.resolve();
    let guardedFocusTarget;
    let hiddenFocusTarget;
    let cursorX = innerWidth / 2;
    let cursorY = innerHeight / 2;
    let idleTimer;
    let scrollTimer;
    let finishScroll;
    const queueVisualAction = (action, pauseBefore = 0, pauseAfter = 0) => {
      const waitForTyping = typingFinished;
      visualActions = visualActions.then(() => Promise.all([waitForTyping, scrollFinished])).then(() => {
        if (pauseBefore) return new Promise((resolve) => setTimeout(resolve, pauseBefore)).then(action);
        action();
      }).then(() => {
        if (pauseAfter) return new Promise((resolve) => setTimeout(resolve, pauseAfter));
      });
    };
    const activateCursor = () => {
      cursor.classList.add("active");
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => cursor.classList.remove("active"), 2500);
    };
    const sharesFocus = (target, focused) => target === focused || target.contains(focused) || focused.contains(target);
    const cursorIsOver = (target) => {
      const rect = target.getBoundingClientRect();
      return cursorX >= rect.left && cursorX <= rect.right && cursorY >= rect.top && cursorY <= rect.bottom;
    };
    const hideFocusVisual = (target) => {
      if (hiddenFocusTarget && hiddenFocusTarget !== target) delete hiddenFocusTarget.dataset.bugsprayVideoHiddenFocus;
      hiddenFocusTarget = target;
      target.dataset.bugsprayVideoHiddenFocus = "";
    };
    const revealFocusVisual = (target) => {
      if (!hiddenFocusTarget || target && !sharesFocus(target, hiddenFocusTarget)) return;
      delete hiddenFocusTarget.dataset.bugsprayVideoHiddenFocus;
      hiddenFocusTarget = undefined;
    };
    const guardFocusAt = (x, y) => {
      const target = document.elementsFromPoint(x, y).find((element) => !element.tagName.startsWith("X-PW-"));
      if (!(target instanceof HTMLElement)) return;
      guardedFocusTarget = target;
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && sharesFocus(target, focused)) {
        hideFocusVisual(focused);
        focused.blur();
      }
      return target;
    };
    const showRipple = (x, y) => {
      activateCursor();
      host.dataset.bugsprayVideoRipple = "active";
      ripple.style.left = x + "px";
      ripple.style.top = y + "px";
      ripple.classList.remove("active");
      void ripple.offsetWidth;
      ripple.classList.add("active");
      rippleFinished = new Promise((resolve) => setTimeout(resolve, 600));
    };
    const showTyping = (target, text) => {
      stopTyping();
      const waitForRipple = rippleFinished;
      const style = getComputedStyle(target);
      const rect = target.getBoundingClientRect();
      const borderLeft = parseFloat(style.borderLeftWidth) || 0;
      const borderTop = parseFloat(style.borderTopWidth) || 0;
      const borderRight = parseFloat(style.borderRightWidth) || 0;
      const borderBottom = parseFloat(style.borderBottomWidth) || 0;
      let background = style.backgroundColor;
      for (let element = target; (background === "transparent" || background === "rgba(0, 0, 0, 0)") && element; element = element.parentElement) {
        background = getComputedStyle(element).backgroundColor;
      }

      const overlay = document.createElement("div");
      overlay.className = "typing-overlay";
      overlay.dataset.bugsprayVideoTyping = "";
      Object.assign(overlay.style, {
        left: rect.left + borderLeft + "px",
        top: rect.top + borderTop + "px",
        width: rect.width - borderLeft - borderRight + "px",
        height: rect.height - borderTop - borderBottom + "px",
        padding: style.padding,
        backgroundColor: background || "white",
        color: style.color,
        font: style.font,
        letterSpacing: style.letterSpacing,
        lineHeight: style.lineHeight,
        textAlign: style.textAlign,
        textIndent: style.textIndent,
        textTransform: style.textTransform,
        direction: style.direction,
        whiteSpace: target instanceof HTMLTextAreaElement || target.isContentEditable ? "pre-wrap" : "pre"
      });
      shadow.appendChild(overlay);

      const characters = Array.from(text);
      let index = 0;
      let frame;
      let startTimer;
      let startedAt;
      let finished = false;
      let finishTyping;
      typingFinished = new Promise((resolve) => {
        finishTyping = resolve;
      });
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(startTimer);
        cancelAnimationFrame(frame);
        overlay.remove();
        finishTyping();
      };
      const typeNext = (now) => {
        const nextIndex = Math.min(characters.length, Math.max(1, Math.ceil(characters.length * (now - startedAt) / 1000)));
        if (nextIndex !== index) {
          index = nextIndex;
          overlay.textContent = characters.slice(0, index).join("");
          overlay.scrollLeft = overlay.scrollWidth;
          overlay.scrollTop = overlay.scrollHeight;
        }
        if (index === characters.length) finish();
        else frame = requestAnimationFrame(typeNext);
      };
      stopTyping = finish;
      void waitForRipple.then(() => {
        if (finished) return;
        startTimer = setTimeout(() => {
          if (finished) return;
          startedAt = performance.now();
          frame = requestAnimationFrame(typeNext);
        }, 500);
      });
    };
    window.addEventListener("bugspray-video-action-idle", () => {
      clearTimeout(idleTimer);
      cursor.classList.remove("active");
    });
    window.addEventListener("bugspray-video-action-target", (event) => {
      const guardedTarget = guardFocusAt(event.detail.x, event.detail.y);
      queueVisualAction(() => {
        activateCursor();
        cursor.style.left = event.detail.x + "px";
        cursor.style.top = event.detail.y + "px";
      }, event.detail.openingHold || 0, 720);
      queueVisualAction(() => {
        cursorX = event.detail.x;
        cursorY = event.detail.y;
        revealFocusVisual(guardedTarget);
        if (guardedFocusTarget === guardedTarget) guardedFocusTarget = undefined;
      });
    });
    window.addEventListener("bugspray-video-action-click", (event) => {
      queueVisualAction(() => showRipple(event.detail.x, event.detail.y));
    });
    document.addEventListener("mousemove", (event) => {
      queueVisualAction(() => {
        activateCursor();
        cursorX = event.clientX;
        cursorY = event.clientY;
        cursor.style.left = event.clientX + "px";
        cursor.style.top = event.clientY + "px";
      });
    }, { capture: true, passive: true });
    document.addEventListener("click", (event) => {
      queueVisualAction(() => showRipple(event.clientX, event.clientY));
    }, { capture: true, passive: true });
    document.addEventListener("focusin", (event) => {
      const focused = event.target;
      if (!(focused instanceof HTMLElement)) return;
      if (guardedFocusTarget && sharesFocus(guardedFocusTarget, focused)) {
        hideFocusVisual(focused);
        focused.blur();
      } else if (cursorIsOver(focused)) {
        revealFocusVisual(focused);
      } else {
        hideFocusVisual(focused);
      }
    }, { capture: true });
    document.addEventListener("scroll", () => {
      window.dispatchEvent(new CustomEvent("bugspray-video-action-idle"));
      if (!finishScroll) {
        scrollFinished = new Promise((resolve) => {
          finishScroll = resolve;
        });
      }
      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => {
        const finish = finishScroll;
        finishScroll = undefined;
        finish();
      }, 500);
    }, { capture: true, passive: true });
    document.addEventListener("input", (event) => {
      const target = event.target;
      const isTextControl = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLElement && target.isContentEditable;
      if (!isTextControl || typeof event.data !== "string") return;
      window.dispatchEvent(new CustomEvent("bugspray-video-action-idle"));
      if (target instanceof HTMLInputElement && target.type === "password" || Array.from(event.data).length < 2) return;
      const text = "value" in target ? target.value : target.innerText;
      if (text) showTyping(target, text);
    }, { capture: true, passive: true });
  };

  if (document.documentElement) mount();
  else document.addEventListener("DOMContentLoaded", mount, { once: true });
};

test.beforeEach(async ({ context, page }) => {
  await context.addInitScript(installVideoCursor);

  const cdp = await context.newCDPSession(page);
  await cdp.send("DOM.enable");
  let firstAction = true;
  let openingHoldUsed = false;
  let actionPointNodeId;
  let actionHighlightNodeId;
  let actionTitleNodeId;
  const annotationNodeIds = new Set();
  let actionTargetSent = false;
  let fakeClickTimer;
  let videoStartMarked = false;
  let videoFirstActionAt;

  page.once("close", () => {
    if (!videoFirstActionAt || !process.env.QA_REPRO_VIDEO_START_PATH) return;
    writeFileSync(process.env.QA_REPRO_VIDEO_START_PATH, JSON.stringify({
      firstActionAt: videoFirstActionAt,
      videoEndedAt: Date.now()
    }));
  });

  const attributes = (node) => Object.fromEntries(
    Array.from({ length: (node.attributes || []).length / 2 }, (_, index) =>
      [node.attributes[index * 2], node.attributes[index * 2 + 1]])
  );
  const useNormalActionDuration = () => {
    if (!firstAction || !openingHoldUsed) return;
    firstAction = false;
    void page.screencast.showActions({ cursor: "none", duration: 1500 }).catch(() => {});
  };
  const sendActionTarget = async (style = "", center = false) => {
    const pixel = (name) => Number(style.match(new RegExp(`${name}:\\s*(-?[\\d.]+)px`))?.[1]);
    const left = pixel("left");
    const top = pixel("top");
    const x = left + (center ? pixel("width") / 2 : 0);
    const y = top + (center ? pixel("height") / 2 : 0);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (actionTargetSent) return;
    actionTargetSent = true;
    const openingHold = firstAction && !openingHoldUsed ? 900 : 0;
    const { result } = await cdp.send("Runtime.evaluate", {
      expression: `(() => {
        if (document.readyState === "loading" || !document.querySelector("[data-bugspray-video-cursor]")) return 0;
        const target = document.elementsFromPoint(${x}, ${y}).find((element) =>
          !element.closest("[data-bugspray-video-cursor]") && !element.tagName.startsWith("X-PW-")
        );
        const interactive = Boolean(target?.closest('button,a[href],input,textarea,select,[role="button"],[role="link"],[role="menuitem"],[role="textbox"],[contenteditable]:not([contenteditable="false"])'));
        window.dispatchEvent(new CustomEvent("bugspray-video-action-target", { detail: { x: ${x}, y: ${y}, openingHold: interactive ? ${openingHold} : 0 } }));
        return interactive ? 2 : 1;
      })()`
    });
    if (!result.value) {
      actionTargetSent = false;
      return;
    }
    const interactive = result.value === 2;
    openingHoldUsed = openingHoldUsed || interactive && Boolean(openingHold);
    if (interactive && !videoStartMarked && process.env.QA_REPRO_VIDEO_START_PATH) {
      videoStartMarked = true;
      videoFirstActionAt = Date.now();
    }
    return { x, y, interactive };
  };
  const scheduleFakeClick = async ({ x, y }) => {
    if (!actionPointNodeId) return;
    const { attributes: pointAttributes } = await cdp.send("DOM.getAttributes", { nodeId: actionPointNodeId });
    if (!pointAttributes.includes("hidden")) return;
    clearTimeout(fakeClickTimer);
    fakeClickTimer = setTimeout(() => {
      fakeClickTimer = undefined;
      void cdp.send("Runtime.evaluate", {
        expression: `window.dispatchEvent(new CustomEvent("bugspray-video-action-click", { detail: { x: ${x}, y: ${y} } }))`
      }).catch(() => {});
    }, 720);
  };
  const dimForNonPointerAction = async () => {
    if (!actionPointNodeId || actionHighlightNodeId) return;
    const { attributes: pointAttributes } = await cdp.send("DOM.getAttributes", { nodeId: actionPointNodeId });
    if (!pointAttributes.includes("hidden")) return;
    await cdp.send("Runtime.evaluate", {
      expression: 'window.dispatchEvent(new CustomEvent("bugspray-video-action-idle"))'
    });
  };
  const hideAnnotation = async (node) => {
    if (!["X-PW-ACTION-POINT", "X-PW-TITLE", "X-PW-HIGHLIGHT"].includes(node.nodeName)) return;
    annotationNodeIds.add(node.nodeId);
    let style = attributes(node).style || "";
    if (node.nodeName === "X-PW-HIGHLIGHT") {
      actionHighlightNodeId = node.nodeId;
      await new Promise((resolve) => setTimeout(resolve, 0));
      const live = await cdp.send("DOM.getAttributes", { nodeId: node.nodeId }).catch(() => ({ attributes: [] }));
      style = attributes(live).style || "";
    }
    await cdp.send("DOM.setAttributeValue", {
      nodeId: node.nodeId,
      name: "style",
      value: `${style};display:none!important;animation:none!important`
    }).catch(() => {});
    if (node.nodeName === "X-PW-ACTION-POINT") {
      actionPointNodeId = node.nodeId;
      if (!attributes(node).hidden) {
        clearTimeout(fakeClickTimer);
        await sendActionTarget(style).catch(() => {});
      }
    }
    if (node.nodeName === "X-PW-HIGHLIGHT") {
      const target = await sendActionTarget(style, true).catch(() => {});
      if (target) await scheduleFakeClick(target).catch(() => {});
    }
    if (node.nodeName === "X-PW-TITLE") {
      actionTitleNodeId = node.nodeId;
      if (!attributes(node).hidden) {
        await dimForNonPointerAction().catch(() => {});
      }
    }
  };
  const observeNode = (node) => {
    void hideAnnotation(node);
    for (const child of node.children || []) observeNode(child);
    for (const root of node.shadowRoots || []) {
      void cdp.send("DOM.requestChildNodes", { nodeId: root.nodeId, depth: -1, pierce: true });
    }
  };

  cdp.on("DOM.childNodeInserted", ({ node }) => observeNode(node));
  cdp.on("DOM.setChildNodes", ({ nodes }) => nodes.forEach(observeNode));
  cdp.on("DOM.childNodeRemoved", ({ nodeId }) => {
    annotationNodeIds.delete(nodeId);
    if ([actionPointNodeId, actionHighlightNodeId, actionTitleNodeId].includes(nodeId)) {
      actionTargetSent = false;
      useNormalActionDuration();
    }
    if (nodeId === actionHighlightNodeId) {
      actionHighlightNodeId = undefined;
      clearTimeout(fakeClickTimer);
    }
  });
  cdp.on("DOM.attributeModified", ({ nodeId, name, value }) => {
    if (name === "style" && annotationNodeIds.has(nodeId) && !value.includes("display:none!important")) {
      void cdp.send("DOM.setAttributeValue", {
        nodeId,
        name: "style",
        value: `${value};display:none!important;animation:none!important`
      }).catch(() => {});
    }
    if (name === "hidden" && [actionPointNodeId, actionHighlightNodeId, actionTitleNodeId].includes(nodeId)) {
      actionTargetSent = false;
      useNormalActionDuration();
    }
  });
  cdp.on("DOM.attributeRemoved", async ({ nodeId, name }) => {
    if (name !== "hidden") return;
    if (nodeId === actionPointNodeId) {
      clearTimeout(fakeClickTimer);
      const { node } = await cdp.send("DOM.describeNode", { nodeId }).catch(() => ({ node: null }));
      if (node) await sendActionTarget(attributes(node).style).catch(() => {});
    }
    if (nodeId === actionTitleNodeId) {
      await dimForNonPointerAction().catch(() => {});
    }
  });
  const observeDocument = () => {
    annotationNodeIds.clear();
    actionPointNodeId = undefined;
    actionHighlightNodeId = undefined;
    actionTitleNodeId = undefined;
    actionTargetSent = false;
    clearTimeout(fakeClickTimer);
    void cdp.send("DOM.getDocument", { depth: -1, pierce: true }).catch(() => {});
  };
  cdp.on("DOM.documentUpdated", observeDocument);
  observeDocument();
});

test.afterEach(async ({ page }) => {
  if (!page.isClosed()) await new Promise((resolve) => setTimeout(resolve, 1800));
});
