// Replay's attachment state against node:sqlite (ADR 0077 Decision 11.4). Attached files are
// `:memory:`, so the unknown part of each attached schema is empty.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { observeAttachments } from "../src/database.ts";
import { dialect } from "../src/index.ts";

interface Attached {
  readonly objects: readonly { readonly name: string; readonly type: string }[];
  readonly schema: string;
}

const sorted = (state: readonly Attached[]) =>
  state.map(({ objects, schema }) => ({
    objects: objects
      .map(({ name, type }) => `${type} ${name}`)
      .toSorted((a, b) => a.localeCompare(b)),
    schema,
  }));

/** `pragma_database_list` without `main` and `temp`, with each schema's objects. */
const nativeState = (database: DatabaseSync) =>
  database
    .prepare("SELECT name FROM pragma_database_list ORDER BY seq")
    .all()
    .map((row) => String(row.name))
    .filter((schema) => schema !== "main" && schema !== "temp")
    .map((schema) => ({
      objects: database
        .prepare(
          `SELECT name, type FROM ${schema}.sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY name`,
        )
        .all()
        .map((row) => ({ name: String(row.name), type: String(row.type) })),
      schema,
    }));

const replay = (statements: readonly string[]) => {
  const states: (readonly Attached[])[] = [];
  const parsed = Effect.runSync(dialect.parse(statements.map((item) => `${item};`).join("\n")));
  const result = Effect.runSync(
    Effect.result(observeAttachments(parsed, (state) => states.push(state))),
  );
  return { result, states };
};

const aux = "ATTACH ':memory:' AS aux";
const two = [aux, "ATTACH ':memory:' AS b2"];
const objects = [
  "CREATE TABLE aux.x (a)",
  "CREATE INDEX aux.xa ON x (a)",
  "CREATE VIEW aux.v AS SELECT a FROM x",
  "CREATE TRIGGER aux.g AFTER INSERT ON x BEGIN SELECT 1; END",
];

const scripts: Readonly<Record<string, readonly string[]>> = {
  "ATTACH in a rolled back transaction": ["BEGIN", aux, "CREATE TABLE aux.x (a)", "ROLLBACK"],
  DETACH: [...two, ...objects, "DETACH aux", aux, "CREATE TABLE aux.z (a)"],
  "objects in aux": [aux, ...objects],
  "rename, alter and drop in aux": [
    aux,
    ...objects,
    "DROP VIEW aux.v",
    "ALTER TABLE aux.x RENAME TO y",
    "ALTER TABLE aux.y ADD COLUMN b",
    "DROP INDEX aux.xa",
    "DROP TRIGGER aux.g",
    "DROP TABLE aux.y",
  ],
  "rollback after a creation in aux": [aux, "BEGIN", ...objects, "ROLLBACK"],
  "rollback to a savepoint": [
    aux,
    "CREATE TABLE aux.x (a)",
    "SAVEPOINT s",
    "CREATE TABLE aux.y (a)",
    "DROP TABLE aux.x",
    "ROLLBACK TO s",
    "RELEASE s",
  ],
  "two attached schemas": [
    "CREATE TABLE t (a)",
    ...two,
    "CREATE TABLE b2.y (b)",
    "CREATE TABLE aux.x (a)",
    "CREATE INDEX b2.yb ON y (b)",
    "DETACH aux",
    "DETACH b2",
  ],
};

for (const [name, statements] of Object.entries(scripts)) {
  test(`attachment state: ${name}`, () => {
    // Replay tells the state before each statement: one more statement shows the last one.
    const { result, states } = replay([...statements, "SELECT 1"]);
    assert.ok(Result.isSuccess(result), JSON.stringify(result));
    const database = new DatabaseSync(":memory:");
    try {
      for (const [index, statement] of statements.entries()) {
        database.exec(statement);
        assert.deepEqual(
          sorted(states[index + 1]!),
          sorted(nativeState(database)),
          `after ${statement}`,
        );
      }
    } finally {
      database.close();
    }
  });
}

test("replay and the engine refuse the same DETACH statements", () => {
  const setup = [aux, "CREATE TABLE aux.x (a)"];
  for (const statements of [
    ["DETACH main"],
    ["DETACH temp"],
    ["DETACH nope"],
    [...setup, "DETACH aux", "DETACH aux"],
    [...setup, "BEGIN", "SELECT * FROM aux.x", "DETACH aux"],
    [...setup, "BEGIN", "INSERT INTO aux.x VALUES (1)", "DETACH aux"],
    [aux, "BEGIN", "CREATE TABLE aux.x (a)", "DETACH aux"],
    [...setup, "SAVEPOINT s", "SELECT * FROM aux.x", "DETACH aux"],
    [...setup, "BEGIN IMMEDIATE", "DETACH aux"],
    [...setup, "BEGIN EXCLUSIVE", "DETACH aux"],
  ]) {
    const script = statements.join("; ");
    const database = new DatabaseSync(":memory:");
    try {
      // Only the last statement is refused.
      for (const statement of statements.slice(0, -1)) {
        database.exec(statement);
      }
      assert.throws(() => database.exec(statements.at(-1)!), script);
    } finally {
      database.close();
    }
    assert.ok(Result.isFailure(replay(statements).result), script);
    assert.ok(Result.isSuccess(replay(statements.slice(0, -1)).result), script);
  }
});
