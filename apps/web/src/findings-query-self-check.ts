import assert from "node:assert/strict";
import { readFindingsQuery, sideFindingsParams } from "./App.js";

assert.equal(sideFindingsParams("newest", 1).toString(), "sort=createdAt&direction=desc&page=1");
assert.equal(sideFindingsParams("oldest", 2).toString(), "sort=createdAt&direction=asc&page=2");
assert.equal(sideFindingsParams("severity_desc", 3).toString(), "sort=severity&direction=desc&page=3");
assert.equal(sideFindingsParams("unknown", 1).toString(), "sort=createdAt&direction=desc&page=1");

const query = readFindingsQuery(new URLSearchParams(
  "sort=severity&direction=asc&excludeStatus=open&excludeStatus=fixed&excludeSeverity=Low&excludeSeverity=Critical&includeTag=pagination&excludeTag=sample&lastRepro=queued&q=Pagination&page=2"
));
assert.deepEqual(
  {
    sort: query.sortField,
    direction: query.sortDirection,
    excludedStatuses: query.excludedStatuses,
    excludedSeverities: query.excludedSeverities,
    includedTags: query.includedTags,
    excludedTags: query.excludedTags,
    lastRepro: query.lastRepro,
    q: query.q,
    page: query.page
  },
  {
    sort: "severity",
    direction: "asc",
    excludedStatuses: ["open", "fixed"],
    excludedSeverities: ["Low", "Critical"],
    includedTags: ["pagination"],
    excludedTags: ["sample"],
    lastRepro: "queued",
    q: "Pagination",
    page: 2
  }
);
assert.equal(
  query.canonicalParams.toString(),
  "sort=severity&direction=asc&excludeStatus=open&excludeStatus=fixed&excludeSeverity=Low&excludeSeverity=Critical&includeTag=pagination&excludeTag=sample&lastRepro=queued&q=Pagination&page=2"
);

const defaults = readFindingsQuery(new URLSearchParams("sort=createdAt&direction=desc&page=1"));
assert.equal(defaults.canonicalParams.toString(), "");
assert.equal(readFindingsQuery(new URLSearchParams("sort=severity&direction=desc&page=1")).canonicalParams.toString(), "sort=severity");
assert.equal(readFindingsQuery(new URLSearchParams("sort=updatedAt&direction=desc&page=1")).canonicalParams.toString(), "sort=updatedAt");
assert.equal(readFindingsQuery(new URLSearchParams("sort=createdAt&direction=asc&page=1")).canonicalParams.toString(), "direction=asc");
assert.equal(readFindingsQuery(new URLSearchParams("sort=createdAt&direction=desc&page=2")).canonicalParams.toString(), "page=2");
assert.equal(
  readFindingsQuery(new URLSearchParams("status=open&severity=Critical")).canonicalParams.toString(),
  "excludeStatus=needs_review&excludeStatus=in_progress&excludeStatus=fixed&excludeStatus=dismissed&excludeStatus=duplicate&excludeSeverity=Low&excludeSeverity=Medium&excludeSeverity=High"
);

const invalid = readFindingsQuery(new URLSearchParams(
  "sort=unknown&direction=sideways&excludeStatus=unknown&excludeSeverity=Unknown&includeTag=%20ui%20&includeTag=UI&lastRepro=unknown&page=0"
));
assert.deepEqual(
  {
    sort: invalid.sortField,
    direction: invalid.sortDirection,
    excludedStatuses: invalid.excludedStatuses,
    excludedSeverities: invalid.excludedSeverities,
    includedTags: invalid.includedTags,
    lastRepro: invalid.lastRepro,
    page: invalid.page,
    canonical: invalid.canonicalParams.toString()
  },
  {
    sort: "createdAt",
    direction: "desc",
    excludedStatuses: [],
    excludedSeverities: [],
    includedTags: ["ui"],
    lastRepro: "",
    page: 1,
    canonical: "includeTag=ui"
  }
);

console.log("findings query self-check passed");
