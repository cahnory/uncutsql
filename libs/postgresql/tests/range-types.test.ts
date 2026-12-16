// ADR 0057 Decision 5.5: range types, their multirange types and constructors. The native checks
// of the same facts are in `native/range-types.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const model = (sql: string): DatabaseSchema => Effect.runSync(toDatabaseSchema(parse(sql)));
const write = (value: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(value), (statements) => schemaDocument.encode(statements)),
  );

/** The diagnostics of `sql`, as `[code, message]`. */
const refusals = (sql: string): readonly (readonly [string, string])[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  assert.ok(Result.isFailure(result), `${sql} is refused`);
  return (result.failure as SchemaDiffError).diagnostics.map((item) => [item.code, item.message]);
};

test("a range type round-trips with every option in canonical order", () => {
  const source =
    'CREATE TYPE r AS RANGE (SUBTYPE = INTEGER, SUBTYPE_OPCLASS = int4_ops, COLLATION = "C", CANONICAL = f, SUBTYPE_DIFF = pg_catalog.int4mi, MULTIRANGE_TYPE_NAME = s.m);';
  const ast = parse(source);
  assert.equal(ast[0]!._tag, "CreateRangeType");
  assert.equal(Effect.runSync(schemaDocument.encode(ast)), source);
});

test("an unknown or repeated option is a syntax error", () => {
  for (const sql of [
    "CREATE TYPE r AS RANGE (SUBTYPE = integer, FOO = 1);",
    "CREATE TYPE r AS RANGE (SUBTYPE = integer, SUBTYPE = integer);",
    "CREATE TYPE r AS RANGE ();",
  ]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(schemaDocument.decode(sql)))), sql);
  }
});

test("a range type is modelled with the options that differ from the defaults", () => {
  const database = model(`
    CREATE TYPE plain AS RANGE (SUBTYPE = integer, SUBTYPE_OPCLASS = int4_ops);
    CREATE TYPE text_r AS RANGE (SUBTYPE = text, SUBTYPE_OPCLASS = text_pattern_ops, COLLATION = "C");
    CREATE TYPE defaulted AS RANGE (SUBTYPE = text, COLLATION = "default", MULTIRANGE_TYPE_NAME = defaulted_multirange);
    CREATE TYPE named AS RANGE (SUBTYPE = float8, SUBTYPE_DIFF = float8mi, MULTIRANGE_TYPE_NAME = nm);
  `);
  const byName = Object.fromEntries((database.types ?? []).map((type) => [type.name, type]));
  assert.equal(byName["plain"]!.kind, "range");
  assert.deepEqual(byName["plain"]!.definition, { "postgresql:subtype": { name: "integer" } });
  assert.deepEqual(byName["defaulted"]!.definition, { "postgresql:subtype": { name: "text" } });
  assert.deepEqual(byName["text_r"]!.definition, {
    "postgresql:collation": { name: "C" },
    "postgresql:subtype": { name: "text" },
    "postgresql:subtype-opclass": "text_pattern_ops",
  });
  assert.deepEqual(byName["named"]!.definition, {
    "postgresql:multirange": { name: "nm", schema: "public" },
    "postgresql:subtype": { name: "double precision" },
    "postgresql:subtype-diff": { name: "float8mi", schema: "pg_catalog" },
  });
});

test("a range type is written back after the types it uses", () => {
  const sql = `CREATE TYPE c AS (a integer);
CREATE TYPE r AS RANGE (SUBTYPE = c);
CREATE TYPE t AS RANGE (SUBTYPE = float8, MULTIRANGE_TYPE_NAME = tm);
CREATE TABLE x (a r, b t, d tm);`;
  const written = write(model(sql));
  assert.ok(written.indexOf("CREATE TYPE public.c") < written.indexOf("CREATE TYPE public.r"));
  assert.match(written, /MULTIRANGE_TYPE_NAME = public\.tm/);
  const byName = (value: DatabaseSchema) =>
    value.types?.toSorted((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(byName(model(written)), byName(model(sql)));
});

test("the multirange type resolves, constructors are declared, domains are anything", () => {
  const database = model(
    `
    CREATE TYPE intr AS RANGE (SUBTYPE = integer);
    CREATE TABLE t (a intr, b intmultirange_x, c intr[]);
  `.replace("intmultirange_x", "intr_multirange"),
  );
  assert.equal(database.tables[0]!.columns.length, 3);
  const query = `
    CREATE TYPE intr AS RANGE (SUBTYPE = integer);
    CREATE VIEW v AS SELECT intr(1, 2) AS a, intr(1, 2, '[]') AS b, intr_multirange() AS c,
      intr_multirange(intr(1, 2), intr(5, 6)) AS d;
  `;
  assert.equal(model(query).views?.length, 1);
});

test("range declarations are checked as PostgreSQL checks them", () => {
  const cases: readonly (readonly [string, string, string])[] = [
    ['CREATE TYPE r AS RANGE (COLLATION = "C");', "IncompatibleChange", '"subtype" is required'],
    [
      'CREATE TYPE r AS RANGE (SUBTYPE = integer, COLLATION = "C");',
      "InvalidDataType",
      "subtype does not support collation",
    ],
    [
      "CREATE SCHEMA nope; CREATE TYPE r AS RANGE (SUBTYPE = text, COLLATION = nope.c);",
      "UndeclaredCollation",
      "does not exist",
    ],
    [
      "CREATE TYPE r AS RANGE (SUBTYPE = integer, SUBTYPE_OPCLASS = text_ops);",
      "IncompatibleChange",
      'operator class "text_ops" does not accept data type integer',
    ],
    [
      "CREATE TYPE r AS RANGE (SUBTYPE = integer, SUBTYPE_OPCLASS = nope);",
      "UndeclaredOperatorClass",
      'operator class "nope" does not exist for access method "btree"',
    ],
    [
      "CREATE TYPE r AS RANGE (SUBTYPE = integer, CANONICAL = f);",
      "IncompatibleChange",
      "cannot specify a canonical function without a pre-created shell type",
    ],
    [
      "CREATE TYPE r AS RANGE (SUBTYPE = integer, SUBTYPE_DIFF = nope);",
      "UndeclaredFunction",
      "function nope(integer, integer) does not exist",
    ],
    [
      "CREATE TYPE r AS RANGE (SUBTYPE = integer, SUBTYPE_DIFF = int4pl);",
      "IncompatibleChange",
      "int4pl(integer, integer) must return type double precision",
    ],
    [
      "CREATE TYPE r AS RANGE (SUBTYPE = integer, SUBTYPE_DIFF = float8mi);",
      "UndeclaredFunction",
      "function float8mi(integer, integer) does not exist",
    ],
    [
      "CREATE TYPE r AS RANGE (SUBTYPE = integer, MULTIRANGE_TYPE_NAME = r);",
      "DuplicateType",
      'type "r" already exists',
    ],
    [
      "CREATE TYPE r AS RANGE (SUBTYPE = integer); CREATE TYPE r AS RANGE (SUBTYPE = integer);",
      "DuplicateType",
      'type "r" already exists',
    ],
    [
      "CREATE TABLE r_multirange (a integer); CREATE TYPE r AS RANGE (SUBTYPE = integer);",
      "DuplicateType",
      'type "r_multirange" already exists',
    ],
    [
      "CREATE TYPE r AS RANGE (SUBTYPE = integer); CREATE TYPE r_multirange AS ENUM ('a');",
      "DuplicateType",
      'type "r_multirange" already exists',
    ],
    [
      "CREATE TYPE r AS RANGE (SUBTYPE = integer); CREATE TABLE r_multirange (a integer);",
      "DuplicateType",
      "r_multirange",
    ],
    [
      "CREATE TYPE s; CREATE TYPE r AS RANGE (SUBTYPE = s);",
      "UndeclaredType",
      'type "s" is only a shell',
    ],
    [
      "CREATE TYPE r AS RANGE (SUBTYPE = integer); DROP TYPE r_multirange;",
      "DependentObject",
      "type public.r requires it",
    ],
    [
      "CREATE TYPE r AS RANGE (SUBTYPE = integer); ALTER TYPE r ADD VALUE 'a';",
      "WrongObjectKind",
      "is not an enum",
    ],
  ];
  for (const [sql, code, message] of cases) {
    const found = refusals(sql);
    assert.equal(found[0]![0], code, `${sql}: ${JSON.stringify(found)}`);
    assert.ok(found[0]![1].includes(message), `${sql}: ${found[0]![1]}`);
  }
});

test("a range type completes its shell type", () => {
  const database = model("CREATE TYPE r; CREATE TYPE r AS RANGE (SUBTYPE = integer);");
  assert.deepEqual(
    database.types?.map((type) => type.kind),
    ["range"],
  );
});

test("DROP TYPE drops the multirange with the range; dependents refuse or cascade", () => {
  assert.equal(model("CREATE TYPE r AS RANGE (SUBTYPE = integer); DROP TYPE r;").types, undefined);
  const dependents = `CREATE TYPE r AS RANGE (SUBTYPE = integer);
    CREATE TABLE t (a r_multirange, b r, c integer);`;
  const refused = refusals(`${dependents} DROP TYPE r;`);
  assert.equal(refused[0]![0], "DependentObject");
  const cascaded = model(`${dependents} DROP TYPE r CASCADE;`);
  assert.deepEqual(
    cascaded.tables[0]!.columns.map((column) => column.name),
    ["c"],
  );
  const subtype = `CREATE TYPE c AS (a integer); CREATE TYPE r AS RANGE (SUBTYPE = c);`;
  assert.equal(refusals(`${subtype} DROP TYPE c;`)[0]![0], "DependentObject");
  assert.deepEqual(model(`${subtype} DROP TYPE c CASCADE;`).types, undefined);
});
