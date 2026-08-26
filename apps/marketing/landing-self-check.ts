import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const pageUrl = new URL("./index.html", import.meta.url);
const stylesheetUrls = ["foundation.css", "marketing.css", "responsive.css"].map(
  fileName => new URL(`./src/${fileName}`, import.meta.url)
);
const [html, ...stylesheets] = await Promise.all([
  readFile(pageUrl, "utf8"),
  ...stylesheetUrls.map(stylesheetUrl => readFile(stylesheetUrl, "utf8"))
]);
const stylesheet = stylesheets.join("\n");

assert.match(html, /<html lang="en">/);
assert.match(html, /<title>[^<]*Bugspray[^<]*<\/title>/);
assert.match(html, /<meta\s+name="description"\s+content="[^"]+"\s*\/?>/);
assert.match(html, /<link\s+rel="canonical"\s+href="https:\/\/bugspray\.io\/"\s*\/?>/);
assert.match(html, /src="\/bugspray_logo\.svg"/);
for (const fileName of ["foundation.css", "marketing.css", "responsive.css"]) {
  assert.match(html, new RegExp(`href="/src/${fileName.replace(".", "\\.")}"`));
}
assert.match(html, /data-testid="see-verified-finding"/);
assert.match(html, /data-testid="request-access"/);
assert.match(html, /data-testid="open-syncly-workspace"/);
assert.match(html, /href="https:\/\/www\.syncly\.io\/contact-us"/);
assert.match(html, /href="https:\/\/syncly\.bugspray\.io\/"/);
assert.match(html, /QA inbox for agents/);
assert.match(html, /verified, reproducible findings/i);
assert.match(html, /What qualifies as verified/);
assert.doesNotMatch(html, /http-equiv="refresh"|window\.location|location\.href/i);
assert.doesNotMatch(html, /<script\b/i);

const ids = new Set(Array.from(html.matchAll(/\bid="([^"]+)"/g), ([, id]) => id));
const fragmentLinks = Array.from(html.matchAll(/href="#([^"]+)"/g), ([, id]) => id);
assert(fragmentLinks.length >= 4, "Expected multiple in-page navigation links.");
for (const fragment of fragmentLinks) {
  assert(ids.has(fragment), `Missing target for in-page link #${fragment}.`);
}

assert((html.match(/<details\b/g) || []).length >= 3, "Expected inspectable static proof details.");
assert.match(stylesheet, /:focus-visible/);
assert.match(stylesheet, /prefers-reduced-motion:\s*reduce/);
assert.match(stylesheet, /@media\s*\(max-width:\s*720px\)/);

console.log("marketing landing self-check passed");
