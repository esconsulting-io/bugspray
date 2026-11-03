import { WorkflowResults } from "./catalog-workflow-browser.js";
import { ArchiveBanner, EntityActions } from "./catalog-entity-actions.js";
import { productSchema } from "../../shared/catalog.js";
import { WorkflowActions } from "./catalog-workflow-actions.js";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { createProductSchema, workflowContentSchema } from "../../shared/catalog.js";
import { ApiError } from "./api.js";
import { WorkflowDefinitionView } from "./catalog-workflow-page.js";
import { workflowDetailSchema, createProductWorkflowSchema } from "../../shared/catalog.js";
import { ProductForm, ProductsView, AreasView } from "./catalog-page.js";

const empty = renderToStaticMarkup(<MemoryRouter><ProductsView data={{ items: [], nextCursor: null, capabilities: { canCreateProduct: false, canUpdateProduct: false, canCreateArea: false, canUpdateArea: false } }} /></MemoryRouter>);
assert.match(empty, /No products yet/);
assert.doesNotMatch(empty, /Last tested|QA status/);
const form = renderToStaticMarkup(<ProductForm onClose={() => {}} onSaved={() => {}} />);
assert.match(form.replace(/<[^>]*>/g, " "), /Description\s+Optional/);
assert.match(form, /maxLength="200"/i);
assert.equal(createProductSchema.safeParse({ name: " ", requestId: "test" }).success, false);
assert.equal(workflowContentSchema.safeParse({ name: "Minimal", behavior: "Open", expectedResult: "Visible" }).success, true);
assert.equal(workflowContentSchema.safeParse({ name: "Large", behavior: "Open", expectedResult: "Visible", steps: Array(100).fill("x".repeat(2000)) }).success, true);
assert.equal(workflowContentSchema.safeParse({ name: "Large", behavior: "Open", expectedResult: "Visible", steps: Array(100).fill("界".repeat(2000)) }).success, false);
const areaEmpty = renderToStaticMarkup(<MemoryRouter><AreasView data={{ items: [], nextCursor: null, capabilities: { canCreateProduct: false, canUpdateProduct: false, canCreateArea: false, canUpdateArea: false } }} /></MemoryRouter>);
assert.match(areaEmpty, /No areas yet/);
assert.doesNotMatch(areaEmpty, /QA status|Last tested/);
const areaForm = renderToStaticMarkup(<ProductForm areaProductId="parent" onClose={() => {}} onSaved={() => {}} />);
assert.match(areaForm, /Create area/);
assert.match(areaForm.replace(/<[^>]*>/g, " "), /Description\s+Optional/);
const error = new ApiError("Keep this message", 409, { code: "version_conflict", conflict: { currentVersion: 2 } });
assert.equal(error.message, "Keep this message");
assert.equal(error.response.conflict?.currentVersion, 2);
console.log("Catalog presentation, optional content, validation limits and typed conflicts passed");

const definition = { id: "definition-stable", workflowId: "workflow-stable", sequence: 1, name: "Minimal workflow", behavior: "Open <account>\n  literally", expectedResult: "Visible", prerequisites: null, steps: [], videos: [], author: "fixture", createdAt: "2026-11-03T00:00:00Z" };
const workflow = workflowDetailSchema.parse({ id: definition.workflowId, productId: "product", areaId: "area", productName: "Product", areaName: "Account", name: definition.name, definitionId: definition.id, sequence: 1, ownArchivedAt: null, effectiveArchived: false, version: 1, author: "fixture", createdAt: definition.createdAt, updatedAt: definition.createdAt, url: "https://qa.example/products/product/workflows/workflow-stable", capabilities: { canCreateProduct: false, canUpdateProduct: false }, definition });
const detail = renderToStaticMarkup(<MemoryRouter><WorkflowDefinitionView workflow={workflow} /></MemoryRouter>);
assert.match(detail, /Behavior/); assert.match(detail, /Expected result/); assert.match(detail, /definition-stable/); assert.match(detail, /No QA results/);
assert.doesNotMatch(detail, /Ordered steps|Prerequisites|Last tested|Upload|Run test/);
assert.equal(createProductWorkflowSchema.parse({ requestId: "save", name: "Name", behavior: "  Literal  ", expectedResult: " Visible ", steps: [" Keep "] }).steps[0], " Keep ");
assert.equal(createProductWorkflowSchema.safeParse({ requestId: "save", name: "Name", behavior: "  ", expectedResult: "Visible" }).success, false);

const historical = renderToStaticMarkup(<MemoryRouter><WorkflowDefinitionView workflow={{ ...workflow, definitionId: "newer", sequence: 2, version: 8 }} definition={definition} /></MemoryRouter>);
assert.match(historical, /Saved version 1/);
assert.match(historical, /definitionId=definition-stable/);
assert.match(historical, /Copy saved version link/);
assert.doesNotMatch(historical, /Saved version 2/);

const readerActions = renderToStaticMarkup(<WorkflowActions workflow={workflow} onSaved={() => {}} />);
assert.equal(readerActions, "");
const authorActions = renderToStaticMarkup(<WorkflowActions workflow={{ ...workflow, capabilities: { ...workflow.capabilities, canMoveWorkflow: true, canArchiveWorkflow: true } }} onSaved={() => {}} />);
assert.match(authorActions, /Workflow actions/);

const archivedProduct = productSchema.parse({ id: "p", name: "Product", description: null, ownArchivedAt: "now", effectiveArchived: true, version: 2, author: "fixture", createdAt: "now", updatedAt: "now", url: "https://qa.example/products/p", capabilities: { canCreateProduct: false, canUpdateProduct: false } });
assert.match(renderToStaticMarkup(<ArchiveBanner record={archivedProduct} />), /individually archived/);
assert.match(renderToStaticMarkup(<ArchiveBanner record={{ ...archivedProduct, ownArchivedAt: null, archivedAncestors: [{ id: "p", kind: "product", name: "Parent" }] }} />), /Hidden by archived product/);
assert.equal(renderToStaticMarkup(<EntityActions record={archivedProduct} onSaved={() => {}} />), "");
assert.match(renderToStaticMarkup(<EntityActions record={{ ...archivedProduct, capabilities: { ...archivedProduct.capabilities, canRestoreProduct: true } }} onSaved={() => {}} />), /Restore product/);

const noMatches = renderToStaticMarkup(<MemoryRouter><WorkflowResults data={{ items: [], nextCursor: null }} filtered canAuthor={false} onChanged={() => {}} /></MemoryRouter>);
assert.match(noMatches, /No matching workflows/);
const noActive = renderToStaticMarkup(<MemoryRouter><WorkflowResults data={{ items: [], nextCursor: null }} filtered={false} canAuthor={false} onChanged={() => {}} /></MemoryRouter>);
assert.match(noActive, /No active workflows/);
assert.match(noActive, /Include archived/);
