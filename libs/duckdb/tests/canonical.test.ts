// The canonical model of ADR 0014 Decision 7 item 1: its reductions, its refusals, stability under
// JSON restoration, and `liveDataType`. Native item 1 of `tests/native/migrations.ts` compares it
// with the catalog.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { EncodeError, ParseError } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { canonicalDatabaseSchema, liveDataType, MigrationPlanError } from "../src/index.ts";
import { formatDataType } from "../src/model/data-type.ts";
import { modelOf } from "./workflow.ts";

const canonical = (model: DatabaseSchema): DatabaseSchema =>
  Effect.runSync(canonicalDatabaseSchema(model));

const canonicalOf = (sql: string): DatabaseSchema => canonical(modelOf(sql));

const main = { identity: { name: "main" }, name: "main", options: { "duckdb:predefined": true } };

test("namespaces are sorted with main, tables and views by identity, views without query", () => {
  assert.deepEqual(
    canonicalOf(`CREATE SCHEMA zeta; CREATE SCHEMA Alpha; CREATE TABLE zeta.b (x INTEGER);
      CREATE TABLE a (x INTEGER); CREATE VIEW zeta.v (y) AS SELECT x FROM zeta.b`),
    {
      namespaces: [
        { identity: { name: "alpha" }, name: "Alpha", options: {} },
        main,
        { identity: { name: "zeta" }, name: "zeta", options: {} },
      ],
      tables: [
        {
          columns: [{ constraints: [], dataType: { name: "integer" }, key: "x", name: "x" }],
          constraints: [],
          identity: { name: "a", schema: "main" },
          name: "a",
          options: {},
        },
        {
          columns: [{ constraints: [], dataType: { name: "integer" }, key: "x", name: "x" }],
          constraints: [],
          identity: { name: "b", schema: "zeta" },
          name: "b",
          options: {},
        },
      ],
      views: [{ identity: { name: "v", schema: "zeta" }, name: "v", query: null }],
    },
  );
});

test("placement and declaration order of keys and checks are erased, column order is kept", () => {
  assert.deepEqual(
    canonicalOf(`CREATE TABLE p (id INTEGER PRIMARY KEY);
      CREATE TABLE t (a INTEGER PRIMARY KEY, b VARCHAR UNIQUE CHECK (b <> ''),
        c INTEGER REFERENCES p)`),
    canonicalOf(`CREATE TABLE p (id INTEGER, PRIMARY KEY (id));
      CREATE TABLE t (a INTEGER, b VARCHAR, c INTEGER, CHECK (b <> ''),
        FOREIGN KEY (c) REFERENCES p (id), UNIQUE (b), PRIMARY KEY (a))`),
  );
  assert.notDeepEqual(
    canonicalOf("CREATE TABLE t (a INTEGER, b INTEGER)"),
    canonicalOf("CREATE TABLE t (b INTEGER, a INTEGER)"),
  );
});

test("columns keep NotNull, then Default and Generated as presence only", () => {
  const [table] = canonicalOf(`CREATE TABLE t (id INTEGER PRIMARY KEY, a INTEGER NOT NULL DEFAULT 1,
    b INTEGER DEFAULT NULL, c INTEGER AS (a + 1), d INTEGER)`).tables;
  assert.deepEqual(
    table!.columns.map((column) => [column.key, column.constraints.map((item) => item.kind)]),
    [
      ["id", ["NotNull"]],
      ["a", ["NotNull", "Default"]],
      ["b", ["Default"]],
      ["c", ["Generated"]],
      ["d", []],
    ],
  );
  assert.ok(
    table!.columns.every((column) =>
      column.constraints.every((item) => !Object.keys(item.properties).length),
    ),
  );
  assert.deepEqual(
    canonicalOf("CREATE TABLE t (a INTEGER DEFAULT 1, b INTEGER AS (a * 2))"),
    canonicalOf("CREATE TABLE t (a INTEGER DEFAULT 2, b INTEGER AS (a + 7))"),
  );
});

test("a check is reduced to the sorted columns it reads", () => {
  const [table] = canonicalOf(
    "CREATE TABLE t (a INTEGER, b INTEGER, s STRUCT(f INTEGER), CHECK (b > a AND t.a > 0 AND s.f > 0), CHECK (true))",
  ).tables;
  // Sorted by their JSON text.
  assert.deepEqual(table!.constraints, [
    { kind: "Check", properties: { columns: ["a", "b", "s"] } },
    { kind: "Check", properties: { columns: [] } },
  ]);
  assert.deepEqual(
    canonicalOf("CREATE TABLE t (a INTEGER, b INTEGER, CHECK (a > b))"),
    canonicalOf("CREATE TABLE t (a INTEGER, b INTEGER, CHECK (b < a + 1))"),
  );
});

test("indexes are sorted by key, with column terms kept and expressions reduced", () => {
  const [table] = canonicalOf(`CREATE TABLE t (a INTEGER, B INTEGER);
    CREATE UNIQUE INDEX z ON t (B, (a + 1)); CREATE INDEX Y ON t (a)`).tables;
  assert.deepEqual(table!.indexes, [
    { key: "y", name: "Y", terms: [{ column: "a" }], unique: false, where: null },
    {
      key: "z",
      name: "z",
      terms: [{ column: "b" }, { expression: null }],
      unique: true,
      where: null,
    },
  ]);
});

test("the canonical model of every valid fixture is stable under JSON restoration", () => {
  const valid = new URL("./fixtures/schema/valid/", import.meta.url);
  for (const file of globSync("*.sql", { cwd: valid }).toSorted()) {
    const model = modelOf(readFileSync(new URL(file, valid), "utf8"));
    const result = canonical(model);
    assert.deepEqual(canonical(JSON.parse(JSON.stringify(model))), result, file);
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result, file);
  }
});

test("models the subset cannot write fail with EncodeError, reserved names with ReservedName", () => {
  const model = modelOf("CREATE TABLE t (a INTEGER)");
  const options = Effect.runSync(
    Effect.result(
      canonicalDatabaseSchema({ ...model, tables: [{ ...model.tables[0]!, options: { x: 1 } }] }),
    ),
  );
  assert.ok(Result.isFailure(options) && options.failure instanceof EncodeError);
  const reserved = Effect.runSync(
    Effect.result(
      canonicalDatabaseSchema(modelOf(`CREATE TABLE "__uncutsql_migrations" (a INTEGER)`)),
    ),
  );
  assert.ok(Result.isFailure(reserved) && reserved.failure instanceof MigrationPlanError);
  assert.deepEqual(
    reserved.failure.diagnostics.map((item) => [item.code, item.table]),
    [["ReservedName", { name: "__uncutsql_migrations", schema: "main" }]],
  );
});

test("liveDataType reads the catalog's type text into the model value", () => {
  for (const [text, type] of [
    ["INTEGER", { name: "integer" }],
    ["DECIMAL(18,3)", { name: "decimal", precision: 18, scale: 3 }],
    ["VARCHAR[]", { element: { name: "varchar" }, name: "list" }],
    ["INTEGER[3]", { element: { name: "integer" }, length: 3, name: "array" }],
    [
      'STRUCT(a INTEGER, "B c" VARCHAR)',
      {
        fields: [
          { key: "a", name: "a", type: { name: "integer" } },
          { key: "b c", name: "B c", type: { name: "varchar" } },
        ],
        name: "struct",
      },
    ],
    ["MAP(VARCHAR, BIGINT)", { key: { name: "varchar" }, name: "map", value: { name: "bigint" } }],
    ["ENUM('a', 'it''s')", { name: "enum", values: ["a", "it's"] }],
  ] as const) {
    const value = Effect.runSync(liveDataType(text));
    assert.deepEqual(value, type, text);
    assert.equal(Effect.runSync(formatDataType(value)), text);
  }
  const failure = Effect.runSync(Effect.result(liveDataType("INTEGER extra")));
  assert.ok(Result.isFailure(failure) && failure.failure instanceof ParseError);
});
