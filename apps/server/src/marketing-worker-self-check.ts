import assert from "node:assert/strict";
import { handleMarketingRequest } from "../../../cloudflare/marketing-worker.js";

const assetRequests: Request[] = [];
const bindings = {
  ASSETS: {
    async fetch(request: Request) {
      assetRequests.push(request);
      return new Response("<h1>marketing</h1>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" }
      });
    }
  }
};

const page = await handleMarketingRequest(new Request("https://bugspray.io/proof?source=test"), bindings);
assert.equal(page.status, 200);
assert.equal(await page.text(), "<h1>marketing</h1>");
assert.equal(assetRequests.length, 1);
assert.equal(assetRequests[0]?.url, "https://bugspray.io/proof?source=test");
assert.equal(page.headers.get("X-Bugspray-Surface"), "marketing");
assert.equal(page.headers.get("X-Content-Type-Options"), "nosniff");
assert.equal(page.headers.get("X-Frame-Options"), "DENY");
assert.match(page.headers.get("Content-Security-Policy") || "", /script-src 'none'/);

const head = await handleMarketingRequest(
  new Request("https://bugspray.io/", { method: "HEAD" }),
  bindings
);
assert.equal(head.status, 200);
assert.equal(assetRequests.at(-1)?.method, "HEAD");

const alias = await handleMarketingRequest(
  new Request("https://www.bugspray.io/standard?source=www"),
  bindings
);
assert.equal(alias.status, 308);
assert.equal(alias.headers.get("Location"), "https://bugspray.io/standard?source=www");
assert.equal(alias.headers.get("X-Bugspray-Surface"), "marketing");
assert.equal(assetRequests.length, 2);

const wrongHost = await handleMarketingRequest(new Request("https://acme.bugspray.io/"), bindings);
assert.equal(wrongHost.status, 421);
assert.deepEqual(await wrongHost.json(), {
  error: "The request host does not match the Bugspray marketing deployment."
});
assert.equal(assetRequests.length, 2);

const unsupportedMethod = await handleMarketingRequest(
  new Request("https://bugspray.io/", { method: "POST" }),
  bindings
);
assert.equal(unsupportedMethod.status, 405);
assert.equal(unsupportedMethod.headers.get("Allow"), "GET, HEAD");
assert.equal(assetRequests.length, 2);

console.log("marketing worker self-check passed");
