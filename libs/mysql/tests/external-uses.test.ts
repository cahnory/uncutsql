// MYF-03 S4: the `onExternalUse` option of `toDatabaseSchema` (ADR 0038 Decision 1). A use is
// recorded where a reference resolves against an external table, seeded or authored, at the
// reference statement — a foreign key with the referenced columns and the exactly matching
// ordered key, a view FROM with the table identity only; a declaration alone is no use. Uses
// carry the zero-based statement location and, in a combined replay, the document; they are
// reported in source order, identical uses once, and only after the whole replay and its
// validation succeeded. The result and the diagnostics do not depend on the callback.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { SchemaDiffError } from "@uncutsql/core";
import type { DatabaseExternals, DatabaseSchema, ExternalUse } from "@uncutsql/core";

import { combineDocuments } from "../src/documents.ts";
import { schema, toDatabaseSchema, trivia } from "../src/index.ts";
import type { ReplayOptions } from "../src/index.ts";

const schemaDocument = document(schema, trivia);
const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const modelOf = (text: string): DatabaseSchema =>
  run(Effect.flatMap(schemaDocument.decode(text), (ast) => toDatabaseSchema(ast)));

const read = (sql: string, options: ReplayOptions = {}) =>
  run(
    Effect.result(
      Effect.flatMap(schemaDocument.decode(sql), (ast) => toDatabaseSchema(ast, "after", options)),
    ),
  );

const replay = (sql: string, options: ReplayOptions = {}): DatabaseSchema => {
  const result = read(sql, options);
  assert.ok(Result.isSuccess(result), Result.isFailure(result) ? result.failure.message : sql);
  return result.success;
};

const declaration = `DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY, email VARCHAR(10), UNIQUE (email));`;

const seed: DatabaseExternals = modelOf(declaration).externals!;

/** Replays `sql` with a recording callback and returns the uses told, in order. */
const usesOf = (sql: string, options: ReplayOptions = {}): readonly ExternalUse[] => {
  const uses: ExternalUse[] = [];
  const result = read(sql, { ...options, onExternalUse: (use) => uses.push(use) });
  assert.ok(Result.isSuccess(result), Result.isFailure(result) ? result.failure.message : sql);
  return uses;
};

test("a foreign key use reports the referenced columns and the exactly matching ordered key", () => {
  const uses = usesOf(
    `${declaration}\nCREATE TABLE c (x INT, y VARCHAR(10), FOREIGN KEY (y) REFERENCES auth.users (email));`,
  );
  assert.equal(uses.length, 1);
  const use = uses[0]!;
  assert.equal(use.statement, 1);
  assert.equal("document" in use, false);
  const table = use.externals.tables![0]!;
  assert.deepEqual(table.identity, { name: "users", schema: "auth" });
  assert.equal(table.name, "users");
  assert.deepEqual(table.options, {});
  // Only the referenced column, and only the key it matches exactly, in order and arity.
  assert.deepEqual(
    table.columns.map((column) => column.name),
    ["email"],
  );
  assert.deepEqual(table.constraints, [{ kind: "Unique", properties: { columns: ["email"] } }]);
  // A foreign key on the primary key reports that key instead.
  const primary = usesOf(
    `${declaration}\nCREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES auth.users (id));`,
  );
  assert.deepEqual(primary[0]!.externals.tables![0]!.constraints, [
    { kind: "PrimaryKey", properties: { columns: ["id"] } },
  ]);
  assert.deepEqual(
    primary[0]!.externals.tables![0]!.columns.map((column) => column.name),
    ["id"],
  );
});

test("a view use reports the table identity only", () => {
  const uses = usesOf(`${declaration}\nCREATE VIEW v AS SELECT id FROM auth.users;`);
  assert.equal(uses.length, 1);
  assert.equal(uses[0]!.statement, 1);
  assert.deepEqual(uses[0]!.externals.tables, [
    {
      columns: [],
      constraints: [],
      identity: { name: "users", schema: "auth" },
      name: "users",
      options: {},
    },
  ]);
  // A view reading a managed table and an external one reports only the external.
  const mixed = usesOf(
    `${declaration}\nCREATE TABLE c (x INT);\nCREATE VIEW v AS SELECT x FROM c JOIN auth.users u ON c.x = u.id;`,
  );
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0]!.statement, 2);
  assert.deepEqual(mixed[0]!.externals.tables![0]!.identity, { name: "users", schema: "auth" });
});

test("a declaration alone is no use", () => {
  assert.deepEqual(usesOf(declaration), []);
  assert.deepEqual(usesOf(""), []);
});

test("uses carry the zero-based statement location and the document of a combined replay", () => {
  const first = run(schemaDocument.decode(declaration));
  const second = run(
    schemaDocument.decode(`CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES auth.users (id));`),
  );
  const uses: ExternalUse[] = [];
  const result = run(
    Effect.result(
      toDatabaseSchema(combineDocuments([first, second]), "after", {
        onExternalUse: (use) => uses.push(use),
      }),
    ),
  );
  assert.ok(Result.isSuccess(result), Result.isFailure(result) ? result.failure.message : "");
  assert.equal(uses.length, 1);
  assert.deepEqual(
    { document: uses[0]!.document, statement: uses[0]!.statement },
    { document: 1, statement: 0 },
  );
});

test("uses are reported in source order and identical uses are told once", () => {
  const uses = usesOf(
    `${declaration}\nCREATE TABLE c (x INT, y INT, FOREIGN KEY (x) REFERENCES auth.users (id), FOREIGN KEY (y) REFERENCES auth.users (id));\nCREATE TABLE d (z INT, FOREIGN KEY (z) REFERENCES auth.users (id));`,
  );
  // The two identical foreign keys of statement 1 are one use; statement 2 is told after it.
  assert.deepEqual(
    uses.map((use) => use.statement),
    [1, 2],
  );
});

test("the callback fires only after the whole replay and its validation succeeded", () => {
  const uses: ExternalUse[] = [];
  // A clean use at statement 1, then a reference to an undeclared column at statement 2.
  const result = read(
    `${declaration}\nCREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES auth.users (id));\nCREATE TABLE d (z INT, FOREIGN KEY (z) REFERENCES auth.users (nope));`,
    { onExternalUse: (use) => uses.push(use) },
  );
  assert.ok(Result.isFailure(result));
  assert.deepEqual(uses, []);
});

test("the result and the diagnostics are identical with and without the callback", () => {
  const sql = `${declaration}\nCREATE TABLE c (x INT, y VARCHAR(10), FOREIGN KEY (y) REFERENCES auth.users (email));\nCREATE VIEW v AS SELECT id FROM auth.users;`;
  assert.deepEqual(read(sql, { onExternalUse: () => {} }), read(sql));
  assert.deepEqual(replay(sql, { onExternalUse: () => {} }), replay(sql));
  const failing = `${declaration}\nCREATE TABLE d (z INT, FOREIGN KEY (z) REFERENCES auth.users (nope));`;
  const withCallback = read(failing, { onExternalUse: () => {} });
  const without = read(failing);
  assert.ok(Result.isFailure(withCallback) && Result.isFailure(without));
  assert.deepEqual(
    (withCallback.failure as SchemaDiffError).diagnostics,
    (without.failure as SchemaDiffError).diagnostics,
  );
  // The same holds with a seed in play.
  const seeded = `CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES auth.users (id));`;
  assert.deepEqual(
    read(seeded, { externals: seed, onExternalUse: () => {} }),
    read(seeded, { externals: seed }),
  );
});

test("a seeded use reports the seed's shape, and an authored replacement reports its own", () => {
  const reference = `CREATE TABLE c (x VARCHAR(10), FOREIGN KEY (x) REFERENCES auth.users (email));`;
  // Against the seed alone, the use carries the seed's shape.
  const seeded = usesOf(reference, { externals: seed });
  assert.equal(seeded.length, 1);
  assert.equal(seeded[0]!.statement, 0);
  assert.deepEqual(
    seeded[0]!.externals.tables![0]!.columns.map((column) => column.name),
    ["email"],
  );
  assert.deepEqual(seeded[0]!.externals.tables![0]!.constraints, [
    { kind: "Unique", properties: { columns: ["email"] } },
  ]);
  // An authored declaration before the reference replaces the seed: the use carries the authored
  // shape (here a wider email column), and the reference before it still carried the seed's.
  const authored = `DECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY, email VARCHAR(20), UNIQUE (email));\n${reference}`;
  const replaced = usesOf(authored, { externals: seed });
  assert.equal(replaced.length, 1);
  assert.equal(replaced[0]!.statement, 1);
  assert.deepEqual(replaced[0]!.externals.tables![0]!.columns, [
    {
      constraints: [],
      dataType: { length: 20, name: "varchar" },
      key: "email",
      name: "email",
    },
  ]);
  const before = usesOf(
    `${reference}\nDECLARE EXTERNAL TABLE auth.users (id INT PRIMARY KEY, email VARCHAR(20), UNIQUE (email));`,
    {
      externals: seed,
    },
  );
  assert.equal(before[0]!.statement, 0);
  assert.deepEqual(before[0]!.externals.tables![0]!.columns, [
    {
      constraints: [],
      dataType: { length: 10, name: "varchar" },
      key: "email",
      name: "email",
    },
  ]);
});

test("an ALTER TABLE foreign key use is recorded at its statement", () => {
  const uses = usesOf(
    `${declaration}\nCREATE TABLE c (x VARCHAR(10));\nALTER TABLE c ADD CONSTRAINT c_email FOREIGN KEY (x) REFERENCES auth.users (email);`,
  );
  assert.equal(uses.length, 1);
  assert.equal(uses[0]!.statement, 2);
  assert.deepEqual(uses[0]!.externals.tables![0]!.constraints, [
    { kind: "Unique", properties: { columns: ["email"] } },
  ]);
});

/** The [code, statement] pairs of a failed replay. */
const failuresOf = (sql: string, options: ReplayOptions = {}) => {
  const result = read(sql, options);
  assert.ok(Result.isFailure(result) && result.failure instanceof SchemaDiffError, sql);
  return result.failure.diagnostics.map((item) => [item.code, item.statement]);
};

test("a valid composite seed reports both columns and the composite key (S4 review)", () => {
  const composite: DatabaseExternals = modelOf(
    `DECLARE EXTERNAL TABLE app.pair (a INT, b INT, PRIMARY KEY (a, b));`,
  ).externals!;
  const uses = usesOf(
    `CREATE TABLE c (x INT, y INT, FOREIGN KEY (x, y) REFERENCES app.pair (a, b));`,
    { externals: composite },
  );
  assert.equal(uses.length, 1);
  const table = uses[0]!.externals.tables![0]!;
  assert.deepEqual(
    table.columns.map((column) => column.name),
    ["a", "b"],
  );
  assert.deepEqual(table.constraints, [
    { kind: "PrimaryKey", properties: { columns: ["a", "b"] } },
  ]);
  // A permuted reference still fails the ordered match, with or without the callback.
  const permuted = `CREATE TABLE c (x INT, y INT, FOREIGN KEY (x, y) REFERENCES app.pair (b, a));`;
  assert.deepEqual(failuresOf(permuted, { externals: composite }), [["MissingReferencedKey", 0]]);
  assert.deepEqual(
    read(permuted, { externals: composite, onExternalUse: () => {} }),
    read(permuted, { externals: composite }),
  );
});

test("a combined-document failure suppresses every use (S4 review)", () => {
  const first = run(schemaDocument.decode(declaration));
  const second = run(
    schemaDocument.decode(`CREATE TABLE c (x INT, FOREIGN KEY (x) REFERENCES auth.users (id));`),
  );
  const third = run(
    schemaDocument.decode(`CREATE TABLE d (z INT, FOREIGN KEY (z) REFERENCES auth.users (nope));`),
  );
  const uses: ExternalUse[] = [];
  const result = run(
    Effect.result(
      toDatabaseSchema(combineDocuments([first, second, third]), "after", {
        onExternalUse: (use) => uses.push(use),
      }),
    ),
  );
  // The clean use of document 1 was recorded, but the failing document 2 suppresses all reporting.
  assert.ok(Result.isFailure(result));
  assert.deepEqual(uses, []);
});
