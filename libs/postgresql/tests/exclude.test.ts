// EXCLUDE constraints (ADR 0056 Decision 3.3, PGT-05-5): parse and print, the constraint model,
// replay, refusals, dependents and write-back. The native tests check the same forms against the
// catalog (`tests/native/exclude.ts`).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { Constraint, DatabaseSchema } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, schema } from "../src/index.ts";
import { tableConstraintNames } from "../src/migration/names.ts";
import { trivia } from "../src/tokens.ts";
import { script, upMigration } from "./workflow.ts";

const documentCodec = document(schema, trivia);

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );

const modelOf = (sql: string): DatabaseSchema => {
  const result = replay(sql);
  assert.ok(
    Result.isSuccess(result),
    `${sql}: ${String(Result.isFailure(result) && JSON.stringify(result.failure))}`,
  );
  return result.success;
};

const diagnostics = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isFailure(result), `${sql} replays`);
  return (
    result.failure as { diagnostics: readonly { code: string; message: string }[] }
  ).diagnostics.map(({ code, message }) => `${code}: ${message}`);
};

const flat = (text: string) =>
  text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\( /g, "(")
    .replace(/ \)/g, ")")
    .trim()
    .replace(/;$/, "");

const roundTrip = (sql: string, expected = sql) => {
  const value = Effect.runSync(documentCodec.decode(sql));
  const printed = Effect.runSync(documentCodec.encode(value));
  assert.equal(flat(printed), flat(expected));
  assert.deepEqual(Effect.runSync(documentCodec.decode(printed)), value);
};

const refused = (sql: string) =>
  assert.ok(Result.isFailure(Effect.runSync(Effect.result(documentCodec.decode(sql)))), sql);

const table = (sql: string, name = "t") => modelOf(sql).tables.find((item) => item.name === name)!;

const excludes = (sql: string): readonly Constraint[] =>
  table(sql).constraints.filter((item) => item.kind === "Exclude");

/** The SQL the model of `sql` writes back, through JSON as a restored model is. */
const written = (sql: string) =>
  Effect.runSync(
    Effect.flatMap(
      fromDatabaseSchema(JSON.parse(JSON.stringify(modelOf(sql)))),
      documentCodec.encode,
    ),
  );

test("EXCLUDE parses and prints in CREATE TABLE and ALTER TABLE", () => {
  roundTrip("CREATE TABLE t (a integer, b text, EXCLUDE (a WITH =))");
  roundTrip("CREATE TABLE t (a integer, b text, CONSTRAINT x EXCLUDE (a WITH =, b WITH <>))");
  roundTrip("CREATE TABLE t (r int4range, EXCLUDE USING gist (r WITH &&))");
  roundTrip("CREATE TABLE t (a integer, EXCLUDE ((a + 1) WITH =))");
  roundTrip(
    'CREATE TABLE t (b text, EXCLUDE (b COLLATE "C" text_pattern_ops DESC NULLS FIRST WITH =))',
  );
  roundTrip(
    "CREATE TABLE t (b text, EXCLUDE USING gist (b gist_trgm_ops (siglen = 32) WITH =))",
    "CREATE TABLE t (b text, EXCLUDE USING gist (b gist_trgm_ops(siglen = 32) WITH =))",
  );
  roundTrip("CREATE TABLE t (a integer, EXCLUDE (a WITH OPERATOR(pg_catalog.=)))");
  roundTrip(
    "CREATE TABLE t (a integer, b text, EXCLUDE (a WITH =) INCLUDE (b) WITH (fillfactor = 70) USING INDEX TABLESPACE pg_default WHERE (a > 0) DEFERRABLE INITIALLY DEFERRED)",
  );
  roundTrip("ALTER TABLE t ADD EXCLUDE (a WITH =) WHERE (a > 0)");
  roundTrip("ALTER TABLE t ADD CONSTRAINT x EXCLUDE USING hash (a WITH =) NOT DEFERRABLE");
});

test("exclude stays a column name unless it starts a constraint", () => {
  assert.equal(table("CREATE TABLE t (exclude integer)").columns[0]!.name, "exclude");
  assert.equal(
    modelOf("CREATE TABLE t (a integer); ALTER TABLE t ADD exclude integer").tables[0]!.columns
      .length,
    2,
  );
});

test("the clauses keep PostgreSQL's order and refuse what its grammar refuses", () => {
  for (const sql of [
    "CREATE TABLE t (a integer, EXCLUDE (a))",
    "CREATE TABLE t (a integer, EXCLUDE ())",
    "CREATE TABLE t (a integer, EXCLUDE (a WITH))",
    "CREATE TABLE t (a integer, EXCLUDE (a WITH =) WHERE a > 0)",
    "CREATE TABLE t (a integer, EXCLUDE (a WITH =) WHERE (a > 0) INCLUDE (a))",
    "CREATE TABLE t (a integer, EXCLUDE (a WITH =) WITH (fillfactor = 70) INCLUDE (a))",
    "CREATE TABLE t (a integer, EXCLUDE USING nope (a WITH =))",
    "CREATE TABLE t (a integer, EXCLUDE (a WITH =) NOT VALID)",
    "CREATE TABLE t (a integer EXCLUDE (a WITH =))",
  ]) {
    refused(sql);
  }
});

test("the model keeps method, elements, index clauses, predicate and deferrability", () => {
  assert.deepEqual(
    excludes(
      'CREATE EXTENSION btree_gist; CREATE TABLE t (a integer, b integer, c text, CONSTRAINT x EXCLUDE USING gist (a WITH =, (b + 1) WITH <>, c COLLATE "C" WITH <) INCLUDE (b) WITH (fillfactor = 70) USING INDEX TABLESPACE fast WHERE (a > 0) DEFERRABLE INITIALLY DEFERRED)',
    ).map((item) => item.properties),
    [
      {
        deferrable: true,
        elements: [
          { expression: { _tag: "ColumnReference", column: "a" }, operator: "=" },
          {
            expression: {
              _tag: "BinaryExpression",
              left: { _tag: "ColumnReference", column: "b" },
              operator: "+",
              right: { _tag: "NumericLiteral", value: "1" },
            },
            operator: "<>",
          },
          {
            collation: "C",
            expression: { _tag: "ColumnReference", column: "c" },
            operator: "<",
          },
        ],
        include: ["b"],
        initially: "DEFERRED",
        method: "gist",
        name: "x",
        parameters: ["fillfactor=70"],
        tablespace: "fast",
        where: {
          _tag: "BinaryExpression",
          left: { _tag: "ColumnReference", column: "a" },
          operator: ">",
          right: { _tag: "NumericLiteral", value: "0" },
        },
      },
    ],
  );
});

test("btree, the default method, and the default operator class are not stored", () => {
  const [item] = excludes(
    "CREATE TABLE t (a integer, EXCLUDE USING btree (a int4_ops WITH OPERATOR(pg_catalog.=)))",
  );
  assert.equal(item!.properties["method"], undefined);
  const [element] = item!.properties["elements"] as readonly Record<string, unknown>[];
  assert.equal(element!["opclass"], undefined);
  assert.equal(element!["operator"], "=");
  assert.equal(element!["operatorSchema"], "pg_catalog");
});

test("EXCLUDE is not a unique key", () => {
  const model = modelOf("CREATE TABLE t (a integer, EXCLUDE (a WITH =))");
  assert.deepEqual(
    model.tables[0]!.constraints.map(({ kind }) => kind),
    ["Exclude"],
  );
});

test("the name of an unnamed EXCLUDE follows ChooseIndexName, with excl", () => {
  const names = (sql: string) => tableConstraintNames(table(sql)).map(({ name }) => name);
  assert.deepEqual(
    names("CREATE TABLE t (a integer, b integer, EXCLUDE (a WITH =, (b + 1) WITH =) INCLUDE (b))"),
    ["t_a_expr_b_excl"],
  );
  assert.deepEqual(
    names(
      "CREATE TABLE t (a integer, EXCLUDE (a WITH =), EXCLUDE (a WITH <>)); ALTER TABLE t ADD EXCLUDE (a WITH <)",
    ),
    ["t_a_excl", "t_a_excl1", "t_a_excl2"],
  );
});

test("an access method without exclusion support is refused with PostgreSQL's message", () => {
  assert.deepEqual(diagnostics("CREATE TABLE t (a integer[], EXCLUDE USING gin (a WITH &&))"), [
    'UnsupportedIndexMethodOption: table public.t: access method "gin" does not support exclusion constraints',
  ]);
  assert.deepEqual(
    diagnostics("CREATE TABLE t (a integer); ALTER TABLE t ADD EXCLUDE USING brin (a WITH =)"),
    [
      'UnsupportedIndexMethodOption: ALTER TABLE public.t: access method "brin" does not support exclusion constraints',
    ],
  );
});

test("the access method's other limits are those of an index", () => {
  assert.ok(
    diagnostics(
      "CREATE TABLE t (a integer, b integer, EXCLUDE USING hash (a WITH =, b WITH =))",
    ).some((item) => item.includes("does not support multicolumn indexes")),
  );
  assert.ok(
    diagnostics(
      "CREATE EXTENSION btree_gist; CREATE TABLE t (a integer, EXCLUDE USING gist (a DESC WITH =))",
    ).some((item) => item.includes("ASC, DESC and NULLS options")),
  );
});

test("a wrong WITH list, an undeclared column and a repeated name are refused", () => {
  assert.deepEqual(diagnostics("CREATE TABLE t (a integer, EXCLUDE (a WITH =) WITH (nope = 1))"), [
    'IncompatibleChange: table public.t: unrecognized parameter "nope"',
  ]);
  assert.ok(
    diagnostics("CREATE TABLE t (a integer, EXCLUDE (nope WITH =))").some((item) =>
      item.startsWith("UndeclaredColumn"),
    ),
  );
  assert.ok(
    diagnostics("CREATE TABLE t (a integer, EXCLUDE (a WITH =) INCLUDE (nope))").some((item) =>
      item.startsWith("UndeclaredColumn"),
    ),
  );
  assert.ok(
    diagnostics(
      "CREATE TABLE t (a integer, CONSTRAINT x EXCLUDE (a WITH =)); ALTER TABLE t ADD CONSTRAINT x EXCLUDE (a WITH <>)",
    ).length > 0,
  );
});

test("operators are recorded as written and not checked", () => {
  const [item] = excludes("CREATE TABLE t (a integer, EXCLUDE (a WITH @@@))");
  const [element] = item!.properties["elements"] as readonly Record<string, unknown>[];
  assert.equal(element!["operator"], "@@@");
});

test("dropping a column the constraint reads drops it, renaming follows", () => {
  const base =
    "CREATE TABLE t (a integer, b integer, c integer, CONSTRAINT x EXCLUDE ((a + b) WITH =, c WITH =) WHERE (b > 0))";
  assert.deepEqual(modelOf(`${base}; ALTER TABLE t DROP COLUMN b`).tables[0]!.constraints, []);
  assert.deepEqual(modelOf(`${base}; ALTER TABLE t DROP COLUMN c`).tables[0]!.constraints, []);
  const renamed = JSON.stringify(
    modelOf(`${base}; ALTER TABLE t RENAME COLUMN b TO z`).tables[0]!.constraints,
  );
  assert.ok(renamed.includes('"column":"z"') && !renamed.includes('"column":"b"'));
  const inc = modelOf(
    "CREATE TABLE t (a integer, b integer, CONSTRAINT x EXCLUDE (a WITH =) INCLUDE (b)); ALTER TABLE t RENAME COLUMN b TO z",
  );
  assert.deepEqual(inc.tables[0]!.constraints[0]!.properties["include"], ["z"]);
});

test("the constraint is renamed and dropped by name, and its index takes the name", () => {
  const model = modelOf(
    "CREATE TABLE t (a integer, CONSTRAINT x EXCLUDE (a WITH =)); ALTER TABLE t RENAME CONSTRAINT x TO y",
  );
  assert.equal(model.tables[0]!.constraints[0]!.properties["name"], "y");
  assert.deepEqual(
    modelOf(
      "CREATE TABLE t (a integer, CONSTRAINT x EXCLUDE (a WITH =)); ALTER TABLE t DROP CONSTRAINT x",
    ).tables[0]!.constraints,
    [],
  );
});

test("ALTER INDEX on the index of an EXCLUDE sets its properties", () => {
  const model = modelOf(
    "CREATE TABLE t (a integer, CONSTRAINT x EXCLUDE (a WITH =)); ALTER INDEX x SET (fillfactor = 70); ALTER INDEX x SET TABLESPACE fast",
  );
  const [item] = model.tables[0]!.constraints;
  assert.deepEqual(item!.properties["parameters"], ["fillfactor=70"]);
  assert.equal(item!.properties["tablespace"], "fast");
  assert.ok(
    diagnostics(
      "CREATE TABLE t (a integer, CONSTRAINT x EXCLUDE ((a + 1) WITH =)); ALTER INDEX x ALTER COLUMN 1 SET STATISTICS 100",
    ).length > 0,
  );
});

test("a deferrable EXCLUDE has a recheck trigger state, CLUSTER ON follows the index", () => {
  assert.ok(
    modelOf(
      "CREATE EXTENSION btree_gist; CREATE TABLE t (a integer, CONSTRAINT x EXCLUDE USING gist (a WITH =) DEFERRABLE); ALTER TABLE t CLUSTER ON x",
    ).tables.length > 0,
  );
  assert.ok(
    diagnostics(
      "CREATE TABLE t (a integer, CONSTRAINT x EXCLUDE (a WITH =) WHERE (a > 0)); ALTER TABLE t CLUSTER ON x",
    ).length > 0,
  );
  assert.ok(
    diagnostics(
      "CREATE TABLE t (a integer, CONSTRAINT x EXCLUDE (a WITH =)); ALTER TABLE t REPLICA IDENTITY USING INDEX x",
    ).length > 0,
  );
});

test("an EXCLUDE written back keeps all its clauses, and a schema without one is unchanged", () => {
  const sql =
    'CREATE EXTENSION btree_gist; CREATE TABLE t (a integer, b integer, c text, CONSTRAINT x EXCLUDE USING gist (a WITH =, (b + 1) WITH <>, c COLLATE "C" WITH <) INCLUDE (b) WITH (fillfactor = 70) USING INDEX TABLESPACE fast WHERE (a > 0) DEFERRABLE INITIALLY DEFERRED)';
  assert.deepEqual(
    modelOf(written(sql)).tables[0]!.constraints,
    modelOf(sql).tables[0]!.constraints,
  );
  assert.ok(
    !/EXCLUDE/.test(written("CREATE TABLE t (a integer UNIQUE, b integer, PRIMARY KEY (b))")),
  );
});

const migration = (before: string, after: string) => {
  const from = modelOf(before);
  const to = modelOf(after);
  return Effect.runSync(script(upMigration(from, to), from, to));
};

test("a change of the index properties alone is an ALTER INDEX, not a rebuild", () => {
  const base = "CREATE TABLE t (a integer, CONSTRAINT x EXCLUDE (a WITH =)";
  const sql = migration(`${base} WITH (fillfactor = 70))`, `${base} WITH (fillfactor = 80))`);
  assert.match(sql, /ALTER INDEX public\.x SET \(fillfactor = 80\)/);
  assert.ok(!/DROP CONSTRAINT|ADD CONSTRAINT/.test(sql), sql);
  // A change of an element is a drop and an add.
  const rebuilt = migration(
    `${base})`,
    "CREATE TABLE t (a integer, CONSTRAINT x EXCLUDE (a WITH =) WHERE (a > 0))",
  );
  assert.match(
    rebuilt,
    /DROP CONSTRAINT x;[\s\S]*ADD CONSTRAINT x EXCLUDE \(a WITH =\) WHERE \(a > 0\)/,
  );
});

test("a new deferrable EXCLUDE creates an internal trigger whose state is written", () => {
  const sql = migration(
    "CREATE TABLE t (a integer)",
    "CREATE TABLE t (a integer, CONSTRAINT x EXCLUDE (a WITH =) DEFERRABLE); ALTER TABLE t DISABLE TRIGGER ALL",
  );
  assert.match(
    sql,
    /ADD CONSTRAINT x EXCLUDE \(a WITH =\) DEFERRABLE;\nALTER TABLE public\.t DISABLE TRIGGER ALL/,
  );
});
