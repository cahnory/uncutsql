// ADR 0048 Decision 7 (DMG-15): lowered conditions, same-row values, defaults and UPDATE … FROM.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { Condition, DataFlow } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const structure = `CREATE TABLE t (
    id INTEGER PRIMARY KEY, c TEXT, d TEXT DEFAULT 'x', n INTEGER DEFAULT -2, r REAL, m NUMERIC,
    b BLOB, f, nc TEXT COLLATE NOCASE, e DEFAULT CURRENT_TIMESTAMP, g AS (c) STORED);
  CREATE TABLE s (i INTEGER, b BLOB, f ANY, c TEXT) STRICT;
  CREATE TABLE u (
    id INTEGER PRIMARY KEY, k TEXT UNIQUE, a TEXT, b TEXT, p TEXT, e TEXT, w, nc TEXT,
    UNIQUE (a, b));
  CREATE UNIQUE INDEX up ON u (p);
  CREATE UNIQUE INDEX ue ON u (lower(e));
  CREATE UNIQUE INDEX uw ON u (w) WHERE w > 0;
  CREATE UNIQUE INDEX un ON u (nc COLLATE NOCASE);
  CREATE TABLE q (a TEXT, b TEXT, PRIMARY KEY (a, b)) WITHOUT ROWID;
  CREATE VIEW v AS SELECT * FROM u;`;

const flow = (sql: string) =>
  Effect.runSync(
    Effect.flatMap(dialect.parse(`${structure}${sql}`), (ast) => dialect.toDataFlow!(ast)),
  ).at(-1) as DataFlow;

const table = (name: string) => ({ catalog: "main", name });
const ref = (column: string, name = "t") => ({ column, table: table(name) });
const column = (name: string, of = "t") => ({ _tag: "Column" as const, ...ref(name, of) });
const value = (item: unknown) => ({ _tag: "Literal" as const, value: item });
const integer = (item: number) => ({
  ...value(item),
  domain: { kind: "integer", maximum: String(item), minimum: String(item) },
});
const call = (name: string, ...args: unknown[]) => ({
  _tag: "Call",
  args,
  function: name,
  mayError: false,
  volatile: false,
});
const opaque = (...names: string[]) => ({
  _tag: "OpaqueCondition" as const,
  reads: names.map((name) => ref(name)),
});
const isNull = (name: string, negated = false): Condition => ({
  _tag: "IsNull",
  negated,
  value: column(name) as Extract<Condition, { _tag: "IsNull" }>["value"],
});

const condition = (where: string, name = "t") => {
  const { shape } = flow(`DELETE FROM ${name} WHERE ${where};`).rows;
  assert.equal(shape._tag, "Filtered", where);
  return (shape as Extract<typeof shape, { _tag: "Filtered" }>).condition;
};

test("null tests and comparisons become conditions", () => {
  for (const where of ["c IS NULL", "c ISNULL", "(t.c) IS NULL", "main.t.c IS NULL"]) {
    assert.deepEqual(condition(where), isNull("c"), where);
  }
  for (const where of ["c IS NOT NULL", "c NOTNULL", "c NOT NULL"]) {
    assert.deepEqual(condition(where), isNull("c", true), where);
  }
  for (const [written, op] of [
    ["=", "="],
    ["==", "="],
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
      right: value("x"),
    });
  }
  assert.deepEqual(condition("1 = n"), {
    _tag: "Compare",
    left: value(1),
    op: "=",
    right: column("n"),
  });
  assert.equal(condition("c = d")._tag, "Compare");
  assert.equal(condition("c = NULL")._tag, "Compare");
});

test("AND, OR and NOT keep their opaque parts", () => {
  assert.deepEqual(condition("c IS NULL AND (d LIKE 'a' AND NOT n IS NULL)"), {
    _tag: "And",
    conditions: [isNull("c"), opaque("d"), { _tag: "Not", condition: isNull("n") }],
  });
  assert.deepEqual(condition("c IS NULL OR upper(d) = 'A'"), {
    _tag: "Or",
    conditions: [isNull("c"), opaque("d")],
  });
});

test("other predicates stay opaque over their reads", () => {
  for (const where of [
    "c LIKE 'x'",
    "c IN ('x')",
    "c BETWEEN 'a' AND 'b'",
    "c IS 'x'",
    "upper(c) IS NULL",
    "c = upper('x')",
    "c = 'x' || 'y'",
    "c = 'x' COLLATE NOCASE",
    "c",
    // Collations are not modeled: this also selects 'X'.
    "nc = 'x'",
  ]) {
    assert.equal(condition(where)._tag, "OpaqueCondition", where);
  }
  assert.deepEqual(condition("c = n"), opaque("c", "n"));
  assert.deepEqual(condition("EXISTS (SELECT 1 FROM u WHERE u.k = t.c)"), {
    _tag: "OpaqueCondition",
    reads: [ref("c"), ref("k", "u")],
  });
});

test("a literal is stated only when the column keeps its storage class", () => {
  const stated = {
    s: ["i = 1", "b = x'00'", "f = 'x'", "f = 1", "c = 'x'"],
    t: [
      "c = 'x'",
      "n = 1",
      "n = -9223372036854775808",
      "n = TRUE",
      "r = 1.5",
      "r = 1e3",
      "m = 1",
      "m = 1.5",
      "b = 'x'",
      "b = 1",
      "f = x'00'",
    ],
  };
  const converted = {
    s: ["i = '1'", "b = 'x'", "b = 1", "c = 1"],
    t: [
      "c = 1",
      "c = x'00'",
      "n = '1'",
      "n = 1.0",
      "n = 9223372036854775808",
      "r = 1",
      "m = 1.0",
      "m = '1'",
    ],
  };
  for (const [name, wheres] of Object.entries(stated)) {
    for (const where of wheres) {
      assert.equal(condition(where, name)._tag, "Compare", `${name}: ${where}`);
    }
  }
  for (const [name, wheres] of Object.entries(converted)) {
    for (const where of wheres) {
      assert.equal(condition(where, name)._tag, "OpaqueCondition", `${name}: ${where}`);
    }
  }
});

test("INSERT … SELECT from one table lowers its condition; unresolved statements do not", () => {
  const { shape } = flow("INSERT INTO t (c) SELECT a.k FROM u AS a WHERE a.k IS NULL;").rows;
  assert.deepEqual(shape, {
    _tag: "Filtered",
    condition: { _tag: "IsNull", negated: false, value: column("k", "u") },
  });
  const unresolved = flow(
    "UPDATE t SET c = NULL WHERE c IS NULL AND EXISTS (SELECT 1 FROM json_each('[1]'));",
  );
  assert.equal(unresolved.reads, "every table");
  assert.equal(unresolved.rows.shape._tag, "Opaque");
  assert.equal(unresolved.assignments[0]!.value._tag, "Opaque");
});

test("an UPDATE lowers same-typed columns, NULL and kept literals", () => {
  const { assignments } = flow(
    "UPDATE t SET c = d, d = NULL, n = 4, r = n, b = c || d, f = upper(c), m = '1';",
  );
  assert.deepEqual(
    assignments.map((item) => item.value),
    [
      column("d"),
      { _tag: "Null" },
      integer(4),
      {
        _tag: "Convert",
        domain: { kind: "real", nonFinite: ["Infinity", "-Infinity"] },
        failure: "garbage",
        from: "INTEGER",
        kind: "implicit",
        mayError: false,
        to: "REAL",
        value: column("n"),
      },
      call("concat", column("c"), column("d")),
      call("upper", column("c")),
      integer(1),
    ],
  );
  assert.deepEqual(flow("UPDATE t SET c = u.k FROM u WHERE u.id = t.id;").assignments[0]!.value, {
    _tag: "Opaque",
    reads: [ref("k", "u")],
  });
});

test("an UPDATE carries the declared defaults of its table", () => {
  assert.deepEqual(flow("UPDATE t SET c = NULL;").defaults, [
    {
      column: "d",
      value: {
        ...value("x"),
        domain: { class: "sqlite:non-numeric", kind: "text", values: ["x"] },
      },
    },
    { column: "n", value: integer(-2) },
    {
      column: "e",
      value: {
        _tag: "Convert",
        domain: { class: "sqlite:non-numeric", kind: "text" },
        failure: "error",
        from: "TEXT",
        kind: "implicit",
        mayError: false,
        to: "TEXT",
        value: { _tag: "Literal", value: "CURRENT_TIMESTAMP" },
      },
    },
  ]);
  const added = flow("ALTER TABLE t ADD COLUMN z DEFAULT 5; UPDATE t SET c = NULL;");
  assert.deepEqual(added.defaults?.at(-1), { column: "z", value: integer(5) });
});

const shape = (sql: string) => flow(sql).rows.shape;
const from = (rest: string) => shape(`UPDATE t SET c = 'y' FROM ${rest};`)._tag;

test("UPDATE … FROM equating a key of the source with the target row is filtered", () => {
  assert.deepEqual(shape("UPDATE t SET c = u.a FROM u WHERE u.k = t.c AND u.a IS NULL;"), {
    _tag: "Filtered",
    condition: { _tag: "OpaqueCondition", reads: [ref("c"), ref("a", "u"), ref("k", "u")] },
  });
  for (const rest of [
    "u WHERE u.id = t.n",
    "u WHERE t.n = u.rowid",
    "u AS x WHERE x.k = upper(t.c)",
    "u WHERE u.a = t.c AND (u.b = t.d AND t.n > 0)",
    "u WHERE u.p = t.c",
    "u WHERE u.id = 1",
    "u WHERE u.id = t.c",
    "q WHERE q.a = t.c AND q.b = t.d",
    "t AS o WHERE o.id = t.n",
  ]) {
    assert.equal(from(rest), "Filtered", rest);
  }
});

test("UPDATE … FROM that may match a target row twice may multiply", () => {
  for (const rest of [
    "u",
    "u WHERE u.a = t.c",
    "u WHERE u.k = t.c OR t.n = 1",
    "u WHERE u.k > t.c",
    "u WHERE u.k IS t.c",
    "u WHERE u.k = u.a",
    "u WHERE u.id = random()",
    "u WHERE u.id = (SELECT max(n) FROM t)",
    // Expression and partial indexes, and an index under another collation.
    "u WHERE u.e = t.c",
    "u WHERE u.w = t.n",
    "u WHERE u.nc = t.c",
    "u JOIN q ON q.a = u.a WHERE u.id = t.n",
    "u, q WHERE u.id = t.n",
    "v WHERE v.id = t.n",
    "(SELECT * FROM u) AS x WHERE x.id = t.n",
    // `'1'` and `'01'` both equal 1; NOCASE equates `'a'` and `'A'`.
    "u WHERE u.k = t.n",
    "u WHERE u.k = CAST(t.c AS INTEGER)",
    "u WHERE t.nc = u.k",
    "u WHERE u.k = t.c COLLATE NOCASE",
  ]) {
    assert.equal(from(rest), "MayMultiply", rest);
  }
});
