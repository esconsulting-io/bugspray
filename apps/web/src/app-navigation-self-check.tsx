import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { AppNavigation } from "./App.js";

function renderNavigation(pathname: string) {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={[pathname]}>
      <AppNavigation />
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

const settingsNavigation = renderNavigation("/settings");
assert.match(settingsNavigation, /aria-current="page"/);
assert.doesNotMatch(settingsNavigation, /\sbg-slate-100(?:\s|")/);

console.log("app navigation self-check passed");
