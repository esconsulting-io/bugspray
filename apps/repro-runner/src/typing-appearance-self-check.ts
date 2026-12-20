import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { prepareReproScript, runChildProcess } from "./index.js";

const fixture = `<!doctype html><style>
  body { margin:24px; background:white; }
  label { display:block; margin-top:12px; }
  input,textarea { box-sizing:border-box; display:block; width:400px; height:42px;
    padding:8px 12px; border:1px solid gray; font:16px/24px Arial,sans-serif; }
  #tall { height:66px; }
  #tabular { font:24px/32px Georgia,serif; font-variant-numeric:tabular-nums; height:60px; }
  #caps { font:20px/24px Arial,sans-serif; font-variant-caps:all-small-caps; }
  #number { font:13px/24px Arial,sans-serif; font-variant-numeric:tabular-nums; padding:4px 8px; }
  #plain::placeholder { font-style:italic; color:rgb(90, 100, 110); opacity:0.7; }
  textarea { height:80px; }
</style>
<label for="plain">Name</label><input id="plain" placeholder="Enter a name">
<label for="tall">Tall input</label><input id="tall" value="BEFORE">
<label for="tabular">Tabular typography</label><input id="tabular" value="100">
<label for="caps">Small caps</label><input id="caps" value="Before">
<label for="number">Numeric input</label><input id="number" type="number" value="15">
<label for="multiline">Multiline</label><textarea id="multiline">First line</textarea>
<label for="password">Password</label><input id="password" type="password">`;

const runDir = mkdtempSync(path.join(tmpdir(), "bugspray-typing-appearance-"));
try {
  const script = prepareReproScript(Buffer.from(String.raw`
    import { expect, test } from "@playwright/test";

    test("preserves field appearance throughout synthetic typing", async ({ page, context }) => {
      await page.goto("data:text/html," + encodeURIComponent(${JSON.stringify(fixture)}));
      const cdp = await context.newCDPSession(page);
      const { root } = await cdp.send("DOM.getDocument", { depth:-1, pierce:true });
      const findHost = (node) => {
        if ((node.attributes || []).includes("data-bugspray-video-cursor")) return node;
        for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) {
          const found = findHost(child);
          if (found) return found;
        }
      };
      const host = findHost(root);
      const { object } = await cdp.send("DOM.resolveNode", { backendNodeId:host.shadowRoots[0].backendNodeId });
      // Observe the real closed shadow root without changing the generated recorder.
      await cdp.send("Runtime.callFunctionOn", {
        objectId:object.objectId,
        functionDeclaration: function() {
          const root = this;
          window.typingChecks = { samples:[], active:"plain" };
          let previous = "";
          const sample = () => {
            const overlay = root.querySelector(".typing-overlay");
            const state = window.typingChecks;
            const target = document.getElementById(state.active);
            if (overlay) {
              const source = getComputedStyle(target);
              const style = getComputedStyle(overlay);
              const span = overlay.firstElementChild;
              const placeholder = span && getComputedStyle(span);
              const range = document.createRange();
              range.selectNodeContents(overlay);
              const text = range.getBoundingClientRect();
              const field = target.getBoundingClientRect();
              const row = {
                id:target.id, text:overlay.textContent, placeholder:Boolean(span),
                font:style.fontFamily, size:style.fontSize, variant:style.fontVariant,
                expectedFont:source.fontFamily, expectedSize:source.fontSize, expectedVariant:source.fontVariant,
                whiteSpace:style.whiteSpace, centerOffset:(text.top+text.height/2)-(field.top+field.height/2),
                placeholderColor:placeholder?.color, placeholderOpacity:placeholder?.opacity,
                placeholderStyle:placeholder?.fontStyle
              };
              const next = JSON.stringify(row);
              if (previous !== next) {
                state.samples.push(row);
                previous = next;
              }
            } else previous = "";
            requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);
        }.toString()
      });
      const settle = () => page.evaluate(() =>
        document.querySelector("[data-bugspray-video-cursor]").bugsprayVideoActionsFinished());
      for (const [id,value] of [
        ["plain","ALPHA"], ["tall","AFTER"], ["tabular","2500"],
        ["caps","After"], ["number","25"], ["multiline","First line\nSecond line"]
      ]) {
        await page.evaluate(id => { window.typingChecks.active=id; },id);
        await page.locator("#"+id).fill(value);
        await settle();
        await expect(page.locator("#"+id)).toHaveValue(value);
      }
      const samples = await page.evaluate(() => window.typingChecks.samples);
      for (const id of ["plain","tall","tabular","caps","number","multiline"]) {
        const rows=samples.filter(row => row.id===id && !row.placeholder && row.text);
        expect(rows.length,id+" must visibly animate").toBeGreaterThan(0);
        for (const row of rows) {
          expect(row.font,id+" font family").toBe(row.expectedFont);
          expect(row.size,id+" font size").toBe(row.expectedSize);
          expect(row.variant,id+" font variant").toBe(row.expectedVariant);
          if(id!=="multiline") expect(Math.abs(row.centerOffset),id+" vertical alignment").toBeLessThan(4);
        }
      }
      const initial=samples.find(row=>row.id==="plain");
      expect(initial.text).toBe("Enter a name");
      expect(initial.placeholderColor).toBe("rgb(90, 100, 110)");
      expect(initial.placeholderOpacity).toBe("0.7");
      expect(initial.placeholderStyle).toBe("italic");
      const typed=samples.find(row=>row.id==="plain" && row.text && row.text!=="Enter a name");
      expect(typed.placeholder).toBe(false);
      expect(samples.filter(row=>row.id==="multiline").every(row=>row.whiteSpace==="pre-wrap")).toBe(true);

      await page.evaluate(() => { window.typingChecks.active="password"; });
      await page.locator("#password").fill("fixture-only");
      await settle();
      expect(await page.evaluate(() => window.typingChecks.samples.some(row=>row.id==="password"))).toBe(false);
      const count=await page.locator("[data-bugspray-video-cursor]").getAttribute("data-bugspray-video-typing");
      await page.locator("#plain").focus();
      await page.keyboard.type(" native", { delay:80 });
      await settle();
      await expect(page.locator("#plain")).toHaveValue("ALPHA native");
      await expect(page.locator("[data-bugspray-video-cursor]")).toHaveAttribute("data-bugspray-video-typing",count);
    });
  `), "typing-appearance.spec.mjs", runDir);
  await runChildProcess([
    path.resolve("node_modules/@playwright/test/cli.js"), "test", script,
    "--config", path.resolve("playwright.repro.config.ts"), "--workers", "1"
  ], {
    QA_REPRO_USE_NATIVE_VIDEO: "1",
    QA_REPRO_TEST_DIR: runDir,
    QA_REPRO_OUTPUT_DIR: path.join(runDir, "output"),
    QA_REPRO_TIMEOUT_SECONDS: "120"
  }, { timeoutMs: 150_000, maxBufferBytes: 1024 * 1024, label: "Typing appearance regression" });
} finally {
  rmSync(runDir, { recursive: true, force: true });
}
console.log("typing appearance self-check passed");
