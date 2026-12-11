// FROM scopes (ADR 0054 Decision 3.2): names and refusals in views, top-level queries and
// `UPDATE … FROM` / `DELETE … USING`, and the data flow of the new forms until PGQ-04-1-d.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DataFlow, DataStatementUse } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const tables = `CREATE SCHEMA s;
CREATE TABLE t (a int, b int, c int);
CREATE TABLE u (a int, d int);
CREATE TABLE v (a int, a2 int);
CREATE TABLE s.t (a int);
CREATE TABLE z (k int);
CREATE VIEW w0 AS SELECT a FROM t;
CREATE VIEW unnamed AS SELECT count(*) FROM t;
`;

/** The diagnostics of `source` after the tables, and the uses of its data statements. */
const replay = (source: string) => {
  const uses: DataStatementUse[] = [];
  const result = Effect.runSync(
    Effect.result(
      Effect.flatMap(dialect.parse(`${tables}${source}`), (ast) =>
        dialect.toDatabaseSchema(ast, "after", { onDataStatement: (use) => uses.push(use) }),
      ),
    ),
  );
  const diagnostics = Result.isSuccess(result)
    ? []
    : "diagnostics" in result.failure
      ? result.failure.diagnostics.map(({ code, message }) => [code, message])
      : assert.fail(String(result.failure));
  return { diagnostics, uses };
};

/** The statement in each place a FROM item resolves, with the prefix of its messages. */
const places = (from: string, expression: string) =>
  [
    [`SELECT ${expression} FROM ${from}`, "SELECT"],
    [`CREATE VIEW w AS SELECT ${expression} AS e FROM ${from}`, "View public.w"],
    [`UPDATE z SET k = ${expression} FROM ${from}`, "UPDATE public.z"],
    [`DELETE FROM z USING ${from} WHERE ${expression} IS NULL`, "DELETE FROM public.z"],
  ] as const;

/** The columns the data statement of `source` reads besides the written table's. */
const readColumns = (source: string) => {
  const { diagnostics, uses } = replay(source);
  assert.deepEqual(diagnostics, [], source);
  const { reads } = uses.at(-1)!;
  assert.ok(reads !== "every table", source);
  return reads.columns
    .filter(({ table }) => table.name !== "z")
    .map(({ column, table }) => `${table.name}.${column}`)
    .toSorted();
};

test("each FROM item introduces its columns as PostgreSQL does", () => {
  const cases: readonly (readonly [from: string, expression: string, reads: readonly string[]])[] =
    [
      ["ONLY t", "t.a", ["t.a"]],
      ["t TABLESAMPLE bernoulli (10) REPEATABLE (1)", "a", ["t.a"]],
      // An alias column list renames the first columns.
      ["t AS x (p)", "x.p", ["t.a"]],
      ["t AS x (p)", "x.b", ["t.b"]],
      ["t AS x (p, q)", "q + c", ["t.b", "t.c"]],
      // A derived table's columns are its result names; it reads what its query reads.
      ["(SELECT a AS q FROM u) AS d", "d.q", ["u.a"]],
      ["(VALUES (1, 2)) AS d", "d.column2", []],
      ["(VALUES (1, 2)) AS d (p)", "p + column2", []],
      // LATERAL items see the items before them.
      ["t, LATERAL (SELECT t.b AS l) AS d", "d.l", ["t.b"]],
      ["t JOIN LATERAL (SELECT b AS l) AS d ON true", "l", ["t.b"]],
      // NATURAL and USING merge columns; `USING … AS j` names the merged ones.
      ["t NATURAL JOIN u", "a + d", ["t.a", "u.a", "u.d"]],
      ["t JOIN u USING (a) AS j", "j.a", ["t.a", "u.a"]],
      ["t JOIN u USING (a) CROSS JOIN z AS y", "a", ["t.a", "u.a"]],
      // An aliased joined table exposes the join's columns.
      ["(t JOIN u USING (a)) AS j", "j.d + j.a", ["t.a", "u.a", "u.d"]],
      ["(t CROSS JOIN v) AS j (x)", "j.x + a2", ["t.a", "v.a2"]],
      ["t, u", "t.a + d", ["t.a", "u.d"]],
    ];
  for (const [from, expression, reads] of cases) {
    for (const [source] of places(from, expression)) {
      assert.deepEqual(replay(`${source};`).diagnostics, [], source);
    }
    assert.deepEqual(readColumns(`SELECT ${expression} FROM ${from};`), reads, from);
    assert.deepEqual(readColumns(`UPDATE z SET k = ${expression} FROM ${from};`), reads, from);
  }
});

test("names PostgreSQL does not expose are refused as it refuses them", () => {
  const invalid = (name: string) => `invalid reference to FROM-clause entry for table "${name}"`;
  const cases: readonly (readonly [
    from: string,
    expression: string,
    code: string,
    reason: string,
  ])[] = [
    ["t, (SELECT t.a) AS d", "1", "UndeclaredTable", invalid("t")],
    ["(t CROSS JOIN u) AS j", "t.a", "UndeclaredTable", invalid("t")],
    ["t, u JOIN v ON t.a = v.a", "1", "UndeclaredTable", invalid("t")],
    [
      "t JOIN u USING (zz)",
      "1",
      "UndeclaredColumn",
      'column "zz" specified in USING clause does not exist in left table',
    ],
    [
      "t JOIN u USING (b)",
      "1",
      "UndeclaredColumn",
      'column "b" specified in USING clause does not exist in right table',
    ],
    [
      "t JOIN u USING (a, a)",
      "1",
      "DuplicateColumn",
      'column name "a" appears more than once in USING clause',
    ],
    [
      "w0 TABLESAMPLE system (1)",
      "1",
      "WrongObjectKind",
      "TABLESAMPLE clause can only be applied to tables and materialized views",
    ],
    ["t TABLESAMPLE foo (1)", "1", "UndeclaredFunction", "tablesample method foo does not exist"],
  ];
  for (const [from, expression, code, reason] of cases) {
    for (const [source, prefix] of places(from, expression)) {
      assert.deepEqual(replay(`${source};`).diagnostics, [[code, `${prefix}: ${reason}`]], source);
    }
  }
  assert.deepEqual(replay("WITH c AS (SELECT 1) SELECT 1 FROM c AS x (p, q);").diagnostics, [
    ["IncompatibleChange", 'SELECT: table "x" has 1 columns available but 2 columns specified'],
  ]);
  assert.deepEqual(
    replay("WITH c AS (SELECT 1) SELECT * FROM c TABLESAMPLE system (1);").diagnostics,
    [
      [
        "WrongObjectKind",
        "SELECT: TABLESAMPLE clause can only be applied to tables and materialized views",
      ],
    ],
  );
  // A name that resolves to no column is not declared; a view checks none of those.
  for (const [source, prefix] of places("t JOIN u USING (a) AS j", "j.b").slice(0, 3)) {
    assert.deepEqual(
      replay(`${source};`).diagnostics,
      prefix.startsWith("View")
        ? []
        : [["UndeclaredColumn", `${prefix}: column j.b is not declared`]],
      source,
    );
  }
});

test("FROM-clause reference refusals use the codes of ADR 0054", () => {
  const cases: readonly (readonly [
    from: string,
    expression: string,
    code: string,
    reason: string,
  ])[] = [
    ["t, t", "1", "DuplicateRelation", 'table name "t" specified more than once'],
    ["t AS x, u AS x", "1", "DuplicateRelation", 'table name "x" specified more than once'],
    [
      "t JOIN u USING (a) AS t",
      "1",
      "DuplicateRelation",
      'table name "t" specified more than once',
    ],
    [
      "t AS x (p, q, r, y)",
      "1",
      "IncompatibleChange",
      'table "x" has 3 columns available but 4 columns specified',
    ],
    [
      "(VALUES (1)) AS x (p, q)",
      "1",
      "IncompatibleChange",
      'table "x" has 1 columns available but 2 columns specified',
    ],
    [
      "(SELECT 1) AS x (p, q)",
      "1",
      "IncompatibleChange",
      'table "x" has 1 columns available but 2 columns specified',
    ],
    [
      "(t CROSS JOIN u) AS j (p, q, r, x, y, w)",
      "1",
      "IncompatibleChange",
      'join expression "j" has 5 columns available but 6 columns specified',
    ],
    [
      "t RIGHT JOIN LATERAL (SELECT t.a) AS d ON true",
      "1",
      "IncompatibleChange",
      'invalid reference to FROM-clause entry for table "t". The combining JOIN type must be INNER or LEFT for a LATERAL reference.',
    ],
    [
      "t FULL JOIN LATERAL (SELECT b) AS d ON true",
      "1",
      "IncompatibleChange",
      'invalid reference to FROM-clause entry for table "t". The combining JOIN type must be INNER or LEFT for a LATERAL reference.',
    ],
    ["t, u", "a", "IncompatibleChange", 'column reference "a" is ambiguous'],
    ["t CROSS JOIN u", "a", "IncompatibleChange", 'column reference "a" is ambiguous'],
    ["t JOIN u USING (a), v", "a", "IncompatibleChange", 'column reference "a" is ambiguous'],
    ["t AS x (b)", "x.b", "IncompatibleChange", 'column reference "b" is ambiguous'],
    ["t, s.t", "t.a", "IncompatibleChange", 'table reference "t" is ambiguous'],
    [
      "t NATURAL JOIN (u CROSS JOIN v)",
      "1",
      "IncompatibleChange",
      'common column name "a" appears more than once in right table',
    ],
    [
      "(t CROSS JOIN u) JOIN v USING (a)",
      "1",
      "IncompatibleChange",
      'common column name "a" appears more than once in left table',
    ],
  ];
  for (const [from, expression, code, reason] of cases) {
    for (const [source, prefix] of places(from, expression)) {
      assert.deepEqual(replay(`${source};`).diagnostics, [[code, `${prefix}: ${reason}`]], source);
    }
  }
});

test("the written table of UPDATE and DELETE is in the FROM level", () => {
  const cases: readonly (readonly [source: string, code: string, reason: string])[] = [
    ["UPDATE z SET k = 1 FROM z", "DuplicateRelation", 'table name "z" specified more than once'],
    ["DELETE FROM z USING z AS z", "DuplicateRelation", 'table name "z" specified more than once'],
    [
      "UPDATE t SET b = 1 FROM u WHERE a = 1",
      "IncompatibleChange",
      'column reference "a" is ambiguous',
    ],
    [
      "UPDATE z SET k = 1 FROM (SELECT z.k) AS d",
      "UndeclaredTable",
      'invalid reference to FROM-clause entry for table "z"',
    ],
    [
      "UPDATE z SET k = 1 FROM LATERAL (SELECT z.k) AS d",
      "IncompatibleChange",
      'invalid reference to FROM-clause entry for table "z". There is an entry for table "z", but it cannot be referenced from this part of the query.',
    ],
    [
      "UPDATE z SET k = 1 FROM t JOIN u ON z.k = t.a",
      "UndeclaredTable",
      'invalid reference to FROM-clause entry for table "z"',
    ],
  ];
  for (const [source, code, reason] of cases) {
    const subject = source.startsWith("UPDATE") ? "UPDATE public" : "DELETE FROM public";
    const target = source.includes(" t SET") ? "t" : "z";
    assert.deepEqual(
      replay(`${source};`).diagnostics,
      [[code, `${subject}.${target}: ${reason}`]],
      source,
    );
  }
  assert.deepEqual(replay("UPDATE z AS y SET k = 1 FROM z;").diagnostics, []);
  assert.deepEqual(replay("UPDATE z SET k = s.t.a FROM s.t, t;").diagnostics, []);
});

test("ambiguity is refused only when certain", () => {
  for (const source of [
    // `unnamed` has a column whose name is not known.
    "SELECT a FROM t, unnamed",
    "SELECT a FROM t JOIN u USING (a)",
    "SELECT a FROM (t JOIN u USING (a)) JOIN v USING (a)",
    "SELECT u.a FROM t NATURAL JOIN u",
    "SELECT (SELECT a FROM u) FROM t",
    "SELECT t.a FROM t, u ORDER BY a",
    "SELECT a, a FROM t ORDER BY a",
    "SELECT t.a, a FROM t ORDER BY a",
    "SELECT *, count(*) FROM t, unnamed GROUP BY 1 ORDER BY a",
    "SELECT 1 FROM t, s.t",
    "SELECT s.t.a FROM s.t, t",
  ]) {
    assert.deepEqual(replay(`${source};`).diagnostics, [], source);
  }
  for (const [source, reason] of [
    ["SELECT t.a, u.a FROM t, u ORDER BY a", 'ORDER BY "a" is ambiguous'],
    ["SELECT * FROM t, u ORDER BY a", 'ORDER BY "a" is ambiguous'],
    ["SELECT 1 AS a FROM t, u GROUP BY a", 'column reference "a" is ambiguous'],
    ["SELECT ctid FROM t, u", 'column reference "ctid" is ambiguous'],
  ] as const) {
    assert.deepEqual(
      replay(`${source};`).diagnostics,
      [["IncompatibleChange", `SELECT: ${reason}`]],
      source,
    );
  }
  // A join is not a table: PostgreSQL finds no system column in it.
  assert.deepEqual(replay("SELECT ctid FROM t JOIN u ON true;").diagnostics, [
    ["UndeclaredColumn", "SELECT: column ctid is not declared"],
  ]);
});

test("FOR … OF resolves against comma-list items and the tables of an aliased join", () => {
  for (const source of [
    "SELECT 1 FROM t, u FOR UPDATE OF u",
    "SELECT 1 FROM t, LATERAL (SELECT 1) AS d FOR UPDATE OF t, d",
    "SELECT 1 FROM (t CROSS JOIN u) AS j FOR UPDATE OF t",
    "CREATE VIEW w AS SELECT 1 FROM t, u FOR SHARE OF t",
  ]) {
    assert.deepEqual(replay(`${source};`).diagnostics, [], source);
  }
  assert.deepEqual(replay("SELECT 1 FROM t, u FOR UPDATE OF v;").diagnostics, [
    ["UndeclaredTable", 'SELECT: relation "v" in FOR UPDATE clause not found in FROM clause'],
  ]);
  const refused = Effect.runSync(
    Effect.result(dialect.parse("SELECT 1 FROM (t CROSS JOIN u) AS j FOR UPDATE OF j;")),
  );
  assert.ok(
    Result.isFailure(refused) && /cannot be applied to a join/.test(String(refused.failure)),
  );
});

const flows = (source: string) =>
  Effect.runSync(
    Effect.flatMap(dialect.parse(`${tables}${source}`), (ast) => dialect.toDataFlow!(ast)),
  ).at(-1) as DataFlow;

test("a statement over a new FROM form lowers with opaque rows and Opaque values", () => {
  for (const source of [
    "UPDATE z SET k = t.a FROM t, u WHERE t.a = u.a",
    "UPDATE z SET k = CAST(1 AS int) FROM ONLY t",
    "DELETE FROM z USING (SELECT a FROM t) AS d WHERE k = d.a",
    "INSERT INTO z SELECT p FROM t AS x (p)",
    "INSERT INTO z SELECT a FROM t NATURAL JOIN u",
    "SELECT 1 FROM t JOIN u USING (a) AS j",
  ]) {
    const flow = flows(`${source};`);
    assert.equal(flow.rows.shape._tag, "Opaque", source);
    assert.notEqual(flow.reads, "every table", source);
    for (const { value } of flow.assignments) {
      assert.equal(value._tag, "Opaque", source);
    }
  }
  const update = flows("UPDATE z SET k = t.a FROM t, u WHERE t.a = u.a;");
  assert.deepEqual(update.assignments, [
    {
      column: "k",
      value: { _tag: "Opaque", reads: [{ column: "a", table: { name: "t", schema: "public" } }] },
    },
  ]);
});
