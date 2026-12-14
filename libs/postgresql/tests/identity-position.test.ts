// The identity sequence rename and the position copy of migrations (ADR 0047 Decision 6 (j)).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { SchemaDiffError } from "@uncutsql/core";
import type { DataStatementUse, DiffDiagnostic } from "@uncutsql/core";
import { dialect, grammar, languageService } from "@uncutsql/postgresql";

const parent = `CREATE TABLE t (c integer GENERATED ALWAYS AS IDENTITY (START 10), v text);`;

const rename = "ALTER SEQUENCE t_c_seq RENAME TO __uncutsql_old_t_c_seq;";
const copy = "SELECT setval('t_c_seq', last_value, is_called) FROM __uncutsql_old_t_c_seq;";
const expand = `${rename}
  ALTER TABLE t RENAME COLUMN c TO __uncutsql_old_c;
  ALTER TABLE t RENAME COLUMN v TO __uncutsql_old_v;
  ALTER TABLE t ADD COLUMN c integer GENERATED ALWAYS AS (__uncutsql_old_c) STORED;
  ALTER TABLE t ALTER COLUMN c DROP EXPRESSION;
  ALTER TABLE t ADD COLUMN v text GENERATED ALWAYS AS (__uncutsql_old_v) STORED;
  ALTER TABLE t ALTER COLUMN v DROP EXPRESSION;`;
const contract = `ALTER TABLE t ALTER COLUMN c SET NOT NULL;
  ALTER TABLE t ALTER COLUMN c ADD GENERATED ALWAYS AS IDENTITY (START 10);
  ${copy}
  ALTER TABLE t DROP COLUMN __uncutsql_old_c;
  ALTER TABLE t DROP COLUMN __uncutsql_old_v;`;

const migration = (body: string) => `BEGIN;\n${body}\nCOMMIT;`;

const combined = (sources: readonly string[]) =>
  dialect.combineSchemas!(sources.map((source) => Effect.runSync(dialect.parse(source))));

const replay = (sources: readonly string[], found: DataStatementUse[] = []) =>
  Effect.runSync(
    Effect.result(
      dialect.toDatabaseSchema(combined(sources), "after", {
        onDataStatement: (use) => found.push(use),
      }),
    ),
  );

const schemaOf = (...sources: string[]) => {
  const result = replay(sources);
  assert.equal(
    result._tag,
    "Success",
    result._tag === "Failure" ? String(result.failure.message) : "",
  );
  return result._tag === "Success" ? result.success : undefined;
};

const diagnostics = (...sources: string[]): readonly DiffDiagnostic[] => {
  const result = replay(sources);
  assert.ok(result._tag === "Failure" && result.failure instanceof SchemaDiffError);
  return result.failure.diagnostics;
};

const codes = (...sources: string[]) => diagnostics(...sources).map((item) => item.code);

const print = (source: string) =>
  Effect.runSync(
    Effect.flatMap(grammar.statement.decode({ offset: 0, source }), ({ value }) =>
      grammar.statement.encode(value),
    ),
  );

test("the position copy has one canonical print", () => {
  const canonical = "SELECT setval('s.t_c_seq', last_value, is_called) FROM s.old";
  for (const spelling of [
    canonical,
    `select SETVAL( ' S . "t_c_seq" ' , LAST_VALUE, Is_Called ) -- position\n from S."old"`,
  ]) {
    assert.equal(print(spelling), canonical);
  }
  const quoted = `SELECT setval('"T ""a"""', last_value, is_called) FROM "T ""a"""`;
  assert.equal(print(quoted), quoted);
});

test("every other top-level SELECT is a query", () => {
  for (const source of [
    "SELECT 1",
    "SELECT setval('a', 1, true) FROM b",
    "SELECT setval('a', last_value, is_called)",
    "SELECT setval('a'::regclass, last_value, is_called) FROM b",
    "SELECT pg_catalog.setval('a', last_value, is_called) FROM b",
    "SELECT setval('a.b.c', last_value, is_called) FROM b",
    "SELECT setval('a', last_value, is_called) FROM b WHERE TRUE",
    "SELECT setval('a', last_value, is_called), 1 FROM b",
  ]) {
    assert.equal(Effect.runSync(dialect.parse(source))[0]?._tag, "QueryStatement", source);
  }
});

test("setval in a default stays refused", () => {
  assert.deepEqual(codes("CREATE TABLE a (b bigint DEFAULT setval('s', 1));"), [
    "UnsupportedSequenceFunction",
  ]);
});

test("a schema file accepts the rename, and reads the copy as a query", () => {
  assert.ok(schemaOf(`${parent}\n${rename}`));
  const copy = "SELECT setval('t_c_seq', last_value, is_called) FROM t_c_seq";
  assert.ok(schemaOf(`${parent}\n${copy};`));
  assert.deepEqual(codes(copy), ["UndeclaredTable"]);
});

test("the tail re-creation of an identity column replays to the parent schema", () => {
  const normal = (...sources: string[]) =>
    Effect.runSync(dialect.normalizeSchema!(schemaOf(...sources)!));
  assert.deepEqual(normal(parent, migration(`${expand}\n${contract}`)), normal(parent));
});

const sequenceNameOf = (schema: ReturnType<typeof schemaOf>, table: string) =>
  schema?.tables
    .find((item) => item.name === table)
    ?.columns.flatMap((column) => column.constraints)
    .find((item) => item.kind === "Identity")?.properties["sequenceName"];

test("a renamed identity sequence is schema state, in any document, any number of times", () => {
  assert.equal(sequenceNameOf(schemaOf(parent, migration(rename)), "t"), "__uncutsql_old_t_c_seq");
  assert.equal(sequenceNameOf(schemaOf(parent, rename), "t"), "__uncutsql_old_t_c_seq");
  assert.equal(
    sequenceNameOf(
      schemaOf(parent, rename, "ALTER SEQUENCE __uncutsql_old_t_c_seq RENAME TO s;"),
      "t",
    ),
    "s",
  );
  // The record follows the column and the table, and ends when the name is the derived one again.
  const renamed = schemaOf(
    parent,
    `${rename}
    ALTER TABLE t RENAME COLUMN c TO d;
    ALTER TABLE t RENAME TO u;
    ALTER TABLE u ALTER COLUMN d SET INCREMENT BY 2;`,
  );
  assert.equal(sequenceNameOf(renamed, "u"), "__uncutsql_old_t_c_seq");
  assert.equal(
    sequenceNameOf(
      schemaOf(
        parent,
        "ALTER SEQUENCE t_c_seq RENAME TO u_d_seq;\nALTER TABLE t RENAME COLUMN c TO d;\nALTER TABLE t RENAME TO u;",
      ),
      "u",
    ),
    undefined,
  );
  assert.equal(
    sequenceNameOf(
      schemaOf(parent, rename, "ALTER SEQUENCE __uncutsql_old_t_c_seq RENAME TO t_c_seq;"),
      "t",
    ),
    undefined,
  );
});

test("the record ends with the identity or the table", () => {
  const dropped = schemaOf(parent, `${rename}\nALTER TABLE t ALTER COLUMN c DROP IDENTITY;`);
  assert.equal(sequenceNameOf(dropped, "t"), undefined);
  assert.deepEqual(schemaOf(parent, `${rename}\nDROP TABLE t;`)?.tables, []);
});

test("the renamed sequence takes its name, and the implicit one is free", () => {
  for (const create of [
    "CREATE SEQUENCE __uncutsql_old_t_c_seq;",
    "CREATE TABLE __uncutsql_old_t_c_seq (a integer);",
    "CREATE VIEW __uncutsql_old_t_c_seq AS SELECT 1 AS a;",
    "CREATE INDEX __uncutsql_old_t_c_seq ON t (v);",
  ]) {
    assert.ok(
      codes(
        parent,
        migration(`${rename}\n${create}\nALTER TABLE t ALTER COLUMN c DROP IDENTITY;`),
      ).includes("RelationNameCollision"),
      create,
    );
  }
  schemaOf(parent, migration(`${rename}\nCREATE SEQUENCE t_c_seq;\nALTER TABLE t DROP COLUMN c;`));
  assert.deepEqual(codes(parent, migration("ALTER SEQUENCE t_c_seq RENAME TO t;")), [
    "RelationNameCollision",
  ]);
  assert.deepEqual(codes(parent, migration("ALTER SEQUENCE t_c_seq RENAME TO t_c_seq;")), [
    "RelationNameCollision",
  ]);
});

test("an unknown sequence of the copy is undeclared and reads every table", () => {
  const found: DataStatementUse[] = [];
  const result = replay(
    [parent, migration("SELECT setval('t_c_seq', last_value, is_called) FROM nothing;")],
    found,
  );
  assert.ok(result._tag === "Failure" && result.failure instanceof SchemaDiffError);
  assert.deepEqual(
    result.failure.diagnostics.map((item) => item.code),
    ["UndeclaredSequence"],
  );
  assert.equal(found[0]?.reads, "every table");
});

test("the copy is a query that reads the owners and writes nothing", () => {
  const found: DataStatementUse[] = [];
  assert.equal(replay([parent, migration(`${expand}\n${contract}`)], found)._tag, "Success");
  const [use, ...rest] = found;
  assert.deepEqual(rest, []);
  assert.deepEqual(
    { ...use, document: undefined, statement: undefined },
    {
      document: undefined,
      kind: "query",
      overwrites: [],
      print: copy.slice(0, -1),
      reads: { columns: [], tables: [{ name: "t", schema: "public" }] },
      statement: undefined,
      writes: { columns: [], tables: [] },
    },
  );
  const unowned: DataStatementUse[] = [];
  replay(
    [
      "CREATE SEQUENCE a; CREATE SEQUENCE b;",
      migration("SELECT setval('a', last_value, is_called) FROM b;"),
    ],
    unowned,
  );
  assert.deepEqual(unowned[0]?.reads, { columns: [], tables: [] });
});

test("the copy lowers to a structure flow without steps", () => {
  const flows = Effect.runSync(
    dialect.toDataFlow!(
      combined([
        "CREATE SEQUENCE a;",
        migration("SELECT setval('a', last_value, is_called) FROM a;"),
      ]),
    ),
  );
  assert.deepEqual(flows[2], { _tag: "StructureFlow", document: 1, statement: 1, steps: [] });
});

test("the copy comes before COMMIT", () => {
  assert.deepEqual(
    codes("CREATE SEQUENCE a;", "BEGIN; COMMIT; SELECT setval('a', last_value, is_called) FROM a;"),
    ["DataStatementAfterCommit"],
  );
});

test("the language service reports nothing on a migration with both forms", () => {
  const source = `${parent}\n${migration(`${expand}\n${contract}`)}`;
  assert.deepEqual(languageService.analyze(source).diagnostics, []);
});
