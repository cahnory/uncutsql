// The splitter and statement classification of the libSQL script runner, without the engine.
import assert from "node:assert/strict";
import { test } from "node:test";

import { splitScript } from "@uncutsql/sqlite-driver";

import { classify } from "../src/script.ts";

const texts = (sql: string) => splitScript(sql).map((statement) => statement.sql);

test("statements split at top-level semicolons, without surrounding trivia or empty statements", () => {
  assert.deepEqual(
    texts("-- header; not a statement\n;; CREATE TABLE a (x) ;\n/* ; */ DROP TABLE a;\n"),
    ["CREATE TABLE a (x) ;", "DROP TABLE a;"],
  );
  assert.deepEqual(texts("SELECT 1;\nSELECT 2 -- no semicolon\n"), ["SELECT 1;", "SELECT 2"]);
  assert.deepEqual(texts(" \n-- only comments\n"), []);
});

test("strings, quoted names and comments keep their semicolons", () => {
  assert.deepEqual(
    texts(`INSERT INTO "a;b" VALUES ('x;''y', [c;d], \`e;\`) /* ; */; SELECT 'it''s; fine';`),
    [`INSERT INTO "a;b" VALUES ('x;''y', [c;d], \`e;\`) /* ; */;`, "SELECT 'it''s; fine';"],
  );
});

test("trigger bodies stay whole, following sqlite3_complete's states", () => {
  const trigger = `CREATE TRIGGER g AFTER INSERT ON t BEGIN
  UPDATE t SET a = CASE WHEN NEW.a THEN 1 END;
  INSERT INTO log VALUES ('END;');
  SELECT RAISE(ABORT, 'x');
END;`;
  const temporary = `CREATE TEMPORARY TRIGGER h BEFORE DELETE ON t BEGIN DELETE FROM u; END;`;
  const explained = `EXPLAIN CREATE TEMP TRIGGER k AFTER UPDATE ON t BEGIN SELECT 1; END;`;
  assert.deepEqual(texts(`BEGIN;\n${trigger}\n${temporary}\n${explained}\nCOMMIT;`), [
    "BEGIN;",
    trigger,
    temporary,
    explained,
    "COMMIT;",
  ]);
  // An END not right after a `;` does not close the body; a trigger_log name is not TRIGGER.
  assert.deepEqual(texts("CREATE TABLE trigger_log (a); CREATE INDEX i ON trigger_log (a);"), [
    "CREATE TABLE trigger_log (a);",
    "CREATE INDEX i ON trigger_log (a);",
  ]);
  // An unterminated trigger body is one last statement, left to the engine.
  assert.deepEqual(texts("CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1;"), [
    "CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1;",
  ]);
});

test("statements are classified by their keywords", () => {
  const kind = (sql: string) => classify(splitScript(sql)[0]!);
  assert.deepEqual(kind("BEGIN IMMEDIATE TRANSACTION"), {
    explain: false,
    kind: "transaction",
    name: "BEGIN",
  });
  assert.deepEqual(kind("end transaction"), {
    explain: false,
    kind: "transaction",
    name: "COMMIT",
  });
  assert.deepEqual(kind("EXPLAIN QUERY PLAN COMMIT"), {
    explain: true,
    kind: "transaction",
    name: "COMMIT",
  });
  assert.deepEqual(kind("ROLLBACK TO s"), { kind: "attach" });
  assert.deepEqual(kind("SAVEPOINT s"), { kind: "attach" });
  assert.deepEqual(kind("ATTACH 'x.db' AS x"), { kind: "attach" });
  assert.deepEqual(kind("DETACH x"), { kind: "attach" });
  assert.deepEqual(kind("PRAGMA Foreign_Keys = off"), {
    kind: "pragma",
    name: "foreign_keys",
    value: "off",
  });
  assert.deepEqual(kind("PRAGMA main.foreign_keys('ON')"), {
    kind: "pragma",
    name: "foreign_keys",
    value: "ON",
  });
  assert.deepEqual(kind("PRAGMA foreign_key_check"), {
    kind: "pragma",
    name: "foreign_key_check",
    value: undefined,
  });
  assert.deepEqual(kind("PRAGMA cache_size = -2000"), {
    kind: "pragma",
    name: "cache_size",
    value: "-2000",
  });
  assert.deepEqual(kind("CREATE TABLE begin_ (a)"), { kind: "other" });
});
