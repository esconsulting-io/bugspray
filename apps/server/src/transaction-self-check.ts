import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { inTransaction } from "./utils.js";

const db = new DatabaseSync(":memory:");
try {
  db.exec("PRAGMA foreign_keys = ON; CREATE TABLE records (id INTEGER PRIMARY KEY)");
  for (const [index, begin] of (["BEGIN", "BEGIN IMMEDIATE"] as const).entries()) {
    const value = inTransaction(db, () => {
      db.prepare("INSERT INTO records VALUES (?)").run(index);
      return index;
    }, begin);
    assert.equal(value, index);
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM records").get()?.n, 2);

  const failure = new Error("operation failed");
  assert.throws(() => inTransaction(db, () => {
    db.exec("DELETE FROM records");
    throw failure;
  }), (error) => error === failure);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM records").get()?.n, 2, "failed work rolls back");

  db.exec("CREATE TABLE child (parent_id INTEGER REFERENCES records(id) DEFERRABLE INITIALLY DEFERRED)");
  assert.throws(() => inTransaction(db, () => db.exec("INSERT INTO child VALUES (999)")), /FOREIGN KEY/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM child").get()?.n, 0, "commit failure also rolls back");

  db.exec("BEGIN; INSERT INTO records VALUES (3)");
  assert.throws(() => inTransaction(db, () => assert.fail("nested work must not run")), /transaction/i);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM records").get()?.n, 3, "failed BEGIN leaves the outer transaction intact");
  db.exec("ROLLBACK");
} finally {
  db.close();
}
console.log("transaction self-check passed");
