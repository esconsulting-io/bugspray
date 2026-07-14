import { test } from "@playwright/test";

const installVideoCursor = () => {
  const mount = () => {
    if (!document.documentElement || document.querySelector("[data-bugspray-video-cursor]")) return;

    const host = document.createElement("div");
    host.dataset.bugsprayVideoCursor = "";
    host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647";
    const shadow = host.attachShadow({ mode: "closed" });
    shadow.innerHTML = `<style>
      .cursor {
        position: fixed;
        left: 50vw;
        top: 50vh;
        width: 40px;
        height: 49px;
        opacity: 0;
        transition: left 600ms cubic-bezier(.22,.8,.32,1), top 600ms cubic-bezier(.22,.8,.32,1), opacity 120ms ease;
        filter: drop-shadow(0 2px 2px rgb(0 0 0 / .45));
        will-change: left, top;
      }
      .cursor.visible { opacity: 1; }
      svg { display: block; width: 100%; height: 100%; overflow: visible; }
    </style>
    <div class="cursor" aria-hidden="true">
      <svg viewBox="0 0 18 22">
        <path d="M1 1 L1 17 L5.5 13 L8 20.5 L11 19.5 L8.5 12 L15 12 Z"
          fill="white" stroke="black" stroke-width="1.5" stroke-linejoin="round" />
      </svg>
    </div>`;
    document.documentElement.appendChild(host);

    const cursor = shadow.querySelector(".cursor");
    let hideTimer;
    document.addEventListener("mousemove", (event) => {
      cursor.style.left = event.clientX + "px";
      cursor.style.top = event.clientY + "px";
      cursor.classList.add("visible");
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => cursor.classList.remove("visible"), 1400);
    }, { capture: true, passive: true });
  };

  if (document.documentElement) mount();
  else document.addEventListener("DOMContentLoaded", mount, { once: true });
};

test.beforeEach(async ({ context }) => {
  await context.addInitScript(installVideoCursor);
});
