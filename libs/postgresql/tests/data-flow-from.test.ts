// The data flow of FROM items and joins (ADR 0054 Decision 3.3).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DataFlow, ValueExpression } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const tables = `CREATE TABLE t (a int PRIMARY KEY, b int, c text);
CREATE TABLE u (a int PRIMARY KEY, d int);
CREATE TABLE z (k int, n text);
CREATE VIEW w AS SELECT a FROM t;
`;

const flow = (source: string) => {
  const found = Effect.runSync(
    Effect.flatMap(dialect.parse(`${tables}${source};`), (ast) => dialect.toDataFlow!(ast)),
  ).at(-1) as DataFlow;
  assert.notEqual(found.reads, "every table", source);
  return found;
};
const shapes = (expected: string, sources: readonly string[]) => {
  for (const source of sources) {
    assert.equal(flow(source).rows.shape._tag, expected, source);
  }
};
const identity = (name: string) => ({ name, schema: "public" });
const column = (name: string, table = "t"): ValueExpression => ({
  _tag: "Column",
  column: name,
  table: identity(table),
});

/** The same rows and values as the plain form. */
const lowersAs = (source: string, plain: string) => {
  const [one, other] = [flow(source), flow(plain)];
  assert.deepEqual(one.rows, other.rows, source);
  assert.deepEqual(one.assignments, other.assignments, source);
};

test("TABLESAMPLE and LATERAL make rows opaque", () => {
  shapes("Opaque", [
    "SELECT a FROM t TABLESAMPLE system (10)",
    "INSERT INTO z (k) SELECT a FROM t TABLESAMPLE bernoulli (10)",
    "UPDATE z SET k = 1 FROM t TABLESAMPLE system (10) WHERE z.k = t.a",
    "DELETE FROM z USING t TABLESAMPLE system (10) WHERE z.k = t.a",
    "SELECT * FROM t, LATERAL (SELECT t.a) AS x",
    "INSERT INTO z (k) SELECT x.a FROM LATERAL (SELECT 1 AS a) AS x",
    "UPDATE z SET k = 1 FROM t, LATERAL (SELECT t.a) AS x WHERE z.k = t.a",
    "DELETE FROM z USING t, LATERAL (SELECT t.a) AS x",
  ]);
  // A scalar subquery that reads the row is an expression, not a FROM item.
  shapes("Total", ["SELECT (SELECT d FROM u WHERE u.a = t.a) FROM t"]);
});

test("table functions and ROWS FROM make rows opaque", () => {
  shapes("Opaque", [
    "SELECT * FROM generate_series(1, 2)",
    "SELECT * FROM ROWS FROM (generate_series(1, 2)) WITH ORDINALITY",
    "SELECT * FROM t, LATERAL generate_series(1, t.a) AS g",
    "SELECT * FROM (SELECT g FROM generate_series(1, 2) AS g) AS x",
    "INSERT INTO z (k) SELECT g FROM generate_series(1, 2) AS g",
    "INSERT INTO z (k) SELECT g::int FROM t JOIN generate_series(1, 2) AS g ON g = t.a",
    "UPDATE z SET k = 1 FROM generate_series(1, 2) AS g WHERE z.k = g",
    "UPDATE z SET k = 1 FROM t, generate_series(1, 2) AS g WHERE z.k = t.a",
    "DELETE FROM z USING generate_series(1, 2) AS g WHERE z.k = g",
  ]);
  // The reads are those of the arguments, subqueries included.
  const read = flow("DELETE FROM z USING generate_series(1, (SELECT d FROM u)) AS g");
  assert.deepEqual(read.rows.sources, [identity("u"), identity("z")]);
  assert.deepEqual(flow("SELECT 1 FROM t, generate_series(1, t.b) AS g").reads, [
    { column: "b", table: identity("t") },
  ]);
});

test("comma lists and joins may multiply", () => {
  shapes("MayMultiply", [
    "SELECT 1 FROM t, u",
    "SELECT 1 FROM t NATURAL JOIN u",
    "SELECT 1 FROM (t NATURAL JOIN u) AS j",
    "INSERT INTO z (k) SELECT t.a FROM t, u WHERE t.a = u.a",
    "INSERT INTO z (k) SELECT a FROM t NATURAL JOIN u",
    "UPDATE z SET k = 1 FROM t, u WHERE z.k = t.a",
    "UPDATE z SET k = 1 FROM t, u WHERE z.k = t.b AND t.a = u.a",
    "UPDATE z SET k = 1 FROM t NATURAL JOIN u WHERE z.k = t.b",
    "UPDATE z SET k = 1 FROM t NATURAL RIGHT JOIN u WHERE z.k = a",
    // The nullable side of a LEFT join does not give the other one.
    "UPDATE z SET k = 1 FROM t LEFT JOIN u USING (a) WHERE z.n = t.c",
    "UPDATE z SET k = 1 FROM t JOIN u ON t.a = u.a WHERE z.k = t.a",
    "DELETE FROM z USING t, u WHERE z.k = t.a AND t.a = u.a",
    "DELETE FROM z USING t NATURAL JOIN u",
  ]);
});

test("the key rule reads comma lists, NATURAL and USING columns", () => {
  shapes("Filtered", [
    "UPDATE z SET k = 1 FROM t, u WHERE z.k = t.a AND t.b = u.a",
    "UPDATE z SET k = 1 FROM u, t WHERE t.b = u.a AND z.k = t.a",
    "UPDATE z SET k = 1 FROM t NATURAL JOIN u WHERE z.k = t.a",
    "UPDATE z SET k = 1 FROM t JOIN u USING (a) WHERE z.k = u.a",
    "UPDATE z SET k = 1 FROM t LEFT JOIN u USING (a) WHERE z.k = t.a",
    "UPDATE z SET k = 1 FROM t JOIN u USING (a) AS j WHERE z.k = j.a",
    "UPDATE z SET k = 1 FROM (t JOIN u USING (a)) AS j (key) WHERE z.k = j.key",
    "UPDATE z SET k = 1 FROM t AS x (p) WHERE z.k = x.p",
    "UPDATE z SET k = 1 FROM ONLY t WHERE z.k = t.a",
  ]);
});

test("ONLY, * and alias column lists lower as the table they name", () => {
  lowersAs(
    "INSERT INTO z (k) SELECT a FROM ONLY t WHERE b > 0",
    "INSERT INTO z (k) SELECT a FROM t WHERE b > 0",
  );
  lowersAs("INSERT INTO z (k) SELECT a FROM t *", "INSERT INTO z (k) SELECT a FROM t");
  lowersAs(
    "INSERT INTO z (k) SELECT p FROM t AS x (p, q) WHERE q > 0",
    "INSERT INTO z (k) SELECT a FROM t WHERE b > 0",
  );
  lowersAs("DELETE FROM z USING ONLY t", "DELETE FROM z USING t");
});

test("a derived table lowers as its query placed there", () => {
  for (const source of [
    "INSERT INTO z (k) SELECT a FROM (SELECT a FROM t WHERE b > 0) AS d",
    "INSERT INTO z (k) SELECT d.p FROM (SELECT a AS p FROM t WHERE t.b > 0) AS d",
    "INSERT INTO z (k) SELECT p FROM (SELECT * FROM t) AS d (p, q) WHERE q > 0",
    "INSERT INTO z (k) SELECT * FROM (SELECT a FROM (SELECT a, b FROM t) AS e WHERE b > 0) AS d",
  ]) {
    lowersAs(source, "INSERT INTO z (k) SELECT a FROM t WHERE b > 0");
    assert.deepEqual(flow(source).assignments[0], { column: "k", value: column("a") }, source);
  }
  lowersAs(
    "INSERT INTO z (k) SELECT * FROM (VALUES (1), (2)) AS v",
    "INSERT INTO z (k) VALUES (1), (2)",
  );
  assert.deepEqual(flow("SELECT * FROM (SELECT a FROM t) AS d").rows, {
    shape: { _tag: "Total" },
    sources: [identity("t")],
  });
  shapes("Filtered", [
    "SELECT * FROM (SELECT a FROM t) AS d WHERE a > 0",
    "UPDATE z SET k = 1 FROM (SELECT a AS p FROM t WHERE b > 0) AS d WHERE z.k = d.p",
    "UPDATE z SET k = 1 FROM (SELECT * FROM t) AS d WHERE k = d.a",
  ]);
  shapes("MayMultiply", [
    "SELECT * FROM (SELECT t.a FROM t, u) AS d",
    "INSERT INTO z (k) SELECT d.a FROM (SELECT a FROM t) AS d, u",
    "UPDATE z SET k = 1 FROM (SELECT b FROM t) AS d WHERE z.k = d.b",
    "DELETE FROM z USING (SELECT a FROM t) AS d WHERE k = d.a",
  ]);
});

test("a derived table that does not lower makes rows opaque and values Opaque", () => {
  const grouped = "(SELECT a FROM t GROUP BY a) AS d";
  for (const source of [
    `SELECT * FROM ${grouped}`,
    "SELECT * FROM (VALUES (1)) AS v",
    "SELECT * FROM (SELECT a FROM t LIMIT 1) AS d",
    "SELECT * FROM (SELECT a FROM t UNION SELECT a FROM u) AS d",
    `INSERT INTO z (k) SELECT a FROM ${grouped}`,
    "INSERT INTO z (k) SELECT column1 FROM (VALUES (1)) AS v",
    `INSERT INTO z (k) SELECT d.a FROM ${grouped}, u`,
    `UPDATE z SET k = d.a FROM ${grouped} WHERE z.k = d.a`,
    "UPDATE z SET k = 1 FROM (VALUES (1)) AS v",
    `DELETE FROM z USING ${grouped}`,
  ]) {
    const found = flow(source);
    assert.equal(found.rows.shape._tag, "Opaque", source);
    for (const { value } of found.assignments) {
      assert.ok(value._tag === "Opaque" || value._tag === "Null", source);
    }
  }
  const update = flow(`UPDATE z SET k = d.a FROM ${grouped} WHERE z.k = d.a`);
  assert.deepEqual(update.rows.sources, [identity("t"), identity("z")]);
  const insert = flow(`INSERT INTO z (k) SELECT a FROM ${grouped}`);
  assert.deepEqual(insert.rows.sources, [identity("t")]);
  // A view stays a source with rows of its own.
  shapes("Opaque", ["SELECT * FROM (SELECT a FROM w) AS d"]);
});

/** The reads of the value assigned to `k`, sorted, when the value is `Opaque`. */
const opaqueReads = (source: string) => {
  const found = flow(source);
  const value = found.assignments.find((item) => item.column === "k")!.value;
  assert.equal(value._tag, "Opaque", source);
  return (value as Extract<ValueExpression, { _tag: "Opaque" }>).reads
    .map((read) => `${read.table.name}.${read.column}`)
    .toSorted();
};

test("a value reads a FROM item's parts only for the items it references", () => {
  // ON conditions are not reads of the value.
  assert.deepEqual(
    opaqueReads("UPDATE z SET k = t.a + 1 FROM t JOIN u ON t.b = u.d WHERE z.k = t.a"),
    ["t.a"],
  );
  assert.deepEqual(opaqueReads("INSERT INTO z (k) SELECT t.a + 1 FROM t JOIN u ON t.b = u.d"), [
    "t.a",
  ]);
  // A derived table referenced is read whole; one that is not, is not.
  assert.deepEqual(
    opaqueReads("UPDATE z SET k = d.p FROM (SELECT a AS p FROM t WHERE t.b > 0 LIMIT 1) AS d"),
    ["t.a", "t.b"],
  );
  assert.deepEqual(
    opaqueReads("UPDATE z SET k = t.a + 1 FROM t, (SELECT d FROM u) AS w2 WHERE z.k = t.a"),
    ["t.a"],
  );
  // The arguments of a referenced table function are read.
  assert.ok(
    opaqueReads(
      "UPDATE z SET k = g.n FROM t, generate_series(1, t.a) AS g(n) WHERE z.k = t.a",
    ).includes("t.a"),
  );
  // A view's base column stays read.
  assert.deepEqual(opaqueReads("UPDATE z SET k = w.a + 1 FROM w"), ["t.a", "w.a"]);
});
