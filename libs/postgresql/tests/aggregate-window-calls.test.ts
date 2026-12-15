// Aggregate and window calls (ADR 0057 Decision 2, PGE-06-2): `ALL`, `DISTINCT`, `ORDER BY`,
// `FILTER` and `WITHIN GROUP` on aggregates, `OVER` with every frame form, the refusals PostgreSQL
// makes of their placement, and their lowering in the data-flow model.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DataFlow } from "@uncutsql/core";

import { dialect, expression } from "../src/index.ts";
import type { Expression } from "../src/index.ts";
import { lastFlow, verdict } from "./fit-verdict.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const full = document(expression);

const roundTrip = (source: string, expected = source) => {
  const value = run(full.decode(source));
  const rendered = run(full.encode(value));
  assert.equal(rendered, expected, source);
  assert.deepEqual(run(full.decode(rendered)), value, source);
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, `${source} survives JSON`);
  return value as Extract<Expression, { _tag: "FunctionCall" }>;
};

test("aggregate calls keep DISTINCT, ORDER BY, WITHIN GROUP and FILTER", () => {
  assert.equal(roundTrip("sum(ALL a)", "sum(a)").distinct, undefined);
  assert.equal(roundTrip("count(DISTINCT a)").distinct, true);
  const ordered = roundTrip("array_agg(DISTINCT a ORDER BY b DESC NULLS FIRST, c USING >)");
  assert.equal(ordered.orderBy?.length, 2);
  roundTrip("string_agg(a, ',' ORDER BY a)");
  roundTrip("f(a, VARIADIC b ORDER BY c)");
  assert.equal(roundTrip("count(*) FILTER (WHERE a > 0)").filter?._tag, "BinaryExpression");
  const within = roundTrip("percentile_cont(0.5) WITHIN GROUP (ORDER BY a) FILTER (WHERE b > 0)");
  assert.equal(within.withinGroup?.length, 1);
  roundTrip("mode() WITHIN GROUP (ORDER BY a DESC)");
  roundTrip("rank(1, 2) WITHIN GROUP (ORDER BY a, b)");
});

test("window calls keep the window name, the definition and every frame form", () => {
  assert.equal(roundTrip("rank() OVER w").window, "w");
  assert.deepEqual(roundTrip("row_number() OVER ()").over, {});
  assert.equal(roundTrip("sum(a) OVER (w)").over?.existing, "w");
  roundTrip("sum(a) FILTER (WHERE a > 0) OVER (PARTITION BY b ORDER BY c)");
  for (const mode of ["ROWS", "RANGE", "GROUPS"]) {
    roundTrip(`sum(a) OVER (ORDER BY b ${mode} UNBOUNDED PRECEDING)`);
    roundTrip(`sum(a) OVER (ORDER BY b ${mode} BETWEEN 1 PRECEDING AND 2 FOLLOWING)`);
    roundTrip(`sum(a) OVER (ORDER BY b ${mode} BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING)`);
  }
  for (const exclusion of ["CURRENT ROW", "GROUP", "TIES"]) {
    roundTrip(
      `sum(a) OVER (ORDER BY b ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING EXCLUDE ${exclusion})`,
    );
  }
  roundTrip(
    "sum(a) OVER (ORDER BY b ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING EXCLUDE NO OTHERS)",
    "sum(a) OVER (ORDER BY b ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING)",
  );
});

test("a malformed call is a parse error", () => {
  for (const source of [
    "count(ALL *)",
    "f(ALL)",
    "f(DISTINCT)",
    "f(a ORDER a)",
    "f(a) WITHIN GROUP (a)",
    "f(a) FILTER (a)",
    "f(a) OVER",
    "f(a) OVER (ROWS 1 FOLLOWING)",
  ]) {
    assert.ok(Result.isFailure(run(Effect.result(full.decode(source)))), source);
  }
});

const structure = "CREATE TABLE t (id integer PRIMARY KEY, n integer, s text);\n";
const diagnostics = (sql: string): readonly string[] => {
  const result = run(
    Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );
  return Result.isFailure(result)
    ? (
        result.failure as { diagnostics: readonly { code: string; message: string }[] }
      ).diagnostics.map(({ code, message }) => `${code}: ${message}`)
    : [];
};

test("PostgreSQL's refusals of a call's place are IncompatibleChange", () => {
  for (const [sql, message] of [
    ["SELECT n FROM t WHERE sum(n) > 0", "aggregate functions are not allowed in WHERE"],
    ["SELECT sum(sum(n)) FROM t", "aggregate function calls cannot be nested"],
    ["SELECT row_number() FROM t", "window function row_number requires an OVER clause"],
    [
      "SELECT abs(n) FILTER (WHERE n > 0) FROM t",
      "FILTER specified, but abs is not an aggregate function",
    ],
    ["SELECT rank() OVER w FROM t", 'window "w" does not exist'],
    ["SELECT n FROM t WHERE (SELECT sum(n)) > 0", ""],
    ["SELECT n FROM t FOR UPDATE", ""],
  ] as const) {
    assert.deepEqual(
      diagnostics(`${structure}${sql};`),
      message === "" ? [] : [`IncompatibleChange: ${message}`],
      sql,
    );
  }
  // A window or aggregate of a subquery is its own.
  assert.deepEqual(
    diagnostics(`${structure}SELECT n FROM t WHERE n > (SELECT max(n) FROM t);`),
    [],
  );
});

test("calls in a view parse", () => {
  for (const select of [
    "sum(n) FILTER (WHERE n > 0)",
    "row_number() OVER (ORDER BY id)",
    "string_agg(s, ',' ORDER BY s)",
    "percentile_disc(0.5) WITHIN GROUP (ORDER BY n)",
  ]) {
    assert.deepEqual(diagnostics(`${structure}CREATE VIEW v AS SELECT ${select} AS x FROM t;`), []);
  }
});

const flow = (sql: string): DataFlow => lastFlow(`${structure}${sql};`);

test("a window call makes the rows opaque and its value Opaque, so it never proves a fit", () => {
  const statement = flow("INSERT INTO t (id, n) SELECT id, row_number() OVER (ORDER BY id) FROM t");
  const value = statement.assignments.find((item) => item.column === "n")!.value;
  assert.equal(value._tag, "Opaque");
  assert.equal(verdict(statement, "n"), "MayNotFit");
  // The same query without the window call is exact.
  assert.notEqual(
    flow("INSERT INTO t (id, n) SELECT id, n FROM t").assignments[1]!.value._tag,
    "Opaque",
  );
});
