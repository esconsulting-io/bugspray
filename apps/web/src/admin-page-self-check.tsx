import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { previewAdminMetrics as metrics } from "../../shared/admin-metrics.fixture.js";
import { AdminDashboard } from "./admin-page.js";

const dashboard = renderToStaticMarkup(<AdminDashboard metrics={metrics} refreshing={false} onRefresh={() => {}} />);
assert.match(dashboard, /Admin dashboard/);
assert.match(dashboard, /Degraded/);
assert.match(dashboard, /R2 storage/);
assert.match(dashboard, /1\.5 KB/);
assert.match(dashboard, /Platform retries/);
assert.match(dashboard, /Cloudflare Billing/);
assert.match(dashboard, /data-testid="admin-dashboard"/);

console.log("admin page self-check passed");
