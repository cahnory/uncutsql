import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, ParseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { createTable, grammar } from "../src/index.ts";
import type { ColumnDefinition, CreateTable, TableElement } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const { columnDefinition } = grammar;

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const decode = <A>(codec: Codec<A>, source: string) =>
  run(Effect.result(document(codec, trivia).decode(source)));

const parse = <A>(codec: Codec<A>, source: string): A => {
  const result = decode(codec, source);
  assert.ok(Result.isSuccess(result), `${source}: ${String(result)}`);
  return result.success as A;
};

const format = <A>(codec: Codec<A>, value: A): string => run(codec.encode(value));

/** parse → format gives `canonical`, and canonical parses back to the same AST. */
const roundTrip = <A>(codec: Codec<A>, source: string, canonical: string): void => {
  const value = parse(codec, source);
  assert.equal(format(codec, value), canonical, source);
  assert.deepEqual(parse(codec, canonical), value, canonical);
};

/** Asserts a committed ParseError naming `message`, at `offset` when given. */
const committed = <A>(codec: Codec<A>, source: string, message: string, offset?: number): void => {
  const result = decode(codec, source);
  assert.ok(Result.isFailure(result), `${source} should fail`);
  const error: unknown = result.failure;
  assert.ok(error instanceof ParseError && error.committed, `${source} fails committed`);
  assert.ok(
    error.expected.some((text) => text.includes(message)),
    `${source}: ${JSON.stringify(error.expected)}`,
  );
  if (offset !== undefined) {
    assert.equal(error.offset, offset, `${source} offset`);
  }
};

const column = (source: string): ColumnDefinition => parse(columnDefinition, source);

test("CREATE TABLE reads a qualified name, IF NOT EXISTS and its elements", () => {
  const value = parse(
    createTable,
    'create table if not exists "Sales".orders (id int primary key, unique (id))',
  );
  assert.deepEqual(value, {
    _tag: "CreateTable",
    elements: [
      {
        _tag: "ColumnDefinition",
        attributes: [{ _tag: "PrimaryKey" }],
        name: "id",
        type: { name: "integer" },
      },
      { _tag: "Unique", columns: ["id"] },
    ],
    ifNotExists: true,
    name: "orders",
    schema: "Sales",
  } satisfies CreateTable);
  assert.equal(
    format(createTable, value),
    "CREATE TABLE IF NOT EXISTS Sales.orders (\n  id INTEGER PRIMARY KEY,\n  UNIQUE (id)\n)",
  );
  // Keywords after a dot are names.
  assert.equal(parse(createTable, "CREATE TABLE s.select (a INTEGER)").name, "select");
  assert.equal("schema" in parse(createTable, "CREATE TABLE t (a INTEGER)"), false);
});

test("nested-type columns keep their structure and format canonically", () => {
  roundTrip(
    columnDefinition,
    "doc struct(\"key\" text, items struct(n int, m map(text, union(i int, s text[])))[]) not null default {'key': 'a'}",
    `doc STRUCT("key" VARCHAR, items STRUCT(n INTEGER, m MAP(VARCHAR, UNION(i INTEGER, s VARCHAR[])))[]) NOT NULL DEFAULT {'key': 'a'}`,
  );
  roundTrip(
    columnDefinition,
    "m int[3][] default [[1, 2, 3]]",
    "m INTEGER[3][] DEFAULT [[1, 2, 3]]",
  );
  roundTrip(columnDefinition, "e enum('a', 'b') null", "e ENUM('a', 'b') NULL");
});

test("column attributes: every in-scope form", () => {
  assert.deepEqual(column("a INTEGER NOT NULL NULL UNIQUE PRIMARY KEY").attributes, [
    { _tag: "NotNull" },
    { _tag: "Null" },
    { _tag: "Unique" },
    { _tag: "PrimaryKey" },
  ]);
  assert.deepEqual(column("a INTEGER CHECK (a > 0)").attributes, [
    {
      _tag: "Check",
      expression: {
        _tag: "BinaryExpression",
        left: { _tag: "ColumnReference", path: ["a"] },
        operator: ">",
        right: { _tag: "NumericLiteral", value: "0" },
      },
    },
  ]);
  assert.deepEqual(column("a INTEGER REFERENCES s.p (id)").attributes, [
    { _tag: "References", column: "id", schema: "s", table: "p" },
  ]);
  assert.deepEqual(column("a INTEGER REFERENCES p").attributes, [
    { _tag: "References", table: "p" },
  ]);
  roundTrip(columnDefinition, 'a INTEGER references "P" ("Id")', "a INTEGER REFERENCES P (Id)");
});

test("a missing generated kind decodes as VIRTUAL and is written in full", () => {
  const expected = [
    {
      _tag: "Generated",
      expression: {
        _tag: "BinaryExpression",
        left: { _tag: "ColumnReference", path: ["a"] },
        operator: "+",
        right: { _tag: "NumericLiteral", value: "1" },
      },
      storage: "VIRTUAL",
    },
  ];
  for (const source of [
    "b INTEGER AS (a + 1)",
    "b INTEGER GENERATED ALWAYS AS (a + 1)",
    "b INTEGER as (a + 1) virtual",
  ]) {
    assert.deepEqual(column(source).attributes, expected, source);
    assert.equal(
      format(columnDefinition, column(source)),
      "b INTEGER GENERATED ALWAYS AS (a + 1) VIRTUAL",
    );
  }
});

test("DEFAULT writes a restricted expression bare and parenthesizes the rest", () => {
  roundTrip(columnDefinition, "a INTEGER DEFAULT 1 + 1", "a INTEGER DEFAULT 1 + 1");
  roundTrip(columnDefinition, "a INTEGER DEFAULT (1)", "a INTEGER DEFAULT 1");
  roundTrip(columnDefinition, "a INTEGER DEFAULT -1 NOT NULL", "a INTEGER DEFAULT -1 NOT NULL");
  roundTrip(columnDefinition, "a BOOLEAN DEFAULT NOT TRUE", "a BOOLEAN DEFAULT (NOT TRUE)");
  roundTrip(
    columnDefinition,
    "a BOOLEAN DEFAULT (NULL IS NULL)",
    "a BOOLEAN DEFAULT (NULL IS NULL)",
  );
  roundTrip(
    columnDefinition,
    "a BOOLEAN DEFAULT TRUE AND FALSE",
    "a BOOLEAN DEFAULT (TRUE AND FALSE)",
  );
  roundTrip(columnDefinition, "a DATE DEFAULT current_date", "a DATE DEFAULT CURRENT_DATE");
  roundTrip(
    columnDefinition,
    "a VARCHAR DEFAULT 'x' || 'y' PRIMARY KEY",
    "a VARCHAR DEFAULT 'x' || 'y' PRIMARY KEY",
  );
});

test("table constraints", () => {
  const elements = parse(
    createTable,
    "CREATE TABLE t (a INT, b INT, PRIMARY KEY (a, b), UNIQUE (b), CHECK (a < b), FOREIGN KEY (a, b) REFERENCES s.p (x, y), FOREIGN KEY (a) REFERENCES p)",
  ).elements.slice(2);
  assert.deepEqual(elements.slice(0, 2), [
    { _tag: "PrimaryKey", columns: ["a", "b"] },
    { _tag: "Unique", columns: ["b"] },
  ] satisfies TableElement[]);
  assert.deepEqual(elements.slice(3), [
    {
      _tag: "ForeignKey",
      columns: ["a", "b"],
      referencedColumns: ["x", "y"],
      schema: "s",
      table: "p",
    },
    { _tag: "ForeignKey", columns: ["a"], table: "p" },
  ] satisfies TableElement[]);
});

test("out-of-scope forms are committed errors that name them", () => {
  const cases: readonly (readonly [string, string, number])[] = [
    ["CREATE OR REPLACE TABLE t (a INTEGER)", "OR REPLACE is not supported", 7],
    ["CREATE TEMP TABLE t (a INTEGER)", "TEMPORARY tables are not supported", 7],
    ["CREATE TEMPORARY TABLE t (a INTEGER)", "TEMPORARY tables are not supported", 7],
    ["CREATE TABLE t AS SELECT 1", "CREATE TABLE … AS query is not supported", 15],
    [
      "CREATE TABLE memory.main.t (a INTEGER)",
      "catalog-qualified and nested-schema names are not supported",
      24,
    ],
    [
      "CREATE TABLE t (a INTEGER REFERENCES a.b.c)",
      "catalog-qualified and nested-schema names are not supported",
      40,
    ],
    ["CREATE TABLE t (a INTEGER,)", "a trailing comma is not supported", 26],
    [
      "CREATE TABLE t (a INTEGER CONSTRAINT c CHECK (a > 0))",
      "CONSTRAINT name is not supported: DuckDB derives constraint names",
      26,
    ],
    [
      "CREATE TABLE t (a INTEGER, CONSTRAINT c UNIQUE (a))",
      "CONSTRAINT name is not supported: DuckDB derives constraint names",
      27,
    ],
    [
      "CREATE TABLE t (a INTEGER REFERENCES p (id) ON DELETE RESTRICT)",
      "ON DELETE and ON UPDATE are not supported: DuckDB foreign keys take no referential action",
      44,
    ],
    [
      "CREATE TABLE t (a INTEGER, FOREIGN KEY (a) REFERENCES p ON UPDATE NO ACTION)",
      "ON DELETE and ON UPDATE are not supported",
      56,
    ],
    [
      "CREATE TABLE t (a INTEGER PRIMARY KEY DEFERRABLE)",
      "DEFERRABLE and INITIALLY DEFERRED keys are not supported",
      38,
    ],
    [
      "CREATE TABLE t (a INTEGER, UNIQUE (a) INITIALLY DEFERRED)",
      "DEFERRABLE and INITIALLY DEFERRED keys are not supported",
      38,
    ],
    ["CREATE TABLE t (a INTEGER, PRIMARY KEY (a) NOT DEFERRABLE)", "DEFERRABLE", 43],
    ["CREATE TABLE t (a VARCHAR COLLATE nocase)", "COLLATE is not supported", 26],
    ["CREATE TABLE t (a VARCHAR NOT NULL COLLATE nocase)", "COLLATE is not supported", 35],
    [
      "CREATE TABLE t (a VARCHAR USING COMPRESSION 'rle')",
      "USING COMPRESSION is not supported",
      26,
    ],
    [
      "CREATE TABLE t (a INTEGER, b AS (a))",
      "an untyped generated column is not supported: declare the generated column's type",
      29,
    ],
    [
      "CREATE TABLE t (a INTEGER, b GENERATED ALWAYS AS (a) VIRTUAL)",
      "declare the generated column's type",
      29,
    ],
    ["CREATE TABLE t (a JSON)", "JSON is not supported", 18],
    ["CREATE TABLE t (a GEOMETRY)", "GEOMETRY is not supported", 18],
    ["CREATE TABLE t (a VARCHAR(3))", "DuckDB ignores VARCHAR lengths", 25],
  ];
  for (const [source, message, offset] of cases) {
    committed(createTable, source, message, offset);
  }
});

test("forms DuckDB refuses fail with what is wrong", () => {
  committed(
    createTable,
    "CREATE TABLE t (a INTEGER AS (1) STORED)",
    "STORED generated columns are not supported",
    33,
  );
  committed(
    createTable,
    "CREATE TABLE t (a INTEGER AS (1) NOT NULL)",
    "a generated column takes no other attribute",
    33,
  );
  committed(
    createTable,
    "CREATE TABLE t (a INTEGER NOT NULL AS (1))",
    "a generated column takes no other attribute",
    35,
  );
  committed(
    createTable,
    "CREATE TABLE t (a INTEGER DEFAULT 1 DEFAULT 2)",
    "one DEFAULT per column",
    36,
  );
  committed(
    createTable,
    "CREATE TABLE t (a INTEGER PRIMARY KEY UNIQUE PRIMARY KEY)",
    "one PRIMARY KEY per column",
    45,
  );
  assert.ok(Result.isFailure(decode(createTable, "CREATE TABLE t ()")));
  assert.ok(Result.isFailure(decode(createTable, "CREATE TABLE t (a)")));
  assert.ok(
    Result.isFailure(
      decode(createTable, "CREATE TABLE t (a INTEGER GENERATED ALWAYS AS IDENTITY)"),
    ),
  );
});

test("encoding refuses what decoding refuses", () => {
  const value = column("a INTEGER AS (1)");
  const refused = (definition: unknown) =>
    Result.isFailure(run(Effect.result(columnDefinition.encode(definition as ColumnDefinition))));
  assert.ok(refused({ ...value, attributes: [...value.attributes, { _tag: "NotNull" }] }));
  assert.ok(refused({ ...value, attributes: [{ ...value.attributes[0], storage: "STORED" }] }));
  assert.ok(
    refused({
      ...value,
      attributes: [
        { _tag: "Default", expression: { _tag: "NumericLiteral", value: "1" } },
        { _tag: "Default", expression: { _tag: "NumericLiteral", value: "2" } },
      ],
    }),
  );
  assert.ok(refused({ ...value, attributes: [{ _tag: "Collate" }] }));
  const empty = { _tag: "CreateTable", elements: [], ifNotExists: false, name: "t" };
  assert.ok(Result.isFailure(run(Effect.result(createTable.encode(empty as CreateTable)))));
});

test("the member records are frozen and keyed by tag, in decoding order", () => {
  assert.ok(Object.isFrozen(grammar.columnAttributes));
  assert.ok(Object.isFrozen(grammar.tableConstraints));
  assert.ok(Object.isFrozen(grammar.statements));
  assert.deepEqual(Object.keys(grammar.columnAttributes), [
    "Check",
    "Default",
    "Generated",
    "NotNull",
    "Null",
    "PrimaryKey",
    "References",
    "Unique",
  ]);
  assert.deepEqual(Object.keys(grammar.tableConstraints), [
    "Check",
    "ForeignKey",
    "PrimaryKey",
    "Unique",
  ]);
  assert.deepEqual(Object.keys(grammar.statements), [
    "ALTER_TABLE",
    "BEGIN",
    "COMMIT",
    "DROP_INDEX",
    "DROP_SCHEMA",
    "DROP_TABLE",
    "DROP_VIEW",
    "INDEX",
    "INSERT",
    "SCHEMA",
    "SELECT",
    "TABLE",
    "VIEW",
  ]);
});
