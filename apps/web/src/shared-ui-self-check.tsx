import assert from "node:assert/strict";
import { AFTable } from "@useagentflow/ui/react/primitives";
import { renderToStaticMarkup } from "react-dom/server";
import { Button, MenuSelect, Table, Toggle } from "./components/ui.js";

const table = renderToStaticMarkup(<Table
  columns={[{ key: "description", label: "Activity" }]}
  rows={Array.from({ length: 12 }, (_, index) => ({ description: <a href={`/findings/${index + 1}`}>Finding {index + 1}</a> }))}
/>);
assert.equal((table.match(/<tr class=/g) || []).length, 12);
assert.match(table, /href="\/findings\/12"/);
assert.doesNotMatch(table, /afui-data-table__pagination|type="search"/);
const sortedTable = renderToStaticMarkup(<AFTable
  columns={[{ key: "title", label: "Title" }]}
  rows={[{ title: "Finding" }]}
  sorting={[{ id: "title", desc: true }]}
  onSortChange={() => {}}
/>);
assert.match(sortedTable, /aria-sort="descending"/);
assert.equal((sortedTable.match(/data-name="arrow-up"/g) || []).length, 1);
assert.doesNotMatch(sortedTable, /data-name="chevron-down"/);
assert.match(renderToStaticMarkup(<Button>Run</Button>), /type="button"/);
const select = renderToStaticMarkup(<MenuSelect aria-label="Finding status" value="open" options={[{ value: "open", label: "Open" }]} onValueChange={() => {}} />);
assert.match(select, /aria-label="Finding status"/);
assert.match(select, /class="sr-only">Finding status: <\/span>/);
assert.match(renderToStaticMarkup(<Toggle id="feature-toggle" label="Feature" checked={false} />), /<label[^>]*id="feature-toggle"><input role="switch"/);
console.log("shared UI self-check passed");
