// ADR 0048 Decision 7 (DMG-15): lowered conditions, same-row values, defaults and UPDATE … FROM.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { Condition, DataFlow } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const structure = `CREATE TYPE e AS ENUM ('on', 'off');
  CREATE TABLE t (
    id integer PRIMARY KEY, c text, d text DEFAULT 'x', n integer DEFAULT -2, r real,
    m numeric(6, 2), f double precision, b boolean, at timestamp, z timestamptz, j jsonb,
    v varchar(2), h character(2), s e, a integer[], ci text COLLATE "und-x-icu",
    stamp timestamptz DEFAULT now(), gen text GENERATED ALWAYS AS (c) STORED);
  CREATE TABLE u (
    id integer PRIMARY KEY, k text UNIQUE, a text, b text, p text, e text, w integer, x text,
    big bigint UNIQUE, day date UNIQUE, late text UNIQUE DEFERRABLE, UNIQUE (a, b));
  CREATE UNIQUE INDEX up ON u (p);
  CREATE UNIQUE INDEX ue ON u (lower(e));
  CREATE UNIQUE INDEX uw ON u (w) WHERE w > 0;
  CREATE VIEW seen AS SELECT * FROM u;
`;

const flow = (sql: string) =>
  Effect.runSync(
    Effect.flatMap(dialect.parse(`${structure}${sql};`), (ast) => dialect.toDataFlow!(ast)),
  ).at(-1) as DataFlow;

const table = (name: string) => ({ name, schema: "public" });
const ref = (column: string, name = "t") => ({ column, table: table(name) });
const column = (name: string) => ({ _tag: "Column" as const, ...ref(name) });
const literal = (value: unknown) => ({ _tag: "Literal" as const, value });
const opaque = (...names: string[]) => ({
  _tag: "OpaqueCondition" as const,
  reads: names.map((name) => ref(name)),
});
const isNull = (name: string, negated = false): Condition => ({
  _tag: "IsNull",
  negated,
  value: column(name),
});

const shapeOf = (sql: string) => flow(sql).rows.shape;
const conditionOf = (sql: string) => {
  const shape = shapeOf(sql);
  assert.equal(shape._tag, "Filtered", sql);
  return (shape as Extract<typeof shape, { _tag: "Filtered" }>).condition;
};
const condition = (where: string) => conditionOf(`DELETE FROM t WHERE ${where}`);

test("null tests and comparisons become conditions", () => {
  for (const where of ["c IS NULL", "(t.c) IS NULL", "public.t.c IS NULL"]) {
    assert.deepEqual(condition(where), isNull("c"), where);
  }
  assert.deepEqual(condition("c IS NOT NULL"), isNull("c", true));
  for (const [written, op] of [
    ["=", "="],
    ["<>", "!="],
    ["!=", "!="],
    ["<", "<"],
    ["<=", "<="],
    [">", ">"],
    [">=", ">="],
  ]) {
    assert.deepEqual(condition(`c ${written} 'x'`), {
      _tag: "Compare",
      left: column("c"),
      op,
      right: literal("x"),
    });
  }
  assert.deepEqual(condition("1 = n"), {
    _tag: "Compare",
    left: literal(1),
    op: "=",
    right: column("n"),
  });
  assert.equal(condition("c = d")._tag, "Compare");
  assert.deepEqual(condition("c IS NULL AND n = -2 AND NOT (d IS NULL OR c IS NULL)"), {
    _tag: "And",
    conditions: [
      isNull("c"),
      { _tag: "Compare", left: column("n"), op: "=", right: literal(-2) },
      { _tag: "Not", condition: { _tag: "Or", conditions: [isNull("d"), isNull("c")] } },
    ],
  });
});

test("a literal is stated only when the column type prints it back as written", () => {
  for (const where of [
    "n = '5'",
    "m = 1.50",
    "r = 1.5",
    "f = 0.1",
    "b = TRUE",
    "at = '2026-01-02 03:04:05'",
    "v = 'ab'",
    "h = 'ab'",
    "s = 'on'",
  ]) {
    assert.equal(condition(where)._tag, "Compare", where);
  }
  for (const [where, name] of [
    ["n = 'x'", "n"],
    ["n = 1.0", "n"],
    ["n = 01", "n"],
    ["n = 3000000000", "n"],
    ["m = 1.5", "m"],
    ["m = 12345.00", "m"],
    ["r = 0.1", "r"],
    ["c = 1", "c"],
    ["b = 't'", "b"],
    ["at = '2026-01-02T03:04:05'", "at"],
    ["at = '2026-02-30 03:04:05'", "at"],
    ["z = '2026-01-02 03:04:05+00'", "z"],
    ["j = '{}'", "j"],
    ["v = 'abc'", "v"],
    ["h = 'a'", "h"],
    ["s = 'other'", "s"],
    ["a = ARRAY[1]", "a"],
    // A nondeterministic collation equates different values.
    ["ci = 'x'", "ci"],
  ] as const) {
    assert.deepEqual(condition(where), opaque(name), where);
  }
});

test("other predicates stay opaque", () => {
  for (const [where, ...names] of [
    ["c LIKE 'x%'", "c"],
    ["c IN ('x')", "c"],
    ["n BETWEEN 1 AND 2", "n"],
    ["c IS DISTINCT FROM 'x'", "c"],
    ["b IS TRUE", "b"],
    ["b", "b"],
    ["lower(c) = 'x'", "c"],
    ["lower(c) IS NULL", "c"],
    ["c = n", "c", "n"],
    ["EXISTS (SELECT 1 FROM u WHERE u.a = t.c)", "c"],
  ] as const) {
    const found = condition(where);
    assert.equal(found._tag, "OpaqueCondition", where);
    assert.deepEqual(
      (found as ReturnType<typeof opaque>).reads.filter((item) => item.table.name === "t"),
      names.map((name) => ref(name)),
      where,
    );
  }
});

test("UPDATE, DELETE and INSERT … SELECT from one table lower their WHERE", () => {
  assert.deepEqual(conditionOf("UPDATE t AS x SET d = 'y' WHERE x.c IS NULL"), isNull("c"));
  assert.deepEqual(
    conditionOf("INSERT INTO u (id) SELECT id FROM t AS x WHERE x.c IS NULL"),
    isNull("c"),
  );
  assert.deepEqual(
    conditionOf("CREATE TEMPORARY TABLE tmp (c text); DELETE FROM tmp WHERE pg_temp.tmp.c IS NULL"),
    {
      _tag: "IsNull",
      negated: false,
      value: { _tag: "Column", column: "c", table: { name: "tmp", schema: "pg_temp" } },
    },
  );
  assert.equal(shapeOf("DELETE FROM t USING u WHERE u.id = t.id")._tag, "MayMultiply");
});

test("same-typed columns, NULL and stated literals are values; the rest stays unmodeled", () => {
  const values = (assignments: string) =>
    flow(`UPDATE t SET ${assignments}`).assignments.map((item) => {
      if (item.value._tag !== "Literal") {
        return item.value;
      }
      const { domain: _, ...value } = item.value;
      return value;
    });
  assert.deepEqual(values("c = d, d = NULL, n = 3, s = 'off', at = at"), [
    column("d"),
    { _tag: "Null" },
    literal(3),
    literal("off"),
    column("at"),
  ]);
  const unmodeled = (...names: string[]) => ({
    _tag: "Opaque",
    reads: names.map((name) => ref(name)),
  });
  assert.deepEqual(values("c = md5(d), n = 'x', d = initcap(c), m = 1, v = DEFAULT, f = n + 1"), [
    unmodeled("d"),
    unmodeled(),
    unmodeled("c"),
    unmodeled(),
    unmodeled(),
    unmodeled("n"),
  ]);
  assert.deepEqual(flow("UPDATE t SET c = d FROM u WHERE u.id = t.id").assignments, [
    { column: "c", value: unmodeled("d") },
  ]);
});

test("an update carries the column defaults", () => {
  const defaults = flow("UPDATE t SET c = 'a'").defaults!.map(({ column, value }) => [
    column,
    value._tag === "Literal" ? value.value : value._tag,
  ]);
  assert.deepEqual(defaults, [
    ["d", "x"],
    ["n", -2],
    // A clock value is a typed conversion of a volatile call.
    ["stamp", "Convert"],
  ]);
  assert.equal(flow("DELETE FROM t").defaults, undefined);
});

test("UPDATE … FROM is filtered when a key of its table matches the updated row", () => {
  const update = (rest: string) => shapeOf(`UPDATE t SET d = 'z' FROM ${rest}`);
  for (const rest of [
    "u WHERE u.id = t.id",
    "u AS o WHERE t.n = o.id AND o.a IS NOT NULL",
    "u WHERE u.k = lower(t.c)",
    "u WHERE u.k = 'one'",
    "u WHERE u.k = t.v",
    "u WHERE u.a = t.c AND u.b = t.d",
    "u WHERE u.p = t.c",
    "u WHERE u.big = t.n",
    "u WHERE u.day = t.at::date",
  ]) {
    assert.equal(update(rest)._tag, "Filtered", rest);
  }
  assert.deepEqual(conditionOf("UPDATE t SET d = u.a FROM u WHERE u.id = t.id AND t.c IS NULL"), {
    _tag: "OpaqueCondition",
    reads: [ref("c"), ref("id"), ref("id", "u")],
  });
  for (const rest of [
    "u",
    "u WHERE u.x = t.c",
    "u WHERE u.a = t.c",
    "u WHERE u.id = t.id OR u.k = t.c",
    "u WHERE u.id > t.id",
    "u WHERE u.id = u.w",
    "u WHERE lower(u.k) = t.c",
    "u WHERE u.e = t.c",
    "u WHERE u.w = t.n",
    "u WHERE u.late = t.c",
    "u WHERE u.id = random()",
    "u WHERE u.id = (SELECT 1)",
    "u WHERE u.big = t.f",
    "u WHERE u.big = t.n ^ 2",
    "u WHERE u.day = t.at",
    "u WHERE u.k = t.h",
    "u WHERE u.k = t.ci",
    'u WHERE u.k = t.c COLLATE "und-x-icu"',
    "u JOIN t AS o ON o.id = u.id WHERE u.id = t.id",
    "seen WHERE seen.id = t.id",
  ]) {
    assert.equal(update(rest)._tag, "MayMultiply", rest);
  }
});
