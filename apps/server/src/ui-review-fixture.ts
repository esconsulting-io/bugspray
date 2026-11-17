import express from "express";
import { uiReviewProjectsSchema } from "../../shared/ui-review.js";

export const spaRevision = "b2ccf879d4086f22637bb3eb67e4ced3bd0b1836";
const acornRevision = "248247c084cc7cd5285e717228461bc7bbf7e43e";
const catalogRule = {
  url: `https://github.com/SynclyUS/snc-spa/blob/${spaRevision}/.agents/skills/index-table-ui/SKILL.md#accepted-pattern-catalog-row-interaction`,
  revision: spaRevision
};
export const uiReviewFixtureProjects = uiReviewProjectsSchema.parse([
  { id: "service-catalog", rules: [
    { id: "row-opens-record", scope: "catalog", method: "browser", topics: ["row activation"],
      criterion: "An actionable catalog row opens its record when clicked.", source: catalogRule,
      probes: [{ id: "row-click-detail", state: "visible", before: false, after: true }] },
    { id: "keyboard-opens-record", scope: "catalog", method: "browser",
      criterion: "Keyboard activation opens the same record.", source: catalogRule,
      probes: [{ id: "keyboard-detail", state: "visible", before: false, after: true }] },
    { id: "native-link-behavior", scope: "catalog", method: "unsupported",
      criterion: "Preserve native link behavior for URL navigation.", source: catalogRule,
      reason: "This review has no modified-click or context-menu probe." }
  ] },
  { id: "delivery-settings", rules: [
    { id: "dialog-restores-focus", scope: "settings", method: "browser",
      criterion: "Accepted dialog closure returns focus to its available opening control.",
      source: {
        url: `https://github.com/esconsulting-io/agentflow-ui-neutral/blob/${acornRevision}/apps/docs/src/content/docs/components/dialog.mdx#focus-and-return`,
        revision: acornRevision
      },
      probes: [
        { id: "dialog-dismissed", state: "visible", before: true, after: false },
        { id: "launcher-focus", state: "focused", before: false, after: true }
      ] },
    { id: "helper-adds-information", scope: "settings", method: "judge",
      criterion: "Visible helper text should add needed information beyond the heading, field label, control affordance and visible state. Fail when the helper only repeats information already clear from that UI.",
      source: {
        url: `https://github.com/esconsulting-io/agentflow-ui-neutral/blob/${acornRevision}/context/product-design/information-clarity.md#use-concise-specific-copy`,
        revision: acornRevision
      },
      requiredText: ["heading", "label", "control", "helper"] }
  ] }
]);

export const uiReviewFixtureApp = express();
uiReviewFixtureApp.get("/", (_req, res) => {
  res.type("html").send(`<!doctype html><title>UI review scenarios</title><h1>UI review scenarios</h1>
    <ul><li><a href="/catalog/working">Catalog with working row click</a></li>
    <li><a href="/catalog/broken">Catalog with inert row body</a></li>
    <li><a href="/settings/working">Settings with focus return and useful helper copy</a></li>
    <li><a href="/settings/broken">Settings with lost focus and redundant helper copy</a></li></ul>`);
});
uiReviewFixtureApp.get("/catalog/:variant", (req, res) => {
  const working = req.params.variant === "working";
  res.type("html").send(`<!doctype html><title>Service catalog</title>
    <h1>Service catalog</h1><table><tbody><tr ${working ? 'onclick="location.href=\'/details\'"' : ""}>
    <td><a href="/details">Inbound webhooks</a></td><td>Production</td></tr></tbody></table>`);
});
uiReviewFixtureApp.get("/details", (_req, res) => res.type("html").send("<h1>Inbound webhooks details</h1>"));
uiReviewFixtureApp.get("/settings/:variant", (req, res) => {
  const working = req.params.variant === "working";
  res.type("html").send(`<!doctype html><title>Delivery settings</title>
    <button id="edit" onclick="editor.showModal()">Edit delivery settings</button>
    <button id="other">Delivery history</button>
    <dialog id="editor" aria-labelledby="title" ${working ? "" : 'onclose="other.focus()"'}><h1 id="title">Delivery settings</h1>
      <form method="dialog">
        <label for="retry">Retry limit</label><input id="retry" type="number" aria-describedby="helper" autofocus>
        <p id="helper">${working ? "Enter 0 to disable retries. The maximum is 10." : "Enter a retry limit."}</p>
        <button>Done</button>
      </form>
    </dialog>`);
});
