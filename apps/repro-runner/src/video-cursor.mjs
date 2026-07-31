import { test } from "@playwright/test";
import { writeFileSync } from "node:fs";

const CDP_ATTRIBUTE_PAIR_SIZE = 2;
const CDP_ATTRIBUTE_VALUE_OFFSET = 1;
const FIRST_CAPTURE_GROUP_INDEX = 1;
const NEXT_TASK_DELAY_MS = 0;
const NATIVE_ANNOTATION_OVERLAY_HTML = "<span></span>";
const NATIVE_ANNOTATION_MASK_CSS = "x-pw-title,x-pw-highlight,x-pw-action-point,x-pw-action-cursor{display:none!important}";
const SMOOTH_SCROLL_ACTIONS = ["check", "click", "dblclick", "hover", "setChecked", "tap", "uncheck"];
const NON_VISUAL_KEYS = {
  Escape: "Esc",
  Enter: "↵ Enter",
  Tab: "⇥ Tab",
  Space: "␣ Space",
  " ": "␣ Space",
  ArrowUp: "↑ Arrow Up",
  ArrowDown: "↓ Arrow Down",
  ArrowLeft: "← Arrow Left",
  ArrowRight: "→ Arrow Right"
};
const SHORTCUT_MODIFIER_NAMES = {
  Alt: "Alt",
  Control: "Ctrl",
  ControlOrMeta: "Ctrl/Cmd",
  Meta: "Cmd",
  Shift: "Shift"
};
const EVIDENCE_FOCUS_PATCH = Symbol("bugsprayEvidenceFocus");
const NON_VISUAL_PRESS_PATCH = Symbol("bugsprayNonVisualPress");
const SMOOTH_SCROLL_PATCH = Symbol("bugspraySmoothScroll");
const CLEANUP_STEP_TITLE = "Cleanup";
const USE_NATIVE_VIDEO = process.env.QA_REPRO_USE_NATIVE_VIDEO === "1";
const NATIVE_ANNOTATION_MASK_STATES = new WeakMap();
let activeVideoState;
const VIDEO_CURSOR_CONFIG = {
  centerDivisor: 2,
  fullSize: "100%",
  browser: {
    fullscreenSettleDurationMs: 3500
  },
  overlay: { zIndex: 2147483647, focusBorderMix: "25%" },
  cursor: {
    initialLeft: "50vw",
    initialTop: "50vh",
    widthPx: 40,
    heightPx: 49,
    inactiveOpacity: 0.5,
    activeOpacity: 1,
    fadeDurationMs: 160,
    glideDurationMs: 1200,
    glideEasing: "cubic-bezier(.22,.8,.32,1)",
    idleDelayMs: 2500,
    shadow: "drop-shadow(0 2px 2px rgb(0 0 0 / .45))",
    layer: 2,
    strokeWidth: 2.1,
    svgViewBox: "0 0 24 24",
    svgPath: "M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z"
  },
  ripple: {
    startSizePx: 24,
    endSizePx: 88,
    borderWidthPx: 4,
    durationMs: 600,
    midpoint: "70%",
    midpointOpacity: 0.85,
    borderRadius: "50%",
    hiddenOpacity: 0,
    visibleOpacity: 1,
    layer: 1
  },
  typing: {
    durationMs: 2000,
    startDelayMs: 500,
    endDelayMs: 500,
    pastedTextMinimumCharacters: 2,
    minimumVisibleCharacters: 1,
    layer: 0
  },
  evidence: {
    viewportFill: 0.6,
    paddingRatio: 0.25,
    minimumPaddingPx: 32,
    maximumPaddingPx: 160,
    minimumZoom: 1,
    maximumZoom: 3,
    fadeInDurationMs: 450,
    fadeOutDurationMs: 900,
    rasterSettleDurationMs: 200,
    transitionDurationMs: 1200,
    transitionEasing: "ease-in-out",
    borderWidthPx: 2,
    borderRadiusPx: 12,
    largeRegionAreaRatio: 0.35,
    fill: "rgb(250 204 21 / .2)",
    largeRegionFill: "rgb(250 204 21 / .06)",
    border: "#facc15",
    shadow: "0 0 0 1px rgb(15 23 42 / .75), 0 0 28px rgb(250 204 21 / .65)",
    screenshotQuality: 90
  },
  captionDurationMs: 900,
  focus: { syntheticClickDelayMs: NEXT_TASK_DELAY_MS },
  scrollSettleDelayMs: 500,
  openingHoldDurationMs: 900,
  finalHoldDurationMs: 3000
};

const smoothScrollIntoView = (target) => target.evaluate(async (element, settleDelayMs) => {
  await element.ownerDocument.querySelector("[data-bugspray-video-cursor]")?.bugsprayVideoActionsFinished?.();
  const rect = element.getBoundingClientRect();
  const view = element.ownerDocument.defaultView;
  if (!view || rect.top >= 0 && rect.left >= 0 && rect.bottom <= view.innerHeight && rect.right <= view.innerWidth) return;

  return new Promise((resolve) => {
    let settleTimer;
    const finish = () => {
      clearTimeout(settleTimer);
      element.ownerDocument.removeEventListener("scroll", onScroll, true);
      resolve();
    };
    const onScroll = () => {
      clearTimeout(settleTimer);
      settleTimer = setTimeout(finish, settleDelayMs);
    };
    element.ownerDocument.addEventListener("scroll", onScroll, { capture: true, passive: true });
    element.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
    settleTimer = setTimeout(finish, settleDelayMs);
  });
}, VIDEO_CURSOR_CONFIG.scrollSettleDelayMs);

const installSmoothScrollActions = async (page) => {
  const patch = (prototype, targetForAction, pageForAction) => {
    if (prototype[SMOOTH_SCROLL_PATCH]) return;
    Object.defineProperty(prototype, SMOOTH_SCROLL_PATCH, { value: true });
    for (const method of SMOOTH_SCROLL_ACTIONS) {
      const action = prototype[method];
      if (typeof action !== "function") continue;
      prototype[method] = async function(...args) {
        try {
          const target = targetForAction(this, args);
          if (typeof target.count === "function" && await target.count() === 0) return action.apply(this, args);
          const state = NATIVE_ANNOTATION_MASK_STATES.get(await pageForAction(this));
          if (state?.beforePointerAction) await state.beforePointerAction(target);
          else await smoothScrollIntoView(target);
        } catch {
          // Styling must never change whether the underlying Playwright action runs.
        }
        return action.apply(this, args);
      };
    }
  };

  patch(
    Object.getPrototypeOf(page.mainFrame()),
    (frame, [selector]) => frame.locator(selector).first(),
    (frame) => frame.page()
  );
  const rootHandle = await page.locator("html").elementHandle();
  if (!rootHandle) return;
  patch(
    Object.getPrototypeOf(rootHandle),
    (handle) => handle,
    async (handle) => (await handle.ownerFrame())?.page()
  );
  await rootHandle.dispose();
};

const installNonVisualPressCaptions = async (page) => {
  const captionForKey = (key) => {
    if (typeof key !== "string") return;
    if (NON_VISUAL_KEYS[key]) return `⌨ ${NON_VISUAL_KEYS[key]}`;
    const shortcut = key.match(/^((?:(?:Alt|Control|ControlOrMeta|Meta|Shift)\+)+)(.+)$/);
    if (!shortcut) return;
    const modifiers = shortcut[1].slice(0, -1).split("+");
    const commandShortcut = modifiers.some((modifier) => modifier !== "Shift");
    if (!commandShortcut && !NON_VISUAL_KEYS[shortcut[2]]) return;
    return `⌨ ${[...modifiers.map((modifier) => SHORTCUT_MODIFIER_NAMES[modifier]), NON_VISUAL_KEYS[shortcut[2]] || shortcut[2]].join("+")}`;
  };
  const patch = (owner, keyIndex, pageForAction) => {
    if (owner[NON_VISUAL_PRESS_PATCH] || typeof owner.press !== "function") return;
    Object.defineProperty(owner, NON_VISUAL_PRESS_PATCH, { value: true });
    const press = owner.press;
    owner.press = async function(...args) {
      const caption = captionForKey(args[keyIndex]);
      if (caption) {
        try {
          const state = NATIVE_ANNOTATION_MASK_STATES.get(await pageForAction(this));
          await state?.showCaption(caption);
        } catch {
          // Styling must never change whether the underlying Playwright action runs.
        }
      }
      return press.apply(this, args);
    };
  };

  patch(page.keyboard, 0, () => page);
  patch(Object.getPrototypeOf(page.mainFrame()), 1, (frame) => frame.page());
  const rootHandle = await page.locator("html").elementHandle();
  if (!rootHandle) return;
  patch(
    Object.getPrototypeOf(rootHandle),
    0,
    async (handle) => (await handle.ownerFrame())?.page()
  );
  await rootHandle.dispose();
};

const installEvidenceFocus = (page) => {
  const prototype = Object.getPrototypeOf(page.locator("html"));
  if (prototype[EVIDENCE_FOCUS_PATCH] || typeof prototype.highlight !== "function") return;
  Object.defineProperty(prototype, EVIDENCE_FOCUS_PATCH, { value: true });
  const highlight = prototype.highlight;
  prototype.highlight = async function(...args) {
    const state = NATIVE_ANNOTATION_MASK_STATES.get(this.page());
    if (!state?.focusEvidence) return highlight.apply(this, args);
    try {
      await state.focusEvidence(this);
    } catch {
      // Recording decoration must never change the repro outcome.
    }
    const dispose = async () => {
      try {
        await state.clearEvidence?.();
      } catch {
        // Recording decoration must never change the repro outcome.
      }
    };
    return { dispose, [Symbol.asyncDispose]: dispose };
  };
};

const installVideoCursor = (config) => {
  const mount = () => {
    if (!document.documentElement || document.querySelector("[data-bugspray-video-cursor]")) return;

    const host = document.createElement("div");
    host.dataset.bugsprayVideoCursor = "";
    host.popover = "manual";
    host.style.cssText = `position:fixed;inset:0;margin:0;border:0;padding:0;background:transparent;overflow:visible;pointer-events:none;z-index:${config.overlay.zIndex}`;
    const focusStyle = document.createElement("style");
    focusStyle.textContent = `
      [data-bugspray-video-hidden-focus] {
        border-color: color-mix(in srgb, currentColor ${config.overlay.focusBorderMix}, transparent) !important;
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
        left: 0;
        top: 0;
        width: ${config.cursor.widthPx}px;
        height: ${config.cursor.heightPx}px;
        opacity: ${config.cursor.inactiveOpacity};
        transform: translate3d(${config.cursor.initialLeft}, ${config.cursor.initialTop}, 0);
        transition: transform ${config.cursor.glideDurationMs}ms ${config.cursor.glideEasing}, opacity ${config.cursor.fadeDurationMs}ms ease;
        filter: ${config.cursor.shadow};
        will-change: transform, opacity;
        z-index: ${config.cursor.layer};
      }
      .cursor.active { opacity: ${config.cursor.activeOpacity}; }
      .click-ripple {
        position: fixed;
        box-sizing: border-box;
        width: ${config.ripple.endSizePx}px;
        height: ${config.ripple.endSizePx}px;
        border: ${config.ripple.borderWidthPx}px solid #ef4444;
        border-radius: ${config.ripple.borderRadius};
        opacity: ${config.ripple.hiddenOpacity};
        transform: translate(-50%, -50%) scale(${config.ripple.startSizePx / config.ripple.endSizePx});
        will-change: transform, opacity;
        z-index: ${config.ripple.layer};
      }
      .typing-overlay { position: fixed; box-sizing: border-box; overflow: hidden; pointer-events: none; z-index: ${config.typing.layer}; }
      .evidence-focus {
        position: fixed;
        inset: 0;
        overflow: hidden;
        pointer-events: none;
        z-index: 0;
      }
      .evidence-scene {
        position: absolute;
        inset: 0;
        transform: translate3d(0, 0, 0) scale(1);
        transform-origin: 0 0;
        transition: transform ${config.evidence.transitionDurationMs}ms ${config.evidence.transitionEasing};
        will-change: transform;
      }
      .evidence-scene img { display: block; width: 100vw; height: 100vh; }
      .evidence-ring {
        --evidence-fade-duration: ${config.evidence.fadeOutDurationMs}ms;
        position: fixed;
        box-sizing: border-box;
        border: ${config.evidence.borderWidthPx}px solid ${config.evidence.border};
        border-radius: ${config.evidence.borderRadiusPx}px;
        opacity: 0;
        transition:
          left ${config.evidence.transitionDurationMs}ms ${config.evidence.transitionEasing},
          top ${config.evidence.transitionDurationMs}ms ${config.evidence.transitionEasing},
          width ${config.evidence.transitionDurationMs}ms ${config.evidence.transitionEasing},
          height ${config.evidence.transitionDurationMs}ms ${config.evidence.transitionEasing},
          opacity var(--evidence-fade-duration) ease-out;
        will-change: left, top, width, height, opacity;
      }
      .evidence-focus.active .evidence-ring {
        --evidence-fade-duration: ${config.evidence.fadeInDurationMs}ms;
        opacity: 1;
      }
      .evidence-ring.pulse { animation: evidence-pulse ${config.ripple.durationMs}ms ease-out; }
      .action-caption {
        position: fixed;
        left: 50%;
        top: 28px;
        padding: 10px 16px;
        border-radius: 999px;
        background: rgb(15 23 42 / .9);
        color: white;
        font: bold 18px/1.2 system-ui, sans-serif;
        letter-spacing: .01em;
        opacity: 0;
        transform: translate(-50%, -8px);
        transition: opacity 120ms ease, transform 120ms ease;
        z-index: 3;
      }
      .action-caption.active { opacity: 1; transform: translate(-50%, 0); }
      .click-ripple.active { animation: click-ripple ${config.ripple.durationMs}ms ease-out; }
      @keyframes click-ripple {
        from { transform: translate(-50%, -50%) scale(${config.ripple.startSizePx / config.ripple.endSizePx}); opacity: ${config.ripple.visibleOpacity}; }
        ${config.ripple.midpoint} { opacity: ${config.ripple.midpointOpacity}; }
        to { transform: translate(-50%, -50%) scale(1); opacity: ${config.ripple.hiddenOpacity}; }
      }
      @keyframes evidence-pulse {
        from { box-shadow: 0 0 0 0 rgb(250 204 21 / .85); }
        to { box-shadow: ${config.evidence.shadow}; }
      }
      svg { display: block; width: ${config.fullSize}; height: ${config.fullSize}; overflow: visible; }
    </style>
    <div class="evidence-focus" aria-hidden="true">
      <div class="evidence-scene"><img alt=""></div>
      <div class="evidence-ring"></div>
    </div>
    <div class="cursor" aria-hidden="true">
      <svg viewBox="${config.cursor.svgViewBox}">
        <path d="${config.cursor.svgPath}"
          fill="white" stroke="black" stroke-width="${config.cursor.strokeWidth}" stroke-linejoin="round" />
      </svg>
    </div>
    <div class="click-ripple" aria-hidden="true"></div>
    <div class="action-caption" aria-hidden="true"></div>`;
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
    const caption = shadow.querySelector(".action-caption");
    const evidenceFocus = shadow.querySelector(".evidence-focus");
    const evidenceScene = shadow.querySelector(".evidence-scene");
    const evidenceImage = shadow.querySelector(".evidence-scene img");
    const evidenceRing = shadow.querySelector(".evidence-ring");
    const moveCursor = (x, y) => {
      cursor.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    };
    ripple.dataset.bugsprayVideoRipple = "";
    let scrollFinished = Promise.resolve();
    let visualActions = Promise.resolve();
    let guardedFocusTarget;
    let currentActionTarget;
    let currentActionPoint;
    let currentActionClickQueued = false;
    let pointerTarget;
    let keyboardInput = false;
    let hiddenFocusTarget;
    let cursorX = innerWidth / config.centerDivisor;
    let cursorY = innerHeight / config.centerDivisor;
    let idleTimer;
    let scrollTimer;
    let finishScroll;
    let syntheticClickTimer;
    let focusCount = 0;
    let rippleCount = 0;
    let typingCount = 0;
    const textBeforeInput = new WeakMap();
    const queueVisualAction = (action, pauseBefore = 0, pauseAfter = 0) => {
      visualActions = visualActions.then(() => scrollFinished).then(() => {
        const runAction = () => action();
        if (pauseBefore) return new Promise((resolve) => setTimeout(resolve, pauseBefore)).then(runAction);
        return runAction();
      }).then(() => {
        if (pauseAfter) return new Promise((resolve) => setTimeout(resolve, pauseAfter));
      });
    };
    host.bugsprayVideoActionsFinished = () => visualActions;
    host.bugsprayVideoCaption = (label) => {
      queueVisualAction(() => new Promise((resolve) => {
        caption.textContent = label;
        caption.classList.add("active");
        setTimeout(() => {
          caption.classList.remove("active");
          resolve();
        }, config.captionDurationMs);
      }));
      return visualActions;
    };
    host.bugsprayVideoPrepareFocus = async () => {
      await host.bugsprayVideoClearFocus();
      cursor.style.opacity = "0";
      caption.classList.remove("active");
      ripple.classList.remove("active");
      await new Promise((resolve) => setTimeout(resolve, config.cursor.fadeDurationMs));
    };
    host.bugsprayVideoFocus = async ({ imageUrl, box }) => {
      const clamp = (value, minimum, maximum) => Math.min(maximum, Math.max(minimum, value));
      const width = Math.max(1, box.width);
      const height = Math.max(1, box.height);
      const padding = clamp(
        Math.max(width, height) * config.evidence.paddingRatio,
        config.evidence.minimumPaddingPx,
        config.evidence.maximumPaddingPx
      );
      const zoom = clamp(
        Math.min(
          innerWidth * config.evidence.viewportFill / (width + padding * 2),
          innerHeight * config.evidence.viewportFill / (height + padding * 2)
        ),
        config.evidence.minimumZoom,
        config.evidence.maximumZoom
      );
      const translateX = clamp(
        innerWidth / config.centerDivisor - (box.x + width / config.centerDivisor) * zoom,
        innerWidth - innerWidth * zoom,
        0
      );
      const translateY = clamp(
        innerHeight / config.centerDivisor - (box.y + height / config.centerDivisor) * zoom,
        innerHeight - innerHeight * zoom,
        0
      );
      const positionRing = (left, top, ringWidth, ringHeight) => {
        evidenceRing.style.left = left + "px";
        evidenceRing.style.top = top + "px";
        evidenceRing.style.width = ringWidth + "px";
        evidenceRing.style.height = ringHeight + "px";
      };

      evidenceImage.src = imageUrl;
      await evidenceImage.decode().catch(() => {});
      const areaRatio = width * height / (innerWidth * innerHeight);
      evidenceRing.style.background = areaRatio >= config.evidence.largeRegionAreaRatio
        ? config.evidence.largeRegionFill
        : config.evidence.fill;
      evidenceRing.style.boxShadow = config.evidence.shadow;
      positionRing(box.x, box.y, width, height);
      await new Promise((resolve) => setTimeout(resolve, config.evidence.rasterSettleDurationMs));
      evidenceFocus.classList.add("active");
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      evidenceScene.style.transform = `translate3d(${translateX}px, ${translateY}px, 0) scale(${zoom})`;
      positionRing(
        box.x * zoom + translateX,
        box.y * zoom + translateY,
        width * zoom,
        height * zoom
      );
      evidenceRing.classList.add("pulse");
      host.dataset.bugsprayVideoFocus = String(++focusCount);
      host.dataset.bugsprayVideoFocusScale = zoom.toFixed(3);
      await new Promise((resolve) => setTimeout(resolve, config.evidence.transitionDurationMs));
      return zoom;
    };
    host.bugsprayVideoClearFocus = async (teardownDelayMs = 0) => {
      const wasActive = evidenceFocus.classList.contains("active");
      const fadeOutDurationMs = wasActive ? config.evidence.fadeOutDurationMs : 0;
      evidenceFocus.classList.remove("active");
      evidenceRing.classList.remove("pulse");
      if (wasActive) {
        await new Promise((resolve) => setTimeout(resolve, fadeOutDurationMs));
      }
      const remainingTeardownDelayMs = teardownDelayMs - fadeOutDurationMs;
      if (remainingTeardownDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, remainingTeardownDelayMs));
      }
      evidenceScene.style.transform = "";
      evidenceImage.removeAttribute("src");
      cursor.style.opacity = "";
    };
    const activateCursor = () => {
      cursor.classList.add("active");
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => cursor.classList.remove("active"), config.cursor.idleDelayMs);
    };
    const sharesFocus = (target, focused) => target === focused || target.contains(focused) || focused.contains(target);
    const isTextControl = (target) => target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLElement && target.isContentEditable;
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
      clearTimeout(syntheticClickTimer);
      guardedFocusTarget = target;
      currentActionTarget = target;
      currentActionPoint = { x, y };
      currentActionClickQueued = false;
      pointerTarget = undefined;
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && sharesFocus(target, focused)) {
        hideFocusVisual(focused);
      }
      return target;
    };
    const showRipple = (x, y) => {
      activateCursor();
      clearTimeout(idleTimer);
      host.dataset.bugsprayVideoRipple = String(++rippleCount);
      ripple.style.left = x + "px";
      ripple.style.top = y + "px";
      ripple.classList.remove("active");
      void ripple.offsetWidth;
      ripple.classList.add("active");
      return new Promise((resolve) => setTimeout(resolve, config.ripple.durationMs));
    };
    const prepareTyping = (target, text, previousText) => {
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
      overlay.textContent = previousText;
      shadow.appendChild(overlay);

      const characters = Array.from(text);
      let index = 0;
      let frame;
      let startTimer;
      let startedAt;
      let finished = false;
      let finishTyping;
      const typingFinished = new Promise((resolve) => {
        finishTyping = resolve;
      });
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(startTimer);
        cancelAnimationFrame(frame);
        overlay.remove();
        host.dataset.bugsprayVideoTyping = String(++typingCount);
        finishTyping();
      };
      const typeNext = (now) => {
        const nextIndex = Math.min(characters.length, Math.max(config.typing.minimumVisibleCharacters, Math.ceil(characters.length * (now - startedAt) / config.typing.durationMs)));
        if (nextIndex !== index) {
          index = nextIndex;
          overlay.textContent = characters.slice(0, index).join("");
          overlay.scrollLeft = overlay.scrollWidth;
          overlay.scrollTop = overlay.scrollHeight;
        }
        if (index === characters.length) finish();
        else frame = requestAnimationFrame(typeNext);
      };
      return () => {
        shadow.appendChild(overlay);
        window.dispatchEvent(new CustomEvent("bugspray-video-action-idle"));
        startTimer = setTimeout(() => {
          if (finished) return;
          startedAt = performance.now();
          frame = requestAnimationFrame(typeNext);
        }, config.typing.startDelayMs);
        return typingFinished;
      };
    };
    const queueSyntheticTextClick = (target) => {
      if (currentActionClickQueued || !currentActionPoint || !currentActionTarget || !isTextControl(target) || !sharesFocus(currentActionTarget, target)) return;
      window.dispatchEvent(new CustomEvent("bugspray-video-action-click", { detail: currentActionPoint }));
    };
    const scheduleSyntheticTextClick = (target) => {
      if (currentActionClickQueued || pointerTarget && sharesFocus(pointerTarget, target)) return;
      clearTimeout(syntheticClickTimer);
      syntheticClickTimer = setTimeout(() => queueSyntheticTextClick(target), config.focus.syntheticClickDelayMs);
    };
    window.addEventListener("bugspray-video-action-idle", () => {
      clearTimeout(idleTimer);
      cursor.classList.remove("active");
    });
    window.addEventListener("bugspray-video-action-target", (event) => {
      const guardedTarget = guardFocusAt(event.detail.x, event.detail.y);
      queueVisualAction(() => {
        activateCursor();
        moveCursor(event.detail.x, event.detail.y);
      }, event.detail.openingHold || 0, config.cursor.glideDurationMs);
      queueVisualAction(() => {
        cursorX = event.detail.x;
        cursorY = event.detail.y;
        revealFocusVisual(guardedTarget);
        if (guardedFocusTarget === guardedTarget) guardedFocusTarget = undefined;
      });
    });
    window.addEventListener("bugspray-video-action-click", (event) => {
      if (currentActionClickQueued && currentActionTarget && isTextControl(currentActionTarget)) return;
      currentActionClickQueued = true;
      clearTimeout(syntheticClickTimer);
      queueVisualAction(() => showRipple(event.detail.x, event.detail.y));
    });
    document.addEventListener("pointerdown", (event) => {
      if (event.target instanceof HTMLElement) pointerTarget = event.target;
    }, { capture: true, passive: true });
    document.addEventListener("pointercancel", () => {
      pointerTarget = undefined;
    }, { capture: true, passive: true });
    document.addEventListener("keydown", () => {
      keyboardInput = true;
    }, { capture: true, passive: true });
    document.addEventListener("keyup", () => {
      keyboardInput = false;
    }, { capture: true, passive: true });
    document.addEventListener("mousemove", (event) => {
      queueVisualAction(() => {
        activateCursor();
        cursorX = event.clientX;
        cursorY = event.clientY;
        moveCursor(event.clientX, event.clientY);
      });
    }, { capture: true, passive: true });
    document.addEventListener("click", (event) => {
      if (event.target instanceof HTMLElement && currentActionTarget && sharesFocus(currentActionTarget, event.target)) {
        currentActionClickQueued = true;
        clearTimeout(syntheticClickTimer);
      }
      pointerTarget = undefined;
      queueVisualAction(() => showRipple(event.clientX, event.clientY));
    }, { capture: true, passive: true });
    document.addEventListener("focusin", (event) => {
      const focused = event.target;
      if (!(focused instanceof HTMLElement)) return;
      if (guardedFocusTarget && sharesFocus(guardedFocusTarget, focused)) {
        hideFocusVisual(focused);
        if (pointerTarget && sharesFocus(pointerTarget, focused)) focused.blur();
      } else if (cursorIsOver(focused)) {
        revealFocusVisual(focused);
      } else {
        hideFocusVisual(focused);
      }
      if (currentActionTarget && sharesFocus(currentActionTarget, focused) && isTextControl(focused)) {
        scheduleSyntheticTextClick(focused);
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
      }, config.scrollSettleDelayMs);
    }, { capture: true, passive: true });
    document.addEventListener("beforeinput", (event) => {
      const target = event.target;
      if (!isTextControl(target)) return;
      textBeforeInput.set(target, "value" in target ? target.value : target.innerText);
    }, { capture: true, passive: true });
    document.addEventListener("input", (event) => {
      const target = event.target;
      if (!isTextControl(target)) return;
      const previousText = textBeforeInput.get(target) ?? "";
      textBeforeInput.delete(target);
      const isCurrentAction = Boolean(currentActionTarget && sharesFocus(currentActionTarget, target));
      const typedWithKeyboard = keyboardInput;
      keyboardInput = false;
      if (isCurrentAction) queueSyntheticTextClick(target);
      if (isCurrentAction && !typedWithKeyboard) target.blur();
      if (typeof event.data !== "string" || target instanceof HTMLInputElement && target.type === "password") {
        queueVisualAction(() => window.dispatchEvent(new CustomEvent("bugspray-video-action-idle")));
        return;
      }
      if ((!isCurrentAction || typedWithKeyboard) && Array.from(event.data).length < config.typing.pastedTextMinimumCharacters) {
        queueVisualAction(() => window.dispatchEvent(new CustomEvent("bugspray-video-action-idle")));
        return;
      }
      const text = "value" in target ? target.value : target.innerText;
      if (text) {
        const startTyping = prepareTyping(target, text, previousText);
        queueVisualAction(startTyping, undefined, config.typing.endDelayMs);
      }
    }, { capture: true, passive: true });
  };

  if (document.documentElement) mount();
  else document.addEventListener("DOMContentLoaded", mount, { once: true });
};

const originalTestStep = test.step;
const visibleTestStep = async (title, body, options) => {
  if (title === CLEANUP_STEP_TITLE) await activeVideoState?.finishVideo();
  return originalTestStep(title, body, options);
};
Object.assign(visibleTestStep, originalTestStep);
test.step = visibleTestStep;

test.beforeEach(async ({ context, page }) => {
  await context.addInitScript(installVideoCursor, VIDEO_CURSOR_CONFIG);

  const cdp = await context.newCDPSession(page);
  if (!USE_NATIVE_VIDEO) {
    const { windowId } = await cdp.send("Browser.getWindowForTarget");
    await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "fullscreen" } });
    await page.waitForTimeout(VIDEO_CURSOR_CONFIG.browser.fullscreenSettleDurationMs);
  }
  await page.screencast.showActions({
    cursor: "none",
    duration: VIDEO_CURSOR_CONFIG.cursor.glideDurationMs
  });
  await cdp.send("DOM.enable");
  let maskedDocumentBackendNodeId;
  let firstAction = true;
  let openingHoldUsed = false;
  let actionPointNodeId;
  let actionHighlightNodeId;
  let actionTitleNodeId;
  const annotationNodeIds = new Set();
  let actionTargetSent = false;
  let videoStartMarked = false;
  const videoTiming = {};
  let videoFinishing;
  let preScrolling = false;
  const writeVideoTiming = () => {
    if (process.env.QA_REPRO_VIDEO_START_PATH) {
      writeFileSync(process.env.QA_REPRO_VIDEO_START_PATH, JSON.stringify(videoTiming));
    }
  };
  const markVideoStart = () => {
    if (videoStartMarked || !process.env.QA_REPRO_VIDEO_START_PATH) return;
    videoStartMarked = true;
    videoTiming.firstActionAt = Date.now();
    writeVideoTiming();
  };
  const markVideoEnd = () => {
    if (videoTiming.videoEndedAt || !process.env.QA_REPRO_VIDEO_START_PATH) return;
    videoTiming.videoEndedAt = Date.now();
    writeVideoTiming();
  };
  const showCaption = async (label) => {
    markVideoStart();
    await page.evaluate(async (caption) => {
      await document.querySelector("[data-bugspray-video-cursor]")?.bugsprayVideoCaption?.(caption);
    }, label).catch(() => {});
  };
  const clearEvidence = (teardownDelayMs = 0) => page.evaluate((delayMs) => {
    return document.querySelector("[data-bugspray-video-cursor]")?.bugsprayVideoClearFocus?.(delayMs);
  }, teardownDelayMs).catch(() => {});
  const focusEvidence = async (target) => {
    await maskState.pending;
    markVideoStart();
    preScrolling = true;
    try {
      await smoothScrollIntoView(target);
    } finally {
      preScrolling = false;
    }
    const bounds = await target.boundingBox();
    const viewport = page.viewportSize();
    if (!bounds || !viewport) return;
    const x = Math.max(0, bounds.x);
    const y = Math.max(0, bounds.y);
    const box = {
      x,
      y,
      width: Math.min(viewport.width, bounds.x + bounds.width) - x,
      height: Math.min(viewport.height, bounds.y + bounds.height) - y
    };
    if (box.width <= 0 || box.height <= 0) return;
    let focused = false;
    try {
      await page.evaluate(async () => {
        await document.querySelector("[data-bugspray-video-cursor]")?.bugsprayVideoPrepareFocus?.();
      });
      const screenshot = await page.screenshot({
        type: "jpeg",
        quality: VIDEO_CURSOR_CONFIG.evidence.screenshotQuality
      });
      await page.evaluate(async ({ imageUrl, box: focusBox }) => {
        await document.querySelector("[data-bugspray-video-cursor]")?.bugsprayVideoFocus?.({
          imageUrl,
          box: focusBox
        });
      }, {
        imageUrl: `data:image/jpeg;base64,${screenshot.toString("base64")}`,
        box
      });
      focused = true;
    } finally {
      if (!focused) await clearEvidence();
    }
  };
  page.once("close", () => {
    if (!context.pages().some((candidate) => !candidate.isClosed())) markVideoEnd();
  });
  let maskState;
  const finishVideo = () => {
    if (videoFinishing) return videoFinishing;
    videoFinishing = (async () => {
      await maskState.pending;
      if (context.pages().some((candidate) => !candidate.isClosed())) {
        markVideoStart();
        await page.evaluate(async () => {
          await document.querySelector("[data-bugspray-video-cursor]")?.bugsprayVideoActionsFinished?.();
        }).catch(() => {});
        await new Promise((resolve) => setTimeout(
          resolve,
          VIDEO_CURSOR_CONFIG.finalHoldDurationMs / 2
        ));
        await clearEvidence(VIDEO_CURSOR_CONFIG.finalHoldDurationMs / 2);
      } else {
        await clearEvidence();
      }
      markVideoEnd();
    })();
    return videoFinishing;
  };
  maskState = {
    pending: Promise.resolve(),
    error: undefined,
    markVideoStart,
    markVideoEnd,
    clearEvidence,
    focusEvidence,
    finishVideo,
    showCaption,
    beforePointerAction: async (target) => {
      if (firstAction && !openingHoldUsed) {
        openingHoldUsed = true;
        markVideoStart();
        await page.waitForTimeout(VIDEO_CURSOR_CONFIG.openingHoldDurationMs);
      }
      preScrolling = true;
      try {
        await smoothScrollIntoView(target);
      } finally {
        preScrolling = false;
      }
    }
  };
  NATIVE_ANNOTATION_MASK_STATES.set(page, maskState);
  activeVideoState = maskState;
  await installSmoothScrollActions(page);
  await installNonVisualPressCaptions(page);
  installEvidenceFocus(page);

  const annotationShadowRoots = (node, roots = []) => {
    if (node.nodeName === "X-PW-GLASS") roots.push(...(node.shadowRoots || []));
    for (const child of node.children || []) annotationShadowRoots(child, roots);
    return roots;
  };
  const maskNativeAnnotations = async () => {
    if (page.isClosed()) return;
    let { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
    if (root.backendNodeId === maskedDocumentBackendNodeId) return;
    await page.screencast.showOverlay(NATIVE_ANNOTATION_OVERLAY_HTML);
    ({ root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }));
    const shadowRoots = annotationShadowRoots(root);
    if (!shadowRoots.length) throw new Error("Could not initialize Playwright's native annotation layer.");
    for (const shadowRoot of shadowRoots) {
      const { object } = await cdp.send("DOM.resolveNode", { nodeId: shadowRoot.nodeId });
      if (!object.objectId) throw new Error("Could not access Playwright's native annotation layer.");
      try {
        await cdp.send("Runtime.callFunctionOn", {
          objectId: object.objectId,
          functionDeclaration: `function(css) {
            if (this.querySelector("style[data-bugspray-native-annotation-mask]")) return;
            const style = this.ownerDocument.createElement("style");
            style.dataset.bugsprayNativeAnnotationMask = "";
            style.textContent = css;
            this.appendChild(style);
          }`,
          arguments: [{ value: NATIVE_ANNOTATION_MASK_CSS }]
        });
      } finally {
        await cdp.send("Runtime.releaseObject", { objectId: object.objectId });
      }
    }
    maskedDocumentBackendNodeId = root.backendNodeId;
  };
  const queueNativeAnnotationMask = () => {
    const task = maskState.pending.then(maskNativeAnnotations);
    maskState.pending = task.then(
      () => { maskState.error = undefined; },
      (error) => { maskState.error = error instanceof Error ? error : new Error(String(error)); }
    );
    return task;
  };
  const goto = page.goto.bind(page);
  page.goto = async (...args) => {
    const response = await goto(...args);
    await queueNativeAnnotationMask();
    return response;
  };
  const reload = page.reload.bind(page);
  page.reload = async (...args) => {
    await showCaption("↻ Refresh");
    const response = await reload(...args);
    await queueNativeAnnotationMask();
    return response;
  };
  const goBack = page.goBack.bind(page);
  page.goBack = async (...args) => {
    await showCaption("← Back");
    const response = await goBack(...args);
    await queueNativeAnnotationMask();
    return response;
  };
  const goForward = page.goForward.bind(page);
  page.goForward = async (...args) => {
    await showCaption("→ Forward");
    const response = await goForward(...args);
    await queueNativeAnnotationMask();
    return response;
  };
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
      void queueNativeAnnotationMask().catch(() => {});
    }
  });
  await queueNativeAnnotationMask();

  const attributes = (node) => Object.fromEntries(
    Array.from({ length: (node.attributes || []).length / CDP_ATTRIBUTE_PAIR_SIZE }, (_, index) =>
      [node.attributes[index * CDP_ATTRIBUTE_PAIR_SIZE], node.attributes[index * CDP_ATTRIBUTE_PAIR_SIZE + CDP_ATTRIBUTE_VALUE_OFFSET]])
  );
  const finishFirstAction = () => {
    if (!firstAction || !openingHoldUsed) return;
    firstAction = false;
  };
  const sendActionTarget = async (style = "", center = false) => {
    if (preScrolling) return;
    const pixel = (name) => Number(style.match(new RegExp(`${name}:\\s*(-?[\\d.]+)px`))?.[FIRST_CAPTURE_GROUP_INDEX]);
    const left = pixel("left");
    const top = pixel("top");
    const x = left + (center ? pixel("width") / VIDEO_CURSOR_CONFIG.centerDivisor : 0);
    const y = top + (center ? pixel("height") / VIDEO_CURSOR_CONFIG.centerDivisor : 0);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (actionTargetSent) return;
    actionTargetSent = true;
    const openingHold = firstAction && !openingHoldUsed ? VIDEO_CURSOR_CONFIG.openingHoldDurationMs : 0;
    const { result } = await cdp.send("Runtime.evaluate", {
      expression: `(() => {
        if (document.readyState === "loading" || !document.querySelector("[data-bugspray-video-cursor]")) return "unavailable";
        const target = document.elementsFromPoint(${x}, ${y}).find((element) =>
          !element.closest("[data-bugspray-video-cursor]") && !element.tagName.startsWith("X-PW-")
        );
        const interactive = Boolean(target?.closest('button,a[href],input,textarea,select,[role="button"],[role="link"],[role="menuitem"],[role="textbox"],[contenteditable]:not([contenteditable="false"])'));
        window.dispatchEvent(new CustomEvent("bugspray-video-action-target", { detail: { x: ${x}, y: ${y}, openingHold: interactive ? ${openingHold} : 0 } }));
        return interactive ? "interactive" : "target";
      })()`
    });
    if (result.value === "unavailable") {
      actionTargetSent = false;
      return;
    }
    const interactive = result.value === "interactive";
    openingHoldUsed = openingHoldUsed || interactive && Boolean(openingHold);
    if (interactive) markVideoStart();
    return { x, y, interactive };
  };
  const queueFakeClick = async ({ x, y }) => {
    if (!actionPointNodeId) return;
    const { attributes: pointAttributes } = await cdp.send("DOM.getAttributes", { nodeId: actionPointNodeId });
    if (!pointAttributes.includes("hidden")) return;
    await cdp.send("Runtime.evaluate", {
      expression: `window.dispatchEvent(new CustomEvent("bugspray-video-action-click", { detail: { x: ${x}, y: ${y} } }))`
    });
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
      await new Promise((resolve) => setTimeout(resolve, NEXT_TASK_DELAY_MS));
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
        await sendActionTarget(style).catch(() => {});
      }
    }
    if (node.nodeName === "X-PW-HIGHLIGHT") {
      const target = await sendActionTarget(style, true).catch(() => {});
      if (target) await queueFakeClick(target).catch(() => {});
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
      finishFirstAction();
    }
    if (nodeId === actionHighlightNodeId) {
      actionHighlightNodeId = undefined;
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
      finishFirstAction();
    }
  });
  cdp.on("DOM.attributeRemoved", async ({ nodeId, name }) => {
    if (name !== "hidden") return;
    if (nodeId === actionPointNodeId) {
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
    void cdp.send("DOM.getDocument", { depth: -1, pierce: true }).catch(() => {});
  };
  cdp.on("DOM.documentUpdated", observeDocument);
  observeDocument();
});

test.afterEach(async ({ page }) => {
  const maskState = NATIVE_ANNOTATION_MASK_STATES.get(page);
  await maskState?.finishVideo();
  NATIVE_ANNOTATION_MASK_STATES.delete(page);
  if (activeVideoState === maskState) activeVideoState = undefined;
  if (maskState?.error) throw maskState.error;
});
