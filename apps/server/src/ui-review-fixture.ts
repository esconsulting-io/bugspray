import express from "express";
import { canonicalProbes, designRuleManifestSchema } from "../../shared/design-rules.js";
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

/** A contract-version-1 manifest shaped like the Acorn one (same probe ids and expectations). */
export const fixtureManifestCommit = "cd6ec2510000000000000000000000000000beef";
export const fixtureManifestSource = { repository: "esconsulting-io/agentflow-ui-neutral", repositoryId: 4242, path: "context/product-design/rules.json" };
export const uiReviewFixtureManifest = designRuleManifestSchema.parse({
  version: 1,
  owner: "acorn-ui",
  rules: [
    { id: "workflows/actionable-row-opens-record", summary: "Opening a record works from the row, by keyboard, and not from cell controls.",
      source: "examples/workflows/collection-detail.md#keep-the-path-usable-with-keyboard-and-limited-space", priority: "P1", enforcement: "probe",
      appliesTo: { components: ["Table", "DataTable"], surfaces: ["table", "collection"] },
      // Same expectations as the Acorn manifest; the real-manifest check guards against drift.
      probe: { id: "row-opens-record", steps: "Click a row cell, Tab+Enter on its opening control, activate a cell control.",
        expect: [...canonicalProbes["row-opens-record"].expect] } },
    { id: "workflows/irreversible-action-requires-confirmation", summary: "Irreversible actions ask for confirmation first.",
      source: "workflows.md#state-what-commits-and-what-closing-means", priority: "P1", enforcement: "probe",
      appliesTo: { components: ["Button", "ConfirmationDialog"], surfaces: ["table", "dialog"] },
      probe: { id: "destructive-opens-confirmation", steps: "Activate a delete action; the record remains until confirmed.", expect: [
        { observation: "confirm-dialog", state: "visible", before: false, after: true },
        { observation: "target-record", state: "present", before: true, after: true }
      ] } },
    { id: "composition/dismissal-returns-focus-to-opener", summary: "Dismissal returns focus to the launcher.",
      source: "composition.md#use-native-semantics-and-accessible-interaction", priority: "P1", enforcement: "probe",
      appliesTo: { components: ["Dialog"], surfaces: ["dialog", "settings"] },
      probe: { id: "dismiss-returns-focus", steps: "Open from the launcher with the keyboard, then dismiss.",
        expect: [{ observation: "launcher", state: "focused", before: false, after: true }] } },
    { id: "layout/no-workspace-horizontal-overflow", summary: "The workspace never scrolls horizontally.",
      source: "layout.md#choose-scroll-boundaries-and-keep-actions-reachable", priority: "P1", enforcement: "probe",
      appliesTo: { surfaces: ["table"], css: true },
      probe: { id: "no-horizontal-overflow", steps: "Render at 360px.", expect: [{ observation: "workspace-horizontal-scroll", state: "present", before: false, after: false }] } },
    { id: "information-clarity/destructive-action-names-target-and-consequence", summary: "Destructive confirmations name the target and the consequence.",
      source: "information-clarity.md#lead-with-the-decision-and-name-the-action", priority: "P1", enforcement: "judge",
      appliesTo: { components: ["ConfirmationDialog"], surfaces: ["dialog", "table"] },
      judge: { criterion: "The destructive action label and confirmation identify what will be affected and state the consequence beside the decision. Flag \"Are you sure?\" without a target or consequence.",
        requiredText: ["action-label", "confirmation-body"], requiredImages: ["confirmation"],
        appliesWhen: "Does the visible UI ask the user to confirm a destructive action, such as deleting a record?" } },
    { id: "information-clarity/helper-text-adds-information", summary: "Helper text adds information the label does not.",
      source: "information-clarity.md#use-concise-specific-copy", priority: "P3", enforcement: "judge",
      appliesTo: { components: ["FormField"], surfaces: ["settings", "form"] },
      judge: { criterion: "Visible helper text should add needed information beyond the heading, field label, control affordance and visible state. Fail when the helper only repeats information already clear from that UI.",
        requiredText: ["heading", "label", "control", "helper"] } },
    { id: "visual-design/approved-palette-only", summary: "Use only the approved palette.", source: "visual-design.md#use-only-the-approved-palette",
      priority: "P1", enforcement: "lint", appliesTo: { css: true }, lint: { tool: "stylelint", rule: "acorn/no-raw-color" } },
    { id: "composition/native-link-and-button-semantics", summary: "Use native links and buttons.", source: "composition.md#use-native-semantics-and-accessible-interaction",
      priority: "P1", enforcement: "lint", appliesTo: { paths: ["src/**/*.vue", "src/**/*.ts"] }, lint: { tool: "eslint", rule: "acorn/no-click-only-element" } },
    { id: "workflows/inventory-required-behaviors-first", summary: "Inventory required behaviors before changing a surface.",
      source: "workflows.md#required-behavior-first-workflow", priority: "P1", enforcement: "agent",
      agent: { check: "List required information, actions, commits, feedback, recovery and keyboard behavior, then flag anything removed." } }
  ]
});

export const uiReviewFixtureManifestProjects = uiReviewProjectsSchema.parse([
  { id: "acorn-app", manifests: [fixtureManifestSource], clefMinConfidence: 0.75 },
  // Pinned commit for a repository the agent does not have checked out.
  { id: "acorn-pinned", manifests: [{ ...fixtureManifestSource, commit: fixtureManifestCommit }] }
]);

export const uiReviewFixtureApp = express();
uiReviewFixtureApp.get("/", (_req, res) => {
  res.type("html").send(`<!doctype html><title>UI review scenarios</title><h1>UI review scenarios</h1>
    <ul><li><a href="/catalog/working">Catalog with working row click</a></li>
    <li><a href="/catalog/broken">Catalog with inert row body</a></li>
    <li><a href="/settings/working">Settings with focus return and useful helper copy</a></li>
    <li><a href="/settings/broken">Settings with lost focus and redundant helper copy</a></li>
    <li><a href="/records/working">Records with delete confirmation</a></li>
    <li><a href="/records/broken">Records that delete without confirmation</a></li></ul>`);
});
uiReviewFixtureApp.get("/catalog/:variant", (req, res) => {
  const working = req.params.variant === "working";
  res.type("html").send(`<!doctype html><title>Service catalog</title>
    <h1>Service catalog</h1><table><tbody><tr ${working ? 'onclick="location.href=\'/details\'"' : ""}>
    <td><a href="/details">Inbound webhooks</a></td><td>Production</td>
    <td><button role="switch" aria-checked="false" aria-label="Paused for Inbound webhooks"
      onclick="event.stopPropagation(); this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true'))">Paused</button></td>
    </tr></tbody></table>`);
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
uiReviewFixtureApp.get("/records/:variant", (req, res) => {
  const working = req.params.variant === "working";
  res.type("html").send(`<!doctype html><title>Webhooks</title><h1>Webhooks</h1>
    <table><tbody><tr id="record"><td>Inbound webhooks</td><td>
      <button id="delete" onclick="${working ? "confirmDelete.showModal()" : "record.remove()"}">Delete</button></td></tr></tbody></table>
    <dialog id="confirmDelete" aria-labelledby="confirm-title"><h2 id="confirm-title">Delete Inbound webhooks?</h2>
      <p id="confirm-body">This permanently deletes the webhook and its 3 delivery logs. You cannot undo this.</p>
      <form method="dialog"><button>Cancel</button><button value="delete" onclick="record.remove()">Delete webhook</button></form>
    </dialog>`);
});
// Failed load: the working region tells a failed request from an empty result and offers a retry.
uiReviewFixtureApp.get("/dismissal/:variant", (req, res) => {
  const duplicate = req.params.variant === "broken";
  const onlyClose = req.params.variant === "only-close";
  res.type("html").send(`<!doctype html><title>Delivery preferences</title>
    <label>Draft delivery schedule <input id="draft" value="Every two weeks"></label>
    <p>Saved schedule <output id="saved">Weekly</output></p>
    <p>Delivery status <output id="status">Running</output></p>
    <dialog id="decision" aria-label="Review delivery changes">
      <button id="close" aria-label="Close">×</button>
      ${onlyClose ? "" : `<button id="apply">Apply changes</button>
      <button id="discard">Discard edits</button>
      <button id="cancel">Cancel delivery</button>
      <button id="review">Review recipients</button>
      <a id="history" href="/details">View delivery history</a>`}
    </dialog>
    <dialog id="recipients" aria-label="Confirm recipients">Send to the project team?</dialog>
    <script>
      const decision = document.querySelector("#decision");
      const draft = document.querySelector("#draft");
      const saved = document.querySelector("#saved");
      const status = document.querySelector("#status");
      document.querySelector("#close").onclick = () => decision.close();
      ${onlyClose ? "" : `document.querySelector("#apply").onclick = () => {
        ${duplicate ? "" : "saved.textContent = draft.value;"}
        decision.close();
      };
      document.querySelector("#discard").onclick = () => { draft.value = saved.textContent; decision.close(); };
      document.querySelector("#cancel").onclick = () => { status.textContent = "Canceled"; decision.close(); };
      document.querySelector("#review").onclick = () => { decision.close(); document.querySelector("#recipients").showModal(); };`}
      decision.showModal();
    </script>`);
});
uiReviewFixtureApp.get("/api/sources", (_req, res) => res.json([]));
uiReviewFixtureApp.get("/sources/:variant", (req, res) => {
  const working = req.params.variant === "working";
  res.type("html").send(`<!doctype html><title>Sources</title><h1>Sources</h1><main id="region" aria-busy="true"></main>
    <script>
      fetch("/api/sources").then(r => r.json()).then(items => {
        region.innerHTML = items.length ? "" : '<p id="empty">No sources yet.</p>';
      }, () => {
        region.innerHTML = ${working ? `'<div role="alert" id="error">Sources could not be loaded. <button>Retry</button></div>'` : `'<p id="empty">No sources yet.</p>'`};
      }).finally(() => region.removeAttribute("aria-busy"));
    </script>`);
});
// Horizontal overflow: the broken workspace has a fixed-width toolbar that cannot shrink below 720px.
uiReviewFixtureApp.get("/workspace/:variant", (req, res) => {
  const working = req.params.variant === "working";
  res.type("html").send(`<!doctype html><title>Workspace</title><meta name="viewport" content="width=device-width">
    <style>body{margin:0} #workspace{overflow-x:auto} .toolbar{display:flex;flex-wrap:${working ? "wrap" : "nowrap"};gap:8px}
      .toolbar button{${working ? "" : "min-width:240px;"}flex:0 0 auto}</style>
    <div id="workspace"><div class="toolbar"><button>Filter sources</button><button>Sort by name</button><button>Export all records</button></div></div>`);
});
