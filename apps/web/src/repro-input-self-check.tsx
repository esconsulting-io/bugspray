import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { chromium, expect } from "@playwright/test";
import postcss from "postcss";
import tailwindcss from "tailwindcss";
import { renderToStaticMarkup } from "react-dom/server";
import { ReproInput } from "./components/repro-input.js";

const values = [
  "Summarize renewal risks and draft a follow-up email with the account owner, next steps, and the upcoming renewal date.",
  "renewal_summary_for_the_customer_success_team_before_the_upcoming_quarterly_business_review",
  "Sam Rivera",
  "First line\nSecond line"
];
const markup = renderToStaticMarkup(<main className="text-sm leading-[22px] [overflow-wrap:anywhere]">
  {values.map((text, index) => <p key={text} data-case={index}><span data-prefix>Type </span><ReproInput text={text} /> into Name.</p>)}
</main>);
const utilities = await postcss([tailwindcss({ content: [{ raw: markup, extension: "html" }] })])
  .process("@tailwind base; @tailwind utilities;", { from: undefined });
const require = createRequire(import.meta.url);
const styles = fs.readFileSync(require.resolve("@useagentflow/ui/styles.css"), "utf8") + utilities.css;
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 800, height: 1000 } });
  await page.setContent(`<style>${styles}</style>${markup}`);
  for (const width of [240, 340, 540]) {
    await page.locator("main").evaluate((el, value) => { el.style.width = `${value}px`; }, width);
    for (const [index, value] of values.entries()) {
      await page.mouse.click(750, 950);
      const input = page.locator(`[data-case="${index}"]`).getByTestId("repro-input");
      const button = input.getByRole("button", { name: "Copy input text" });
      const geometry = await input.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const button = el.querySelector("button")!;
        const icon = button.getBoundingClientRect();
        const code = el.querySelector("code")!;
        const range = document.createRange();
        range.selectNodeContents(code);
        const lines = Array.from(range.getClientRects());
        const lastLine = lines.filter((line) => line.width > 0).at(-1)!;
        const prefix = el.parentElement!.querySelector("[data-prefix]")!.getBoundingClientRect();
        return {
          startsInline: lines[0].top < prefix.bottom && lines[0].bottom > prefix.top,
          iconOverTextEnd: Math.abs(icon.right - lastLine.right) <= 1 && icon.left < lastLine.right && icon.top < lastLine.bottom && icon.bottom > lastLine.top,
          shortValueWidth: box.width - code.getBoundingClientRect().width,
          x: lines[0].left + Math.min(8, lines[0].width / 2),
          y: lines[0].top + lines[0].height / 2
        };
      });
      // A long unbroken token can naturally start on the next line before wrapping.
      if (/\s/.test(value)) assert.equal(geometry.startsInline, true, "Words that fit beside the instruction must remain inline");
      assert.equal(geometry.iconOverTextEnd, true, "The copy icon must overlay the end of the last text line");
      if (index === 2) assert.ok(geometry.shortValueWidth <= 9, "The icon must not reserve space beside a short value");
      await expect(input.locator("code")).toHaveText(value, { useInnerText: false });
      await page.mouse.move(geometry.x, geometry.y);
      await expect(button).toHaveCSS("opacity", "1");
      await button.click();
      await page.mouse.move(750, 950);
      await expect(button).toHaveCSS("opacity", "0");
      await button.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await expect(button).toBeFocused();
      await expect(button).toHaveCSS("opacity", "1");
      await page.keyboard.press("Tab");
    }
  }
  console.log("repro input wrapping browser self-check passed");
} finally {
  await browser.close();
}
