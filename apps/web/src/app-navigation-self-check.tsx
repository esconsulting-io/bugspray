import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { AppNavigation, sessionCanViewAdmin } from "./App.js";

assert.equal(sessionCanViewAdmin({ accessControl: true, authenticated: true }), true);
assert.equal(sessionCanViewAdmin({
  accessControl: true,
  authenticated: true,
  authMode: "cloudflare-access",
  user: { email: "admin@example.com", name: null, role: "admin" }
}), true);
assert.equal(sessionCanViewAdmin({
  accessControl: true,
  authenticated: true,
  authMode: "cloudflare-access",
  user: { email: "reviewer@example.com", name: null, role: "reviewer" }
}), false);

function renderNavigation(pathname: string, showAdmin = false) {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={[pathname]}>
      <AppNavigation showAdmin={showAdmin} />
    </MemoryRouter>
  );
}

const findingsNavigation = renderNavigation("/");
assert.doesNotMatch(findingsNavigation, />Findings</);
assert.doesNotMatch(findingsNavigation, />Settings</);
assert.match(findingsNavigation, /aria-label="Settings"/);
assert.match(findingsNavigation, /title="Settings"/);
assert.match(findingsNavigation, /href="\/settings"/);
assert.doesNotMatch(findingsNavigation, /aria-current="page"/);
assert.doesNotMatch(findingsNavigation, /href="\/admin"/);

const adminNavigation = renderNavigation("/admin", true);
assert.match(adminNavigation, /aria-label="Admin"/);
assert.match(adminNavigation, /title="Admin"/);
assert.match(adminNavigation, /href="\/admin"/);
assert.match(adminNavigation, /aria-current="page"/);

const settingsNavigation = renderNavigation("/settings");
const productsNavigation = renderNavigation("/products/p1");
assert.match(productsNavigation, /href="\/products"/);
assert.match(productsNavigation, />Catalog</);
assert.doesNotMatch(productsNavigation, />Products<|>Suites</);
assert.doesNotMatch(productsNavigation, /href="\/suite-inventory"/);
assert.match(renderNavigation("/suite-inventory"), /aria-current="page"/);
assert.match(productsNavigation, /aria-current="page"/);
assert.match(settingsNavigation, /aria-current="page"/);
assert.doesNotMatch(settingsNavigation, /\sbg-slate-100(?:\s|")/);

console.log("app navigation self-check passed");
