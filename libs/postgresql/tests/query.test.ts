import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { expression, grammar, postgresqlGrammar, query } from "../src/index.ts";
import type { Expression, Query, QueryBody, SelectCore } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const full = document(query);
const decode = (source: string): Query => run(full.decode(source));
const encode = (value: Query): string => run(full.encode(value));

/** decode → encode gives `expected`; the output reads back to the same AST and formats stably. */
const roundTrip = (source: string, expected = source): Query => {
  const value = decode(source);
  const rendered = encode(value);
  assert.equal(rendered, expected, source);
  const again = decode(rendered);
  assert.deepEqual(again, value, source);
  assert.equal(encode(again), rendered, source);
  const restored = JSON.parse(JSON.stringify(value)) as Query;
  assert.deepEqual(restored, value, `${source} survives JSON`);
  assert.equal(encode(restored), rendered, source);
  return value;
};

const failure = (source: string): string => {
  const result = run(Effect.result(full.decode(source)));
  assert.ok(Result.isFailure(result), `${source} is accepted`);
  return String(result.failure);
};

/** The source is rejected with a committed error naming `form` as unsupported. */
const unsupported = (source: string, form: string) => {
  const message = failure(source);
  assert.ok(message.includes(`${form} is not supported`), `${source}: ${message}`);
};

const column = (name: string): Expression => ({
  _tag: "ColumnReference",
  column: name,
});
const core = (name: string): SelectCore => ({
  _tag: "SelectCore",
  columns: [{ _tag: "ExpressionColumn", expression: column(name) }],
  distinct: false,
});

test("a SELECT core reads result columns, DISTINCT and ALL", () => {
  roundTrip("SELECT 1");
  roundTrip("SELECT *");
  roundTrip("SELECT t.*, a, b + 1 AS c");
  roundTrip("select distinct a, b", "SELECT DISTINCT a, b");
  roundTrip("SELECT ALL a", "SELECT a");
  roundTrip(`SELECT "T".*, "Mixed" AS "Label"`);
  assert.deepEqual(decode("SELECT t.*, a x").body, {
    _tag: "SelectCore",
    columns: [
      { _tag: "AllColumns", table: "t" },
      { _tag: "ExpressionColumn", expression: column("a"), label: "x" },
    ],
    distinct: false,
  });
});

test("labels: every key word after AS, only non-key-word or quoted names bare", () => {
  roundTrip("SELECT a AS select, b AS from", `SELECT a AS "select", b AS "from"`);
  roundTrip("SELECT a AS name, b AS day");
  roundTrip('SELECT a b, c "Quoted"', `SELECT a AS b, c AS "Quoted"`);
  roundTrip(`SELECT a "select"`, `SELECT a AS "select"`);
  // Unreserved key words such as DAY are not bare labels in the subset; they need AS.
  assert.ok(failure("SELECT a day").length > 0);
  assert.ok(failure("SELECT a name").length > 0);
  assert.ok(failure("SELECT a select").length > 0);
});

test("FROM reads tables, aliases and every join kind", () => {
  roundTrip("SELECT a FROM t");
  roundTrip("SELECT a FROM s.t AS x");
  roundTrip("SELECT a FROM s.t x", "SELECT a FROM s.t AS x");
  roundTrip("SELECT * FROM a JOIN b ON a.id = b.id");
  roundTrip("SELECT * FROM a INNER JOIN b ON true", "SELECT * FROM a JOIN b ON TRUE");
  roundTrip(
    "SELECT * FROM a LEFT OUTER JOIN b USING (id)",
    "SELECT * FROM a LEFT JOIN b USING (id)",
  );
  roundTrip("SELECT * FROM a RIGHT JOIN b USING (x, y)");
  roundTrip(
    "SELECT * FROM a FULL OUTER JOIN b ON a.x = b.x",
    "SELECT * FROM a FULL JOIN b ON a.x = b.x",
  );
  roundTrip("SELECT * FROM a CROSS JOIN b");
  const joined = roundTrip(
    "SELECT * FROM a AS p JOIN b AS q ON p.x = q.x LEFT JOIN c USING (y) CROSS JOIN d",
  );
  const from = (joined.body as SelectCore).from;
  // Joins are left associative: the last join has the others as its left side.
  assert.equal(from?._tag, "Join");
  if (from?._tag === "Join") {
    assert.equal(from.kind, "CROSS");
    assert.deepEqual(from.right, { _tag: "TableReference", table: "d" });
    assert.equal(from.left._tag === "Join" && from.left.kind, "LEFT");
  }
  // ON reads a full expression; join key words end it.
  roundTrip("SELECT * FROM a JOIN b ON a.x = b.x AND NOT a.y IS NULL JOIN c ON TRUE WHERE a.x > 0");
});

test("WHERE, GROUP BY and HAVING", () => {
  roundTrip(
    "select a, count(*) from t where a > 0 group by a, b + 1 having count(*) > 1",
    "SELECT a, count(*) FROM t WHERE a > 0 GROUP BY a, b + 1 HAVING count(*) > 1",
  );
  roundTrip("SELECT count(DISTINCT a) FROM t HAVING count(*) > 0");
  roundTrip("SELECT a FROM t WHERE a IN (1, 2) AND b BETWEEN 1 AND 2");
});

test("set operators: INTERSECT binds tighter, every level is left associative", () => {
  const compound = (
    left: QueryBody,
    operator: "EXCEPT" | "INTERSECT" | "UNION",
    right: QueryBody,
    all = false,
  ): QueryBody => ({ _tag: "CompoundSelect", all, left, operator, right });
  const body = (source: string) => roundTrip(source).body;
  assert.deepEqual(
    body("SELECT a UNION SELECT b INTERSECT SELECT c"),
    compound(core("a"), "UNION", compound(core("b"), "INTERSECT", core("c"))),
  );
  assert.deepEqual(
    body("SELECT a INTERSECT SELECT b UNION ALL SELECT c"),
    compound(compound(core("a"), "INTERSECT", core("b")), "UNION", core("c"), true),
  );
  assert.deepEqual(
    body("SELECT a UNION SELECT b EXCEPT SELECT c"),
    compound(compound(core("a"), "UNION", core("b")), "EXCEPT", core("c")),
  );
  assert.deepEqual(
    body("SELECT a EXCEPT ALL SELECT b INTERSECT ALL SELECT c INTERSECT SELECT d"),
    compound(
      core("a"),
      "EXCEPT",
      compound(compound(core("b"), "INTERSECT", core("c"), true), "INTERSECT", core("d")),
      true,
    ),
  );
  // A tree against precedence or association is written with the parentheses it needs.
  const nested = (outer: "INTERSECT" | "UNION", inner: QueryBody): Query => ({
    _tag: "Query",
    body: compound(core("a"), outer, inner),
  });
  for (const [value, text] of [
    [
      nested("UNION", compound(core("b"), "UNION", core("c"))),
      "SELECT a UNION (SELECT b UNION SELECT c)",
    ],
    [
      nested("INTERSECT", compound(core("b"), "INTERSECT", core("c"))),
      "SELECT a INTERSECT (SELECT b INTERSECT SELECT c)",
    ],
    [
      nested("INTERSECT", compound(core("b"), "EXCEPT", core("c"))),
      "SELECT a INTERSECT (SELECT b EXCEPT SELECT c)",
    ],
    [
      {
        _tag: "Query",
        body: compound(compound(core("a"), "UNION", core("b")), "INTERSECT", core("c")),
      } as Query,
      "(SELECT a UNION SELECT b) INTERSECT SELECT c",
    ],
  ] as const) {
    assert.equal(encode(value), text);
    assert.deepEqual(decode(text), value);
  }
});

test("parenthesized compound operands: redundant parentheses are not kept", () => {
  // Parentheses that restate precedence or left association give the plain AST.
  for (const [source, plain] of [
    ["(SELECT a)", "SELECT a"],
    ["((SELECT a)) ORDER BY 1", "SELECT a ORDER BY 1"],
    ["(SELECT a) UNION (SELECT b)", "SELECT a UNION SELECT b"],
    ["(SELECT a UNION SELECT b) EXCEPT SELECT c", "SELECT a UNION SELECT b EXCEPT SELECT c"],
    ["SELECT a UNION (SELECT b INTERSECT SELECT c)", "SELECT a UNION SELECT b INTERSECT SELECT c"],
    ["(SELECT a UNION SELECT b) LIMIT 1", "SELECT a UNION SELECT b LIMIT 1"],
  ] as const) {
    roundTrip(source, plain);
    assert.deepEqual(decode(source), decode(plain), source);
  }
  // A right-nested compound keeps its parentheses.
  roundTrip("SELECT a EXCEPT (SELECT b UNION ALL SELECT c)");
  roundTrip(
    "SELECT a INTERSECT ((SELECT b UNION SELECT c))",
    "SELECT a INTERSECT (SELECT b UNION SELECT c)",
  );
});

test("a parenthesized operand with its own ORDER BY, LIMIT or OFFSET is a Query operand", () => {
  const value = roundTrip(
    "(SELECT a FROM t) UNION (SELECT b FROM u ORDER BY b LIMIT 1)",
    "SELECT a FROM t UNION (SELECT b FROM u ORDER BY b LIMIT 1)",
  );
  const body = value.body;
  assert.equal(body._tag, "CompoundSelect");
  if (body._tag === "CompoundSelect") {
    assert.equal(body.left._tag, "SelectCore");
    assert.equal(body.right._tag, "Query");
    if (body.right._tag === "Query") {
      assert.equal(body.right.limit, "1");
      assert.equal(body.right.body._tag, "SelectCore");
    }
  }
  roundTrip("(SELECT a LIMIT 1 OFFSET 2) INTERSECT SELECT b ORDER BY 1");
  roundTrip("(SELECT a UNION SELECT b ORDER BY 1) INTERSECT SELECT c");
  roundTrip(
    "SELECT a UNION ((SELECT b OFFSET 1)) LIMIT 3",
    "SELECT a UNION (SELECT b OFFSET 1) LIMIT 3",
  );
  // A whole query in parentheses forms one query with the outer clauses, as in PostgreSQL.
  roundTrip("(SELECT a FROM t LIMIT 2) ORDER BY a", "SELECT a FROM t ORDER BY a LIMIT 2");
  roundTrip("((SELECT a ORDER BY a) OFFSET 1) LIMIT 2", "SELECT a ORDER BY a LIMIT 2 OFFSET 1");
  assert.ok(failure("(SELECT a LIMIT 1) LIMIT 2").includes("a single LIMIT clause"));
  assert.ok(failure("(SELECT a ORDER BY a) ORDER BY a").includes("a single ORDER BY clause"));
  assert.ok(failure("(SELECT a OFFSET 1) OFFSET 2").includes("a single OFFSET clause"));
  // A Query operand without clauses is written as its body.
  assert.equal(
    encode({
      _tag: "Query",
      body: {
        _tag: "CompoundSelect",
        all: false,
        left: core("a"),
        operator: "UNION",
        right: { _tag: "Query", body: core("b") },
      },
    }),
    "SELECT a UNION SELECT b",
  );
  for (const source of [
    "(SELECT a",
    "(SELECT a))",
    "()",
    "SELECT a UNION (",
    "(SELECT a) UNION ()",
  ]) {
    failure(source);
  }
  roundTrip("SELECT 1 UNION (VALUES (1))", "SELECT 1 UNION VALUES (1)");
  unsupported("(SELECT 1 FOR UPDATE)", "a locking clause");
});

test("parenthesized joins: left nesting is not kept, right nesting is", () => {
  const from = (source: string) => (decode(source).body as SelectCore).from;
  // Parentheses that restate left association give the plain AST.
  for (const [source, plain] of [
    [
      "SELECT * FROM (a JOIN b ON a.x = b.x) JOIN c ON b.y = c.y",
      "SELECT * FROM a JOIN b ON a.x = b.x JOIN c ON b.y = c.y",
    ],
    ["SELECT * FROM ((a JOIN b ON TRUE))", "SELECT * FROM a JOIN b ON TRUE"],
    [
      "SELECT * FROM ((a CROSS JOIN b) LEFT JOIN c USING (id))",
      "SELECT * FROM a CROSS JOIN b LEFT JOIN c USING (id)",
    ],
  ] as const) {
    roundTrip(source, plain);
    assert.deepEqual(from(source), from(plain), source);
  }
  // pg_get_viewdef writes every join in parentheses, its ON conditions too.
  roundTrip(
    "SELECT o.id FROM ((shop.orders o JOIN shop.customers c ON ((o.customer_id = c.id))) LEFT JOIN suppliers s ON ((s.name = c.name)))",
    "SELECT o.id FROM shop.orders AS o JOIN shop.customers AS c ON o.customer_id = c.id LEFT JOIN suppliers AS s ON s.name = c.name",
  );
  // A right-nested join keeps its parentheses, at any depth.
  const right = roundTrip("SELECT * FROM a LEFT JOIN (b JOIN c ON b.x = c.x) ON a.x = b.x");
  const item = (right.body as SelectCore).from;
  assert.equal(item?._tag === "Join" && item.right._tag, "Join");
  roundTrip("SELECT * FROM a CROSS JOIN (b CROSS JOIN (c JOIN d USING (x)))");
  roundTrip(
    "SELECT * FROM (a JOIN (b JOIN c ON TRUE) ON TRUE) JOIN d ON TRUE",
    "SELECT * FROM a JOIN (b JOIN c ON TRUE) ON TRUE JOIN d ON TRUE",
  );
  // The parentheses must hold a join, and take no alias.
  for (const source of [
    "SELECT * FROM (a)",
    "SELECT * FROM (a JOIN b ON TRUE",
    "SELECT * FROM ()",
  ]) {
    failure(source);
  }
  unsupported("SELECT * FROM (a JOIN b ON TRUE) AS j", "an alias of a parenthesized join");
  unsupported("SELECT * FROM (a JOIN b ON TRUE) j", "an alias of a parenthesized join");
  // Derived tables, LATERAL and table functions stay rejected inside parentheses.
  unsupported("SELECT * FROM (a JOIN (SELECT 1) x ON TRUE)", "a derived table");
  unsupported("SELECT * FROM ((SELECT 1)) x", "a derived table");
  unsupported("SELECT * FROM a JOIN (LATERAL f() JOIN b ON TRUE) ON TRUE", "LATERAL");
  unsupported("SELECT * FROM (a JOIN f() ON TRUE)", "a table function");
});

test("ORDER BY, LIMIT and OFFSET", () => {
  roundTrip("SELECT a FROM t ORDER BY a");
  roundTrip("SELECT a FROM t ORDER BY a DESC NULLS LAST, b ASC, c NULLS FIRST LIMIT 10 OFFSET 5");
  roundTrip("SELECT a FROM t OFFSET 5 LIMIT 10", "SELECT a FROM t LIMIT 10 OFFSET 5");
  roundTrip("SELECT a UNION SELECT b ORDER BY 1 LIMIT 1");
  const value = decode("SELECT a UNION SELECT b ORDER BY 1 LIMIT 2 OFFSET 3");
  assert.equal(value.body._tag, "CompoundSelect");
  assert.equal(value.limit, "2");
  assert.equal(value.offset, "3");
  assert.ok(failure("SELECT a LIMIT 1 LIMIT 2").includes("a single LIMIT clause"));
  assert.ok(failure("SELECT a OFFSET 1 OFFSET 2").includes("a single OFFSET clause"));
  assert.ok(failure("SELECT a LIMIT 1.5").includes("an integer"));
  assert.ok(failure("SELECT a LIMIT x").includes("an integer"));
});

test("WITH queries round trip and keep their structure", () => {
  const value = roundTrip(
    "WITH a AS (SELECT 1 AS x), b (y, z) AS (SELECT x, 2 FROM a) SELECT y FROM b JOIN a ON TRUE ORDER BY y LIMIT 1",
  );
  assert.deepEqual(
    value.with?.map((item) => [item.name, item.columns]),
    [
      ["a", undefined],
      ["b", ["y", "z"]],
    ],
  );
  roundTrip("with a as (select 1) select * from a", "WITH a AS (SELECT 1) SELECT * FROM a");
  // Nested WITH: in a CTE body, a parenthesized operand and a subquery.
  roundTrip("WITH a AS (WITH b AS (SELECT 1) SELECT * FROM b) SELECT * FROM a");
  roundTrip("(WITH a AS (SELECT 1) SELECT * FROM a) UNION SELECT 2");
  roundTrip("SELECT 1 UNION (WITH a AS (SELECT 1) SELECT * FROM a)");
  roundTrip("SELECT (WITH a AS (SELECT 1) SELECT * FROM a), 2");
  roundTrip("SELECT 1 WHERE EXISTS (WITH a AS (SELECT 1) SELECT * FROM a)");
  roundTrip("SELECT 1 WHERE 1 IN (WITH a AS (SELECT 1) SELECT * FROM a)");
  roundTrip(
    "WITH a AS (SELECT 1) (SELECT * FROM a) ORDER BY 1",
    "WITH a AS (SELECT 1) SELECT * FROM a ORDER BY 1",
  );
  // Fewer column names rename the first columns only, as in PostgreSQL.
  roundTrip("WITH a (x) AS (SELECT 1, 2) SELECT * FROM a");
  roundTrip("WITH a (x, y) AS (SELECT * FROM t) SELECT * FROM a");
});

test("WITH queries reject the forms outside the subset by name", () => {
  unsupported("WITH RECURSIVE a AS (SELECT 1) SELECT * FROM a", "WITH RECURSIVE");
  unsupported("WITH a AS MATERIALIZED (SELECT 1) SELECT * FROM a", "MATERIALIZED");
  unsupported("WITH a AS NOT MATERIALIZED (SELECT 1) SELECT * FROM a", "NOT MATERIALIZED");
  unsupported(
    "WITH a AS (INSERT INTO t VALUES (1) RETURNING *) SELECT * FROM a",
    "a data-modifying CTE (INSERT)",
  );
  unsupported(
    "WITH a AS (UPDATE t SET x = 1 RETURNING *) SELECT 1",
    "a data-modifying CTE (UPDATE)",
  );
  unsupported("WITH a AS (DELETE FROM t RETURNING *) SELECT 1", "a data-modifying CTE (DELETE)");
  unsupported(
    "WITH a AS (MERGE INTO t USING u ON TRUE WHEN MATCHED THEN DELETE) SELECT 1",
    "a data-modifying CTE (MERGE)",
  );
  unsupported("WITH a AS (SELECT 1) SEARCH DEPTH FIRST BY x SET o SELECT 1", "SEARCH");
  unsupported("WITH a AS (SELECT 1) CYCLE x SET c USING p SELECT 1", "CYCLE");
  roundTrip("WITH a AS (VALUES (1)) SELECT 1");
  unsupported("WITH a AS (SELECT 1) UPDATE t SET x = 1", "WITH … UPDATE");
});

test("WITH queries reject duplicate names, long column lists and a second WITH", () => {
  assert.ok(failure("WITH a AS (SELECT 1), a AS (SELECT 2) SELECT 1").includes("already used"));
  assert.ok(
    failure("WITH a (x, y) AS (SELECT 1) SELECT * FROM a").includes("at most 1 column name"),
  );
  assert.ok(
    failure("WITH a AS (SELECT 1) (WITH b AS (SELECT 2) SELECT 1)").includes(
      "a single WITH clause",
    ),
  );
  failure("WITH a AS (SELECT 1)");
  failure("WITH SELECT 1");
  failure("WITH a () AS (SELECT 1) SELECT 1");
  failure("WITH a AS SELECT 1");
  failure("WITH a AS (SELECT 1),");
  // Encoding refuses what decoding refuses.
  const bad = (value: unknown) => Result.isFailure(run(Effect.result(full.encode(value as Query))));
  const cte = { _tag: "CommonTableExpression", name: "a", query: decode("SELECT 1") };
  const base = decode("SELECT 1");
  assert.ok(bad({ ...base, with: [] }));
  assert.ok(bad({ ...base, with: [cte, cte] }));
  assert.ok(bad({ ...base, with: [{ ...cte, columns: ["x", "y"] }] }));
  assert.ok(bad({ ...base, with: [{ ...cte, _tag: "Other" }] }));
});

test("every Out form of Decision 4 is a committed error naming the form", () => {
  unsupported("SELECT * FROM (SELECT 1) AS x", "a derived table");
  unsupported("SELECT * FROM (VALUES (1)) AS x", "a derived table");
  unsupported("SELECT * FROM a, LATERAL f(a.x)", "a comma-separated FROM list");
  unsupported("SELECT * FROM LATERAL f()", "LATERAL");
  unsupported("SELECT * FROM a CROSS JOIN LATERAL f()", "LATERAL");
  unsupported("SELECT a FROM t FETCH FIRST 1 ROW ONLY", "FETCH FIRST");
  unsupported("SELECT a FROM t ORDER BY a FETCH NEXT 1 ROWS ONLY", "FETCH FIRST");
  unsupported("SELECT a FROM t FOR UPDATE", "a locking clause");
  unsupported("SELECT a FROM t LIMIT 1 FOR SHARE", "a locking clause");
  unsupported("SELECT a FROM t TABLESAMPLE system (10)", "TABLESAMPLE");
  unsupported("SELECT a FROM t AS x TABLESAMPLE bernoulli (5)", "TABLESAMPLE");
  // Forms beside the Out list, rejected by name too.
  unsupported("SELECT * FROM a, b", "a comma-separated FROM list");
  unsupported("SELECT * FROM a NATURAL JOIN b", "NATURAL JOIN");
  unsupported("SELECT * FROM ONLY t", "ONLY");
  unsupported("SELECT * FROM generate_series(1, 2)", "a table function");
  unsupported("SELECT * FROM t AS x (a, b)", "a column alias list");
  unsupported("SELECT a FROM t ORDER BY a USING <", "ORDER BY … USING");
  unsupported("SELECT a INTO b FROM t", "SELECT INTO");
});

test("schema.table.* and DISTINCT ON", () => {
  assert.deepEqual((roundTrip("SELECT s.t.* FROM s.t").body as SelectCore).columns, [
    { _tag: "AllColumns", schema: "s", table: "t" },
  ]);
  roundTrip("SELECT DISTINCT ON (a) a, b FROM t");
  roundTrip("select distinct on (a, b + 1) * from t", "SELECT DISTINCT ON (a, b + 1) * FROM t");
  roundTrip("SELECT DISTINCT (a) FROM t", "SELECT DISTINCT a FROM t");
  failure("SELECT DISTINCT ON () a");
  failure("SELECT DISTINCT ON a a");
  failure("SELECT DISTINCT ON (a)");
});

test("grouping elements of GROUP BY", () => {
  for (const source of [
    "SELECT a FROM t GROUP BY ()",
    "SELECT a FROM t GROUP BY (a, b), c",
    "SELECT a FROM t GROUP BY GROUPING SETS (a, (a, b), (), ROLLUP (b), CUBE (a, b), GROUPING SETS (b))",
    "SELECT a FROM t GROUP BY ROLLUP (a, (a, b))",
    "SELECT a FROM t GROUP BY a, CUBE ((a, b))",
    "SELECT a FROM t GROUP BY DISTINCT ROLLUP (a, b), ROLLUP (a)",
    "SELECT a FROM t GROUP BY (cube(a)), (rollup(a) + 1), (a + 1) * 2",
    "SELECT a FROM t GROUP BY (SELECT 1)",
  ]) {
    roundTrip(source);
  }
  roundTrip("SELECT a FROM t GROUP BY ALL (a)", "SELECT a FROM t GROUP BY a");
  roundTrip("SELECT a FROM t GROUP BY ((a)), cube", "SELECT a FROM t GROUP BY a, cube");
  assert.deepEqual((decode("SELECT a GROUP BY rollup(a)").body as SelectCore).groupBy, [
    { _tag: "Rollup", items: [column("a")] },
  ]);
  failure("SELECT a GROUP BY ROLLUP (())");
  failure("SELECT a GROUP BY ROLLUP ()");
  failure("SELECT a GROUP BY GROUPING SETS ()");
  failure("SELECT a GROUP BY DISTINCT");
});

test("the WINDOW clause and its definitions", () => {
  for (const source of [
    "SELECT a FROM t WINDOW w AS ()",
    "SELECT a FROM t WINDOW w AS (PARTITION BY b, c ORDER BY a DESC NULLS LAST)",
    "SELECT a FROM t WINDOW w1 AS (PARTITION BY b), w2 AS (w1 ORDER BY a)",
    // An existing window named like a clause stays quoted.
    `SELECT a FROM t WINDOW rows AS (), w AS ("rows")`,
    "SELECT a FROM t WINDOW w AS (ORDER BY a ROWS UNBOUNDED PRECEDING)",
    "SELECT a FROM t WINDOW w AS (ROWS BETWEEN 1 PRECEDING AND 2 FOLLOWING)",
    "SELECT a FROM t WINDOW w AS (ORDER BY a RANGE BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING EXCLUDE TIES)",
    "SELECT a FROM t WINDOW w AS (ORDER BY a GROUPS CURRENT ROW EXCLUDE CURRENT ROW)",
    "SELECT a FROM t WINDOW w AS (ROWS CURRENT ROW EXCLUDE GROUP)",
    "SELECT a FROM t GROUP BY a HAVING TRUE WINDOW w AS () ORDER BY a",
  ]) {
    roundTrip(source);
  }
  roundTrip(
    "SELECT a WINDOW w AS (ROWS CURRENT ROW EXCLUDE NO OTHERS)",
    "SELECT a WINDOW w AS (ROWS CURRENT ROW)",
  );
  failure("SELECT a WINDOW w AS (ROWS 1)");
  failure("SELECT a WINDOW w AS (ROWS CURRENT ROW EXCLUDE)");
  failure("SELECT a WINDOW w AS () WINDOW v AS ()");
});

test("windows are refused with the messages of PostgreSQL", () => {
  for (const [clause, message] of [
    ["w AS (v)", 'window "v" does not exist'],
    ["w AS (w)", 'window "w" does not exist'],
    ["w AS (v), v AS ()", 'window "v" does not exist'],
    ["w AS (), w AS ()", 'window "w" is already defined'],
    ["w AS (), v AS (w PARTITION BY a)", 'cannot override PARTITION BY clause of window "w"'],
    ["w AS (ORDER BY a), v AS (w ORDER BY a)", 'cannot override ORDER BY clause of window "w"'],
    ["w AS (ROWS CURRENT ROW), v AS (w)", 'cannot copy window "w" because it has a frame clause'],
    ["w AS (ROWS UNBOUNDED FOLLOWING)", "frame start cannot be UNBOUNDED FOLLOWING"],
    ["w AS (ROWS 1 FOLLOWING)", "frame starting from following row cannot end with current row"],
    [
      "w AS (ROWS BETWEEN CURRENT ROW AND UNBOUNDED PRECEDING)",
      "frame end cannot be UNBOUNDED PRECEDING",
    ],
    [
      "w AS (ROWS BETWEEN CURRENT ROW AND 1 PRECEDING)",
      "frame starting from current row cannot have preceding rows",
    ],
    [
      "w AS (ROWS BETWEEN 1 FOLLOWING AND CURRENT ROW)",
      "frame starting from following row cannot have preceding rows",
    ],
    ["w AS (RANGE 1 PRECEDING)", "RANGE with offset PRECEDING/FOLLOWING requires exactly one"],
    ["w AS (GROUPS CURRENT ROW)", "GROUPS mode requires an ORDER BY clause"],
  ] as const) {
    const found = failure(`SELECT a WINDOW ${clause}`);
    assert.ok(found.includes(message), `${clause}: ${found}`);
  }
  const base = decode("SELECT a WINDOW w AS ()");
  const windows = [{ definition: { existing: "v" }, name: "w" }];
  const body = { ...(base.body as SelectCore), windows };
  assert.ok(Result.isFailure(run(Effect.result(full.encode({ ...base, body })))));
});

test("VALUES and TABLE are query bodies, and the select list may be empty", () => {
  roundTrip("values (1, 'a'), (2, 'b')", "VALUES (1, 'a'), (2, 'b')");
  roundTrip("VALUES (1) ORDER BY column1 LIMIT 1 OFFSET 2");
  roundTrip("table s.t *", "TABLE s.t");
  roundTrip("TABLE ONLY (t)", "TABLE ONLY t");
  roundTrip("TABLE t UNION DISTINCT VALUES (1)", "TABLE t UNION VALUES (1)");
  roundTrip("SELECT 1 INTERSECT DISTINCT SELECT 2", "SELECT 1 INTERSECT SELECT 2");
  roundTrip("SELECT 1 EXCEPT DISTINCT TABLE t ORDER BY 1", "SELECT 1 EXCEPT TABLE t ORDER BY 1");
  roundTrip("(VALUES (1)) LIMIT 1", "VALUES (1) LIMIT 1");
  roundTrip("SELECT (VALUES (1)) FROM t WHERE a IN (TABLE u)");
  roundTrip("SELECT");
  roundTrip("select from t where true", "SELECT FROM t WHERE TRUE");
  roundTrip("SELECT ALL FROM t", "SELECT FROM t");
  roundTrip("SELECT UNION SELECT");
  assert.match(failure("VALUES (1), (1, 2)"), /VALUES lists must all be the same length/);
  for (const source of ["VALUES ()", "VALUES (DEFAULT)", "TABLE ONLY t *", "TABLE t AS x"]) {
    failure(source);
  }
});

test("invalid queries are rejected", () => {
  for (const source of [
    "",
    "SELECT DISTINCT",
    "SELECT a,",
    "SELECT a FROM",
    "SELECT a FROM t JOIN u",
    "SELECT a FROM t CROSS JOIN u ON true",
    "SELECT a FROM t INNER u ON true",
    "SELECT a FROM t WHERE",
    "SELECT a GROUP BY",
    "SELECT a UNION",
    "SELECT a ORDER BY",
    "SELECT a LIMIT",
    "SELECT a FROM t JOIN u USING ()",
    "CREATE TABLE t ()",
  ]) {
    failure(source);
  }
});

test("subqueries read in every expression position of a query", () => {
  for (const source of [
    "SELECT (SELECT 1) AS one",
    "SELECT a FROM t WHERE EXISTS (SELECT 1 FROM u WHERE u.id = t.id)",
    "SELECT a FROM t WHERE a NOT IN (SELECT b FROM u) AND a > 0",
    "SELECT a FROM t JOIN u ON a = (SELECT max(c) FROM v)",
    "SELECT ARRAY(SELECT b FROM u ORDER BY b) FROM t",
    "SELECT a, count(*) FROM t GROUP BY a HAVING count(*) > (SELECT 1)",
    "SELECT a FROM t ORDER BY (SELECT 1) DESC",
    "SELECT a FROM t WHERE EXISTS (SELECT 1 FROM u WHERE u.b IN (SELECT c FROM v))",
  ]) {
    roundTrip(source);
  }
  assert.deepEqual(run(document(expression).decode("(SELECT 1)")), {
    _tag: "ScalarSubquery",
    query: decode("SELECT 1"),
  });
});

test("derived tables and LATERAL stay rejected inside subqueries", () => {
  unsupported("SELECT (SELECT 1 FROM (SELECT 1) x)", "a derived table");
  assert.match(failure("SELECT a FROM t WHERE EXISTS (SELECT 1 FROM LATERAL f(a))"), /LATERAL/);
  assert.match(
    failure("SELECT a FROM t WHERE a = ANY (SELECT 1 FROM (SELECT 1) x)"),
    /derived table/,
  );
});

test("query is a field of every grammar and reads alike in each", () => {
  const other = postgresqlGrammar();
  assert.equal(query, grammar.query);
  assert.notEqual(other.query, grammar.query);
  const source =
    "SELECT a AS x FROM s.t JOIN u USING (id) UNION ALL SELECT b FROM v ORDER BY 1 DESC";
  assert.deepEqual(run(document(other.query).decode(source)), decode(source));
  assert.equal(run(document(other.query).encode(decode(source))), source);
});

test("encoding rejects malformed nodes", () => {
  const bad: readonly unknown[] = [
    { _tag: "Query", body: { ...core("a"), columns: [], distinct: true } },
    { _tag: "Query", body: { _tag: "ValuesBody", rows: [] } },
    { _tag: "Query", body: { _tag: "ValuesBody", rows: [[column("a")], []] } },
    {
      _tag: "Query",
      body: { _tag: "TableBody", relation: { _tag: "TableReference", alias: "x", table: "t" } },
    },
    { _tag: "Query", body: core("a"), limit: "-1" },
    { _tag: "Query", body: core("a"), orderBy: [] },
    { _tag: "Query", body: { ...core("a"), groupBy: [] } },
    {
      _tag: "Query",
      body: {
        ...core("a"),
        from: {
          _tag: "Join",
          kind: "CROSS",
          left: { _tag: "TableReference", table: "a" },
          on: column("x"),
          right: { _tag: "TableReference", table: "b" },
        },
      },
    },
    {
      _tag: "Query",
      body: {
        ...core("a"),
        from: {
          _tag: "Join",
          kind: "LEFT",
          left: { _tag: "TableReference", table: "a" },
          right: { _tag: "TableReference", table: "b" },
        },
      },
    },
    {
      _tag: "Query",
      body: {
        _tag: "CompoundSelect",
        all: false,
        left: core("a"),
        operator: "MINUS",
        right: core("b"),
      },
    },
  ];
  for (const value of bad) {
    assert.ok(
      Result.isFailure(run(Effect.result(full.encode(value as Query)))),
      JSON.stringify(value),
    );
  }
});
