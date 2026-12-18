import { test } from "@playwright/test";
import { writeFileSync } from "node:fs";

const CDP_ATTRIBUTE_PAIR_SIZE = 2;
const CDP_ATTRIBUTE_VALUE_OFFSET = 1;
const FIRST_CAPTURE_GROUP_INDEX = 1;
const NEXT_TASK_DELAY_MS = 0;
const NATIVE_ANNOTATION_OVERLAY_HTML = "<span></span>";
const NATIVE_ANNOTATION_MASK_CSS = "x-pw-title,x-pw-highlight,x-pw-action-point,x-pw-action-cursor{display:none!important}";
const SMOOTH_SCROLL_ACTIONS = ["check", "click", "dblclick", "hover", "scrollIntoViewIfNeeded", "setChecked", "tap", "uncheck"];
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
const NON_VISUAL_PRESS_PATCH = Symbol("bugsprayNonVisualPress");
const SMOOTH_SCROLL_PATCH = Symbol("bugspraySmoothScroll");
const CLEANUP_STEP_TITLE = "Cleanup";
const USE_NATIVE_VIDEO = process.env.QA_REPRO_USE_NATIVE_VIDEO === "1";
const NATIVE_ANNOTATION_MASK_STATES = new WeakMap();
const asError = (error) => error instanceof Error ? error : new Error(String(error));
let activeVideoState;
const VIDEO_CURSOR_CONFIG = {
  centerDivisor: 2,
  fullSize: "100%",
  browser: {
    fullscreenSettleDurationMs: 5000,
    nativeZoomTimeoutMs: 5000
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
    durationPerCharacterMs: 80,
    maximumDurationMs: 2000,
    startDelayMs: 500,
    endDelayMs: 500,
    pastedTextMinimumCharacters: 2,
    minimumVisibleCharacters: 1,
    layer: 0
  },
  captionDurationMs: 900,
  focus: { syntheticClickDelayMs: NEXT_TASK_DELAY_MS },
  scrollSettleDelayMs: 500,
  openingHoldDurationMs: 900,
  finalHoldDurationMs: 3000
};

const smoothScrollIntoView = (target) => target.evaluate(async (element, config) => {
  await element.ownerDocument.querySelector("[data-bugspray-video-cursor]")?.bugsprayVideoActionsFinished?.();
  const rect = element.getBoundingClientRect();
  const view = element.ownerDocument.defaultView;
  if (!view || rect.top >= 0 && rect.left >= 0 && rect.bottom <= view.innerHeight && rect.right <= view.innerWidth) return;

  const parentOf = (node) => node.parentElement || node.getRootNode()?.host;
  const scrollingElements = [];
  for (let parent = parentOf(element); parent; parent = parentOf(parent)) {
    if (parent.scrollHeight > parent.clientHeight || parent.scrollWidth > parent.clientWidth) scrollingElements.push(parent);
  }
  const scrollingElement = element.ownerDocument.scrollingElement;
  if (scrollingElement && !scrollingElements.includes(scrollingElement)) scrollingElements.push(scrollingElement);
  const positions = scrollingElements.map((scroller) => ({ scroller, left: scroller.scrollLeft, top: scroller.scrollTop }));
  element.scrollIntoView({ behavior: "instant", block: "nearest", inline: "nearest" });
  const movements = positions.map(({ scroller, left, top }) => ({
    scroller,
    fromLeft: left,
    fromTop: top,
    toLeft: scroller.scrollLeft,
    toTop: scroller.scrollTop
  }));
  if (!movements.some(({ fromLeft, fromTop, toLeft, toTop }) => fromLeft !== toLeft || fromTop !== toTop)) return;
  const moveTo = (progress) => movements.forEach(({ scroller, fromLeft, fromTop, toLeft, toTop }) => {
    scroller.scrollLeft = fromLeft + (toLeft - fromLeft) * progress;
    scroller.scrollTop = fromTop + (toTop - fromTop) * progress;
  });
  moveTo(0);

  await new Promise((resolve) => {
    const startedAt = performance.now();
    const animateScroll = (now) => {
      const progress = Math.min(1, (now - startedAt) / config.durationMs);
      const eased = 1 - (1 - progress) ** 3;
      moveTo(eased);
      if (progress < 1) requestAnimationFrame(animateScroll);
      else resolve();
    };
    requestAnimationFrame(animateScroll);
  });
  await new Promise((resolve) => setTimeout(resolve, config.settleDelayMs));
}, {
  durationMs: VIDEO_CURSOR_CONFIG.cursor.glideDurationMs,
  settleDelayMs: VIDEO_CURSOR_CONFIG.scrollSettleDelayMs
});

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
      .action-caption {
        position: fixed;
        left: 50%;
        top: 24px;
        padding: 12px 18px;
        border: 1px solid rgb(255 255 255 / .18);
        border-radius: 14px;
        background: linear-gradient(135deg, rgb(15 23 42 / .97), rgb(30 41 59 / .95));
        box-shadow: 0 12px 28px rgb(15 23 42 / .24), inset 0 1px rgb(255 255 255 / .12);
        color: #f8fafc;
        font: 650 17px/1.2 system-ui, sans-serif;
        max-width: calc(100vw - 48px);
        overflow-wrap: anywhere;
        text-align: center;
        backdrop-filter: blur(10px);
        opacity: 0;
        transform: translate(-50%, -10px) scale(.98);
        transition: opacity 160ms ease, transform 180ms cubic-bezier(.22,.8,.32,1);
        z-index: 3;
      }
      .action-caption.active { opacity: 1; transform: translate(-50%, 0) scale(1); }
      .click-ripple.active { animation: click-ripple ${config.ripple.durationMs}ms ease-out; }
      @keyframes click-ripple {
        from { transform: translate(-50%, -50%) scale(${config.ripple.startSizePx / config.ripple.endSizePx}); opacity: ${config.ripple.visibleOpacity}; }
        ${config.ripple.midpoint} { opacity: ${config.ripple.midpointOpacity}; }
        to { transform: translate(-50%, -50%) scale(1); opacity: ${config.ripple.hiddenOpacity}; }
      }
      svg { display: block; width: ${config.fullSize}; height: ${config.fullSize}; overflow: visible; }
    </style>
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
    let rippleCount = 0;
    let typingCount = 0;
    const textBeforeInput = new WeakMap();
    const lastAnimatedText = new WeakMap();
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
    /** Preserve font variants even when Chromium cannot serialize the computed font shorthand. */
    const copyTextStyle = (source, target) => {
      for (const property of source) {
        if (property.startsWith("font-")) target.style.setProperty(property, source.getPropertyValue(property));
      }
      for (const property of ["color", "letter-spacing", "line-height", "text-align", "text-indent", "text-transform", "direction"]) {
        target.style.setProperty(property, source.getPropertyValue(property));
      }
    };
    const prepareTyping = (target, text, previousText) => {
      const style = getComputedStyle(target);
      const rect = target.getBoundingClientRect();
      let background = style.backgroundColor;
      for (let element = target; (background === "transparent" || background === "rgba(0, 0, 0, 0)") && element; element = element.parentElement) {
        background = getComputedStyle(element).backgroundColor;
      }

      const overlay = document.createElement("div");
      overlay.className = "typing-overlay";
      overlay.dataset.bugsprayVideoTyping = "";
      Object.assign(overlay.style, {
        left: rect.left + "px",
        top: rect.top + "px",
        width: rect.width + "px",
        height: rect.height + "px",
        borderStyle: "solid",
        borderWidth: style.borderWidth,
        borderColor: "transparent",
        borderRadius: style.borderRadius,
        backgroundClip: "padding-box",
        padding: style.padding,
        backgroundColor: background || "white",
        whiteSpace: target instanceof HTMLTextAreaElement || target.isContentEditable ? "pre-wrap" : "pre"
      });
      copyTextStyle(style, overlay);
      if (target instanceof HTMLInputElement) {
        overlay.style.display = "grid";
        overlay.style.alignItems = "center";
        overlay.style.gridTemplateColumns = "minmax(0, 1fr)";
      }
      overlay.textContent = previousText;
      if (!previousText && target.placeholder) {
        const placeholder = document.createElement("span");
        const placeholderStyle = getComputedStyle(target, "::placeholder");
        copyTextStyle(placeholderStyle, placeholder);
        placeholder.style.opacity = placeholderStyle.opacity;
        placeholder.textContent = target.placeholder;
        overlay.appendChild(placeholder);
      }
      shadow.appendChild(overlay);

      const characters = Array.from(text);
      const durationMs = Math.min(config.typing.maximumDurationMs, characters.length * config.typing.durationPerCharacterMs);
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
        const nextIndex = Math.min(characters.length, Math.max(config.typing.minimumVisibleCharacters, Math.ceil(characters.length * (now - startedAt) / durationMs)));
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
      const previousText = textBeforeInput.get(target) ?? lastAnimatedText.get(target) ?? "";
      textBeforeInput.delete(target);
      const text = "value" in target ? target.value : target.innerText;
      if (!text) lastAnimatedText.delete(target);
      const isCurrentAction = Boolean(currentActionTarget && sharesFocus(currentActionTarget, target));
      const typedWithKeyboard = keyboardInput;
      keyboardInput = false;
      if (isCurrentAction) queueSyntheticTextClick(target);
      if (isCurrentAction && !typedWithKeyboard) target.blur();
      const skipTyping = typeof event.data !== "string" ||
        target instanceof HTMLInputElement && target.type === "password" ||
        (!isCurrentAction || typedWithKeyboard) && Array.from(event.data).length < config.typing.pastedTextMinimumCharacters;
      if (skipTyping) {
        queueVisualAction(() => window.dispatchEvent(new CustomEvent("bugspray-video-action-idle")));
        return;
      }
      if (text && text !== previousText) {
        lastAnimatedText.set(target, text);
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
  const reproStep = typeof title === "string" && title.match(/^Repro ([1-9]\d*)$/);
  if (reproStep) {
    return originalTestStep(title, async (...args) => {
      await activeVideoState?.beginReproStep(Number(reproStep[1]));
      return body(...args);
    }, options);
  }
  return originalTestStep(title, body, options);
};
Object.assign(visibleTestStep, originalTestStep);
test.step = visibleTestStep;

test.beforeEach(async ({ context, page }) => {
  await context.addInitScript(installVideoCursor, VIDEO_CURSOR_CONFIG);

  const cdp = await context.newCDPSession(page);
  const nativeZoomController = context.serviceWorkers().find((worker) => worker.url().startsWith("chrome-extension://"));
  if (!nativeZoomController) throw new Error("The Bugspray native zoom controller did not start.");
  const applyNativeBrowserZoom = async () => {
    const result = await nativeZoomController.evaluate(async () => {
      if (typeof globalThis.bugsprayRecordingZoom?.apply !== "function") {
        throw new Error("The Bugspray recording zoom extension is unavailable.");
      }
      return globalThis.bugsprayRecordingZoom.apply();
    });
    if (Math.abs(result.reportedZoom - result.factor) > 0.01) {
      throw new Error(`Chrome reported recording zoom ${result.reportedZoom} instead of ${result.factor}.`);
    }
    const deadline = Date.now() + VIDEO_CURSOR_CONFIG.browser.nativeZoomTimeoutMs;
    let renderedZoom;
    while (Date.now() < deadline) {
      try {
        const { cssVisualViewport } = await cdp.send("Page.getLayoutMetrics");
        renderedZoom = cssVisualViewport.zoom;
        if (Math.abs(renderedZoom - result.factor) <= 0.01) return;
      } catch (error) {
        if (page.isClosed()) throw error;
      }
      await page.waitForTimeout(50);
    }
    throw new Error(
      `Chrome did not render recording zoom ${result.factor} within ` +
      `${VIDEO_CURSOR_CONFIG.browser.nativeZoomTimeoutMs}ms; last rendered zoom was ${renderedZoom ?? "unavailable"}.`
    );
  };
  let nativeZoomPending = Promise.resolve();
  let nativeZoomError;
  const queueNativeBrowserZoom = () => {
    const task = nativeZoomPending.then(applyNativeBrowserZoom);
    nativeZoomPending = task.then(
      () => {},
      (error) => { nativeZoomError ||= asError(error); }
    );
    return task;
  };
  const waitForNativeBrowserZoom = async () => {
    await nativeZoomPending;
    if (nativeZoomError) throw nativeZoomError;
  };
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
  const videoTiming = { captureStartedAt: Date.now(), steps: [] };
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
  const beginReproStep = async (index) => {
    await page.evaluate(async () => {
      await document.querySelector("[data-bugspray-video-cursor]")?.bugsprayVideoActionsFinished?.();
    }).catch(() => {});
    markVideoStart();
    videoTiming.steps.push({ index, startedAt: Date.now() });
    writeVideoTiming();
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
        await new Promise((resolve) => setTimeout(resolve, VIDEO_CURSOR_CONFIG.finalHoldDurationMs));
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
    finishVideo,
    waitForNativeBrowserZoom,
    beginReproStep,
    showCaption,
    beforePointerAction: async (target) => {
      await waitForNativeBrowserZoom();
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
      // Frontend node IDs can expire while Chrome refreshes the annotation tree.
      const { object } = await cdp.send("DOM.resolveNode", { backendNodeId: shadowRoot.backendNodeId });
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
      (error) => { maskState.error = asError(error); }
    );
    return task;
  };
  const waitForNativeAnnotationMask = async () => {
    await maskState.pending;
    if (maskState.error) throw maskState.error;
  };
  const finishNavigation = async (response) => {
    await waitForNativeBrowserZoom();
    await waitForNativeAnnotationMask();
    return response;
  };
  const navigateWithCaption = async (caption, navigate) => {
    await showCaption(caption);
    return finishNavigation(await navigate());
  };
  const goto = page.goto.bind(page);
  page.goto = async (...args) => {
    const response = await finishNavigation(await goto(...args));
    const destination = new URL(page.url());
    if (videoTiming.steps.length) {
      await showCaption(`↗ Navigated to ${destination.origin}${destination.pathname}`);
    }
    return response;
  };
  const reload = page.reload.bind(page);
  page.reload = (...args) => navigateWithCaption("↻ Refresh", () => reload(...args));
  const goBack = page.goBack.bind(page);
  page.goBack = (...args) => navigateWithCaption("← Back", () => goBack(...args));
  const goForward = page.goForward.bind(page);
  page.goForward = (...args) => navigateWithCaption("→ Forward", () => goForward(...args));
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
      void queueNativeBrowserZoom().catch(() => {});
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
  let nativeZoomError;
  try {
    await maskState?.waitForNativeBrowserZoom();
  } catch (error) {
    nativeZoomError = asError(error);
  }
  await maskState?.finishVideo();
  NATIVE_ANNOTATION_MASK_STATES.delete(page);
  if (activeVideoState === maskState) activeVideoState = undefined;
  if (nativeZoomError) throw nativeZoomError;
  if (maskState?.error) throw maskState.error;
});
