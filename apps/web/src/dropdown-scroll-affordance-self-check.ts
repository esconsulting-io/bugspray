import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { chromium, expect } from "@playwright/test";
import { transformWithEsbuild } from "vite";

const require = createRequire(import.meta.url);
const source = fs.readFileSync(new URL("./dropdown-scroll-affordance.ts", import.meta.url), "utf8");
const { code } = await transformWithEsbuild(source, "dropdown-scroll-affordance.ts", { format: "iife", globalName: "dropdownScrolling" });
const styles = fs.readFileSync(require.resolve("@useagentflow/ui/styles.css"), "utf8") +
  fs.readFileSync(new URL("./dropdown-scroll-affordance.css", import.meta.url), "utf8");
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 800, height: 800 } });
  const settle = () => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const rows = Array.from({ length: 24 }, (_, index) => `<div role="presentation"><div class="afui-design-select__item" role="option" aria-selected="${index === 23}" style="height:32px;flex-shrink:0">Reviewer ${index}</div></div>`).join("");
  const tags = Array.from({ length: 24 }, (_, index) => `<button style="display:block;height:36px;margin-bottom:4px">Tag ${index}</button>`).join("");
  await page.setContent(`<style>* {box-sizing:border-box} .menu-select-popover > .afui-scroll-area {max-height:256px;overflow:auto} ${styles}</style><main style="display:flex;align-items:flex-start;gap:40px">
    <div class="afui-design-select__content" style="position:relative;top:0;width:240px"><div class="afui-design-select__content-scroll afui-scroll-area afui-scroll-area--visible">${rows}</div></div>
    <div class="menu-select-popover" style="position:relative;width:240px"><input placeholder="Search tags"><div class="afui-scroll-area afui-scroll-area--hidden">${tags}</div></div>
  </main>`);
  await page.addScriptTag({ content: code + "\nwindow.stopDropdownScrolling = dropdownScrolling.initializeDropdownScrolling();" });
  await expect(page.locator(".bugspray-dropdown-scroll")).toHaveCount(2);
  const selected = page.getByRole("option", { selected: true });
  await expect(selected).toBeInViewport({ ratio: 0.98 });
  for (const scroll of await page.locator(".bugspray-dropdown-scroll").all()) {
    const menu = scroll.locator("..");
    await scroll.evaluate((el) => { el.scrollTop = 0; });
    await settle();
    const layout = await scroll.evaluate((el) => {
      const viewport = el.getBoundingClientRect();
      const rows = Array.from(el.querySelectorAll(".afui-design-select__item,:scope > button"));
      const partial = rows.map((row) => row.getBoundingClientRect()).find((row) => row.top < viewport.bottom && row.bottom > viewport.bottom);
      return { family: el.className, client: el.clientHeight, full: el.scrollHeight, count: rows.length, height: viewport.height, partial: partial?.height, first: rows[0]?.getBoundingClientRect().height, fraction: partial ? (viewport.bottom - partial.top) / partial.height : 0, scrollbar: getComputedStyle(el).scrollbarWidth, above: el.parentElement!.hasAttribute("data-scroll-above"), below: el.parentElement!.hasAttribute("data-scroll-below") };
    });
    assert.ok(Math.abs(layout.fraction - 0.5) < 0.02, `Show half a next item: ${JSON.stringify(layout)}`);
    assert.equal(layout.scrollbar, "none");
    assert.equal(layout.above, false);
    assert.equal(layout.below, true);
    await scroll.evaluate((el) => { el.scrollTop = 320; });
    await settle();
    const box = (await scroll.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + 5);
    assert.equal(await menu.evaluate((el) => getComputedStyle(el, "::before").opacity), "1");
    assert.equal(await menu.evaluate((el) => getComputedStyle(el, "::before").pointerEvents), "none");
    assert.ok(await scroll.evaluate((el) => { const rect = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + 5)); }), "The overlay must not block row input");
    await scroll.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await settle();
    const bottom = await scroll.evaluate((el) => el.scrollTop);
    await page.evaluate(() => { const update = document.createElement("p"); update.textContent = "Unrelated page update"; document.body.append(update); });
    await settle();
    assert.equal(await scroll.evaluate((el) => el.scrollTop), bottom, "Layout refresh must preserve manual scrolling");
    assert.equal(await menu.evaluate((el) => getComputedStyle(el, "::after").opacity), "0");
    await scroll.evaluate((el) => { while (el.children.length > 1) el.lastElementChild!.remove(); });
    await settle();
    assert.equal(await scroll.evaluate((el) => el.scrollHeight > el.clientHeight), false);
    assert.equal(await menu.evaluate((el) => el.hasAttribute("data-scroll-above") || el.hasAttribute("data-scroll-below")), false, "A fitting list needs no scroll shadow");
  }
  await page.evaluate(() => (window as Window & { stopDropdownScrolling: () => void }).stopDropdownScrolling());
  await page.close();
  console.log("dropdown scroll affordance browser self-check passed");
} finally {
  await browser.close();
}
