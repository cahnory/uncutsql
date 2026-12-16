// The explicit row constructor `ROW(…)` (ADR 0057 planning decision D1) and the subfield targets of
// INSERT and UPDATE: they parse and print canonically, are typed `record` (a composite where cast),
// and replay against the composite type of the column.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { dialect, schema } from "../src/index.ts";
import type { CastExpression, RowExpression } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { modelOf, resultLabels } from "./fixtures/query-result-cases.ts";

const documentCodec = document(schema, trivia);

const roundTrip = (sql: string, expected = sql) => {
  const value = Effect.runSync(documentCodec.decode(sql));
  const printed = Effect.runSync(documentCodec.encode(value));
  assert.equal(printed.trim().replace(/;$/, ""), expected);
  assert.deepEqual(Effect.runSync(documentCodec.decode(printed)), value);
  return value[0];
};

const diagnostics = (sql: string) => {
  const result = Effect.runSync(
    Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );
  return Result.isFailure(result)
    ? (
        result.failure as { diagnostics: readonly { code: string; message: string }[] }
      ).diagnostics.map(({ code, message }) => `${code}: ${message}`)
    : [];
};

const setup = "CREATE TYPE pt AS (x integer, y integer); CREATE TABLE st (p pt, n integer);";

test("ROW(…) and ROW() round-trip as typed nodes", () => {
  const view = roundTrip(
    "create view v as select row(1, 'a'), row(), row(1)::pt, cast(row(1, 2) as pt)",
    "CREATE VIEW v AS SELECT ROW(1, 'a'), ROW(), ROW(1)::pt, CAST(ROW(1, 2) AS pt)",
  ) as unknown;
  assert.ok(view !== undefined);
  const casted = roundTrip("CREATE VIEW v AS SELECT CAST(ROW(1, 2) AS pt)") as unknown as {
    query: { body: { columns: { expression: CastExpression }[] } };
  };
  const cast = casted.query.body.columns[0]!.expression;
  assert.equal(cast.expression._tag, "RowExpression");
  assert.equal((cast.expression as RowExpression).elements.length, 2);
});

test("the implicit row (a, b) is a row with the implicit mark, typed record", () => {
  const view = roundTrip("CREATE VIEW v AS SELECT (1, 'a'), (1, 2)::pt AS p") as unknown as {
    query: { body: { columns: { expression: CastExpression | RowExpression }[] } };
  };
  const [row, cast] = view.query.body.columns.map((column) => column.expression);
  assert.deepEqual(row, {
    _tag: "RowExpression",
    elements: [
      { _tag: "NumericLiteral", value: "1" },
      { _tag: "StringLiteral", value: "a" },
    ],
    implicit: true,
  });
  assert.equal((cast as CastExpression).expression._tag, "RowExpression");
  const model = modelOf(setup);
  assert.deepEqual(resultLabels("SELECT (1, 2) AS r, (1, 2)::pt AS p", model), [
    "r:record",
    "p:pt",
  ]);
  // `(a)` is a parenthesized expression, and `ROW(a)` stays explicit.
  assert.deepEqual(resultLabels("SELECT (1) AS a, ROW(1) AS b", model), ["a:integer", "b:record"]);
});

test("ROW(…) is typed record and its composite cast is typed as the composite", () => {
  const model = modelOf(setup);
  assert.deepEqual(resultLabels("SELECT ROW(1, 2) AS r", model), ["r:record"]);
  assert.deepEqual(resultLabels("SELECT ROW() AS r", model), ["r:record"]);
  assert.deepEqual(resultLabels("SELECT ROW(1, 2)::pt AS r", model), ["r:pt"]);
  assert.deepEqual(resultLabels("SELECT CAST(ROW(1, 2) AS pt) AS r", model), ["r:pt"]);
  // An unnamed row column is `row`, as PostgreSQL names it.
  assert.deepEqual(resultLabels("SELECT ROW(1, 2)", model), ["row:record"]);
});

test("a cast of ROW(…) to a composite type of another width is refused with PostgreSQL's message", () => {
  for (const [row, width] of [
    ["ROW(1)", "few"],
    ["ROW(1, 2, 3)", "many"],
    ["ROW()", "few"],
  ] as const) {
    const found = diagnostics(`${setup} CREATE VIEW v AS SELECT ${row}::pt AS r`);
    assert.equal(found.length, 1, row);
    assert.match(
      found[0]!,
      new RegExp(
        `^IncompatibleChange: .*cannot cast type record to pt\\. Input has too ${width} columns`,
      ),
    );
  }
  assert.deepEqual(diagnostics(`${setup} CREATE VIEW v AS SELECT ROW(1, 2)::pt AS r`), []);
});

test("INSERT and UPDATE subfield targets are resolved against the column's composite type", () => {
  assert.deepEqual(diagnostics(`${setup} INSERT INTO st (p.x, p.y) VALUES (1, 2)`), []);
  assert.deepEqual(diagnostics(`${setup} UPDATE st SET p.x = 3`), []);
  const missing = diagnostics(`${setup} UPDATE st SET p.z = 3`);
  assert.equal(missing.length, 1);
  assert.match(
    missing[0]!,
    /^UndeclaredColumn: .*cannot assign to field "z" of column "p" because there is no such column in data type pt/,
  );
  const insert = diagnostics(`${setup} INSERT INTO st (p.z) VALUES (1)`);
  assert.match(insert[0]!, /^UndeclaredColumn: .*field "z" of column "p"/);
  const plain = diagnostics(`${setup} UPDATE st SET n.x = 3`);
  assert.match(
    plain[0]!,
    /^WrongObjectKind: .*cannot assign to field "x" of column "n" because its type integer is not a composite type/,
  );
  assert.match(
    diagnostics(`${setup} INSERT INTO st (n.x) VALUES (1)`)[0]!,
    /^WrongObjectKind: .*type integer is not a composite type/,
  );
});

test("a nested subfield target is checked down the path", () => {
  const nested =
    "CREATE TYPE inner_t AS (z integer); CREATE TYPE outer_t AS (i inner_t, w integer); CREATE TABLE st (o outer_t);";
  assert.deepEqual(diagnostics(`${nested} UPDATE st SET o.i.z = 1`), []);
  assert.match(diagnostics(`${nested} UPDATE st SET o.i.q = 1`)[0]!, /field "q" of column "o"/);
  assert.match(
    diagnostics(`${nested} UPDATE st SET o.w.q = 1`)[0]!,
    /type integer is not a composite type/,
  );
});

test("ROW(…) in a written value stays an opaque value over its reads", () => {
  assert.deepEqual(diagnostics(`${setup} INSERT INTO st (p) VALUES (ROW(1, 2))`), []);
  assert.deepEqual(diagnostics(`${setup} UPDATE st SET p = ROW(n, n)`), []);
});
