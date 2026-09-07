import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import type { TenantMember, TenantRole } from "@shared/types";
import { TenantMemberControls } from "./components/tenant-access-card.js";

const member = (role: TenantRole): TenantMember => ({
  email: `${role}@example.com`,
  role,
  createdAt: "2026-08-29T04:00:00.000Z",
  updatedAt: "2026-08-29T04:00:00.000Z"
});
const renderControls = (role: TenantRole) => renderToStaticMarkup(
  <TenantMemberControls member={member(role)} busy={false} onUpdate={() => {}} onRemove={() => {}} />
);

for (const role of ["owner", "admin"] as const) {
  const elevatedControls = renderControls(role);
  assert.match(elevatedControls, /Developer managed/);
  assert.doesNotMatch(elevatedControls, /aria-haspopup="listbox"|Remove /);
}
for (const role of ["reviewer", "read_only"] as const) {
  const productControls = renderControls(role);
  assert.match(productControls, /aria-haspopup="listbox"/);
  assert.match(productControls, new RegExp(`Remove ${role}@example\\.com`));
  assert.doesNotMatch(productControls, /Developer managed/);
}

console.log("tenant access card self-check passed");
