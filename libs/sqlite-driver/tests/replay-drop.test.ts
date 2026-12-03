// Hypothesis H1 of ADR 0036 and the DROP behavior that static replay mirrors, on an in-memory
// database of the engine the driver runs on.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect } from "effect";

import { dialect } from "@uncutsql/sqlite";

const open = (sql: string) => {
  const database = new DatabaseSync(":memory:");
  database.exec(`PRAGMA foreign_keys=ON; ${sql}`);
  return database;
};
const names = (database: DatabaseSync) =>
  database
    .prepare(
      "SELECT name FROM sqlite_schema UNION ALL SELECT name FROM temp.sqlite_schema ORDER BY name",
    )
    .all()
    .map((row) => row["name"]);
const replay = (sql: string) =>
  Effect.runSync(Effect.result(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema)));

const holders = `CREATE TABLE c (p REFERENCES p (id));
  CREATE TABLE u (a);
  CREATE VIEW v AS SELECT id FROM p;
  CREATE TRIGGER g AFTER INSERT ON u BEGIN DELETE FROM p; END;`;
const parent = "CREATE TABLE p (id INTEGER PRIMARY KEY);";
const uses = ["INSERT INTO c VALUES (NULL)", "SELECT * FROM v", "INSERT INTO u VALUES (1)"];

test("H1: SQLite resolves parents, view bodies and trigger bodies when they are used", () => {
  // Never declared: accepted at CREATE, refused at use.
  const missing = open(holders);
  for (const use of uses) {
    assert.throws(() => missing.exec(use), /no such table: main\.p/, use);
  }
  missing.exec(parent);
  for (const use of uses) {
    missing.exec(use);
  }
  // Dropped: the DROP succeeds, and the same name resolves again once declared.
  const database = open(`${parent} ${holders} DROP TABLE p;`);
  for (const use of uses) {
    assert.throws(() => database.exec(use), /no such table: main\.p/, use);
  }
  database.exec(parent);
  for (const use of uses) {
    database.exec(use);
  }
  assert.equal(replay(`${parent} ${holders} DROP TABLE p; ${parent}`)._tag, "Success");
  assert.equal(replay(`${parent} ${holders} DROP TABLE p;`)._tag, "Failure");
});

test("DROP TABLE and DROP VIEW take their indexes and triggers, temp triggers included", () => {
  const script = `CREATE TABLE t (a);
    CREATE INDEX i ON t (a);
    CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1; END;
    CREATE TEMP TRIGGER tg AFTER INSERT ON main.t BEGIN SELECT 1; END;
    CREATE VIEW v AS SELECT 1 AS a;
    CREATE TRIGGER vg INSTEAD OF INSERT ON v BEGIN SELECT 1; END;
    DROP TABLE t;
    DROP VIEW v;`;
  assert.deepEqual(names(open(script)), []);
  const result = replay(script);
  assert.equal(result._tag, "Success");
  assert.deepEqual(result._tag === "Success" && result.success, { tables: [] });
});

test("static replay accepts the drops that SQLite accepts, and refuses those it refuses", () => {
  const setup = `CREATE TABLE t (a);
    CREATE INDEX i ON t (a);
    CREATE VIEW v AS SELECT 1;
    CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1; END;
    CREATE TABLE x (a);
    CREATE TEMP VIEW x AS SELECT 1;`;
  for (const statement of [
    "DROP TABLE t",
    "DROP INDEX i",
    "DROP VIEW v",
    "DROP TRIGGER g",
    "DROP VIEW x",
    "DROP TABLE x",
    "DROP TABLE v",
    "DROP VIEW t",
    "DROP TABLE i",
    "DROP INDEX t",
    "DROP TRIGGER t",
    "DROP TABLE missing",
    "DROP TABLE IF EXISTS v",
    "DROP VIEW IF EXISTS t",
    "DROP TABLE IF EXISTS i",
    "DROP INDEX IF EXISTS t",
    "DROP TRIGGER IF EXISTS t",
    "DROP TABLE IF EXISTS other.t",
  ]) {
    let accepted = true;
    try {
      open(setup).exec(statement);
    } catch {
      accepted = false;
    }
    assert.equal(replay(`${setup} ${statement};`)._tag === "Success", accepted, statement);
  }
});
