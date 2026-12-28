// CREATE VIEW of ADR 0003 Decision 3: forms, column lists, canonical formatting, statement
// dispatch and every Out rejection.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { createView, grammar, schema } from "../src/index.ts";
import type { CreateView } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const views = document(createView, trivia);
const schemaDocument = document(schema, trivia);

/** decode → encode gives `expected`, which reads back to the same AST, also after JSON. */
const roundTrip = (source: string, expected: string): CreateView => {
  const value = run(views.decode(source));
  const rendered = run(views.encode(value));
  assert.equal(rendered, expected, source);
  assert.deepEqual(run(views.decode(rendered)), value, source);
  assert.equal(run(views.encode(JSON.parse(JSON.stringify(value)) as CreateView)), rendered);
  return value;
};

const failure = (source: string, codec = views): string => {
  const result = run(Effect.result(codec.decode(source)));
  assert.ok(Result.isFailure(result), `${source} should be rejected`);
  return String(result.failure);
};

const one = {
  _tag: "Query",
  body: {
    _tag: "SelectCore",
    columns: [{ _tag: "ExpressionColumn", expression: { _tag: "NumericLiteral", value: "1" } }],
    distinct: false,
  },
} as const;

test("CREATE VIEW parses its forms and formats them canonically", () => {
  assert.deepEqual(roundTrip("create view v as select 1", "CREATE VIEW v AS SELECT 1"), {
    _tag: "CreateView",
    name: "v",
    query: one,
  });
  assert.deepEqual(
    roundTrip(
      `CREATE   VIEW App."V" ( A,"B" ) AS SELECT 1, 2`,
      `CREATE VIEW app."V" (a, "B") AS SELECT 1, 2`,
    ),
    {
      _tag: "CreateView",
      columns: ["a", "B"],
      name: "V",
      query: {
        _tag: "Query",
        body: {
          _tag: "SelectCore",
          columns: [
            { _tag: "ExpressionColumn", expression: { _tag: "NumericLiteral", value: "1" } },
            { _tag: "ExpressionColumn", expression: { _tag: "NumericLiteral", value: "2" } },
          ],
          distinct: false,
        },
      },
      schema: "app",
    },
  );
  // Key words are quoted where a bare name would not read back.
  roundTrip(
    `CREATE VIEW "select" ("from") AS SELECT 1`,
    `CREATE VIEW "select" ("from") AS SELECT 1`,
  );
});

test("the query keeps joins, grouping, compounds and ORDER/LIMIT in canonical form", () => {
  roundTrip(
    `create view s.v as select all c.name n, count(*) from s.c inner join s.o on o.c = c.id
      left outer join p using (id) where c.id > 0 group by c.name having count(*) > 1`,
    "CREATE VIEW s.v AS SELECT c.name AS n, count(*) FROM s.c JOIN s.o ON o.c = c.id LEFT JOIN p USING (id) WHERE c.id > 0 GROUP BY c.name HAVING count(*) > 1",
  );
  roundTrip(
    "CREATE VIEW v (x) AS SELECT a FROM t UNION ALL SELECT b FROM u INTERSECT SELECT c FROM w ORDER BY 1 DESC OFFSET 2 LIMIT 3",
    "CREATE VIEW v (x) AS SELECT a FROM t UNION ALL SELECT b FROM u INTERSECT SELECT c FROM w ORDER BY 1 DESC LIMIT 3 OFFSET 2",
  );
});

test("parenthesized joins and compound operands keep only the parentheses structure needs", () => {
  roundTrip(
    "CREATE VIEW v AS SELECT * FROM (a JOIN b ON (a.x = b.x)) JOIN c ON b.y = c.y",
    "CREATE VIEW v AS SELECT * FROM a JOIN b ON a.x = b.x JOIN c ON b.y = c.y",
  );
  roundTrip(
    "CREATE VIEW v AS SELECT * FROM a LEFT JOIN (b JOIN c USING (y)) ON a.x = b.x",
    "CREATE VIEW v AS SELECT * FROM a LEFT JOIN (b JOIN c USING (y)) ON a.x = b.x",
  );
  roundTrip(
    "CREATE VIEW v (x) AS (SELECT a FROM t) UNION (SELECT b FROM u LIMIT 1)",
    "CREATE VIEW v (x) AS SELECT a FROM t UNION (SELECT b FROM u LIMIT 1)",
  );
  roundTrip(
    "CREATE VIEW v AS SELECT a FROM t EXCEPT (SELECT b FROM u UNION SELECT c FROM w)",
    "CREATE VIEW v AS SELECT a FROM t EXCEPT (SELECT b FROM u UNION SELECT c FROM w)",
  );
  // The column count follows the leftmost core, inside parentheses too.
  assert.match(
    failure("CREATE VIEW v (a, b) AS (SELECT 1 LIMIT 1) UNION SELECT 2"),
    /at most 1 view column name/,
  );
  // pg_get_viewdef output, reindented on one line, parses.
  roundTrip(
    `CREATE VIEW v AS SELECT o.id, c.name FROM (shop.orders o JOIN shop.customers c ON ((o.customer_id = c.id))) UNION ( SELECT s.id, s.name FROM suppliers s ORDER BY s.name LIMIT 1)`,
    "CREATE VIEW v AS SELECT o.id, c.name FROM shop.orders AS o JOIN shop.customers AS c ON o.customer_id = c.id UNION (SELECT s.id, s.name FROM suppliers AS s ORDER BY s.name LIMIT 1)",
  );
});

test("view queries read subqueries, as pg_get_viewdef writes them", () => {
  roundTrip(
    `CREATE VIEW v AS SELECT c.id, ( SELECT sum(o.total) AS sum FROM orders o WHERE (o.customer_id = c.id)) AS total, ARRAY( SELECT o.id FROM orders o ORDER BY o.id) AS ids FROM customers c WHERE ((EXISTS ( SELECT 1 FROM orders o WHERE (o.customer_id = c.id))) AND (NOT (c.id IN ( SELECT banned.id FROM banned))))`,
    "CREATE VIEW v AS SELECT c.id, (SELECT sum(o.total) AS sum FROM orders AS o WHERE o.customer_id = c.id) AS total, ARRAY(SELECT o.id FROM orders AS o ORDER BY o.id) AS ids FROM customers AS c WHERE EXISTS (SELECT 1 FROM orders AS o WHERE o.customer_id = c.id) AND NOT c.id IN (SELECT banned.id FROM banned)",
  );
  roundTrip(
    "create view v as select a from t where not exists (select 1 from u) and a not in (select b from w)",
    "CREATE VIEW v AS SELECT a FROM t WHERE NOT EXISTS (SELECT 1 FROM u) AND a NOT IN (SELECT b FROM w)",
  );
  roundTrip(
    "create view v as select a from t where a = any (array[20, 30]) and a <> all (select b from u)",
    "CREATE VIEW v AS SELECT a FROM t WHERE a = ANY (ARRAY[20, 30]) AND a <> ALL (SELECT b FROM u)",
  );
});

test("subqueries outside views are committed errors naming the position", () => {
  for (const [source, position] of [
    ["CREATE TABLE t (a integer CHECK (a IN (SELECT 1)))", "CHECK constraints"],
    ["CREATE TABLE t (a integer, CHECK (EXISTS (SELECT 1)))", "CHECK constraints"],
    ["CREATE TABLE t (a integer DEFAULT (SELECT 1))", "DEFAULT expressions"],
    ["CREATE TABLE t (a integer DEFAULT 1 + (SELECT 1))", "DEFAULT expressions"],
    [
      "CREATE TABLE t (a integer, b integer[] GENERATED ALWAYS AS (ARRAY(SELECT a)) STORED)",
      "generated column expressions",
    ],
    ["CREATE INDEX i ON t (((SELECT 1) + a))", "index expressions"],
    ["CREATE INDEX i ON t (a) WHERE a NOT IN (SELECT 1)", "index predicates"],
    ["CREATE INDEX i ON t (a) WHERE a = ANY (SELECT 1)", "index predicates"],
    ["CREATE TABLE t (a integer CHECK (a > ALL (SELECT 1)))", "CHECK constraints"],
  ] as const) {
    const result = run(Effect.result(schemaDocument.decode(source)));
    assert.ok(Result.isFailure(result), source);
    assert.ok(result.failure.committed, source);
    assert.match(
      result.failure.message,
      new RegExp(`does not allow subqueries in ${position}.* at 1:\\d+, found "SELECT`),
      source,
    );
  }
  // Encoding a subquery in those positions fails too.
  const check = {
    _tag: "Check",
    expression: { _tag: "ScalarSubquery", query: one },
  } as const;
  const encoded = run(Effect.result(grammar.tableConstraint.encode(check)));
  assert.ok(Result.isFailure(encoded));
  assert.match(encoded.failure.message, /subqueries in CHECK constraints/);
});

test("a column list is at most as long as the query's result columns", () => {
  roundTrip("CREATE VIEW v (a) AS SELECT 1, 2", "CREATE VIEW v (a) AS SELECT 1, 2");
  roundTrip(
    "CREATE VIEW v (a, b, c) AS SELECT * FROM t",
    "CREATE VIEW v (a, b, c) AS SELECT * FROM t",
  );
  roundTrip(
    "CREATE VIEW v (a, b) AS SELECT 1, 2 UNION SELECT 3, 4",
    "CREATE VIEW v (a, b) AS SELECT 1, 2 UNION SELECT 3, 4",
  );
  assert.match(failure("CREATE VIEW v (a, b) AS SELECT 1"), /at most 1 view column name/);
  assert.match(
    failure("CREATE VIEW v (a, b, c) AS SELECT 1, 2 UNION SELECT 3, 4"),
    /at most 2 view column names/,
  );
  assert.ok(failure("CREATE VIEW v () AS SELECT 1").length > 0);
  assert.ok(failure("CREATE VIEW v (a,) AS SELECT 1").length > 0);
  const encoded = run(
    Effect.result(views.encode({ _tag: "CreateView", columns: ["a", "b"], name: "v", query: one })),
  );
  assert.ok(Result.isFailure(encoded));
  assert.equal(
    Result.isFailure(
      run(Effect.result(views.encode({ _tag: "CreateView", columns: [], name: "v", query: one }))),
    ),
    true,
  );
});

// ADR 0020 Decision 6.
test("CREATE MATERIALIZED VIEW keeps IF NOT EXISTS and WITH [NO] DATA as written", () => {
  assert.deepEqual(
    roundTrip(
      "create materialized view if not exists s.m (a) as select 1 with no data",
      "CREATE MATERIALIZED VIEW IF NOT EXISTS s.m (a) AS SELECT 1 WITH NO DATA",
    ),
    {
      _tag: "CreateView",
      columns: ["a"],
      ifNotExists: true,
      materialized: true,
      name: "m",
      query: one,
      schema: "s",
      withData: false,
    },
  );
  assert.deepEqual(
    roundTrip("CREATE MATERIALIZED VIEW m AS SELECT 1", "CREATE MATERIALIZED VIEW m AS SELECT 1"),
    { _tag: "CreateView", materialized: true, name: "m", query: one },
  );
  roundTrip(
    "CREATE MATERIALIZED VIEW m AS SELECT 1 UNION SELECT 2 ORDER BY 1 WITH DATA",
    "CREATE MATERIALIZED VIEW m AS SELECT 1 UNION SELECT 2 ORDER BY 1 WITH DATA",
  );
  // pg_dump writes the query parenthesized on its own lines.
  roundTrip(
    "CREATE MATERIALIZED VIEW public.m AS\n SELECT a\n   FROM public.t\n  WITH NO DATA",
    "CREATE MATERIALIZED VIEW public.m AS SELECT a FROM public.t WITH NO DATA",
  );
  assert.match(
    failure("CREATE MATERIALIZED VIEW m (a, b) AS SELECT 1 WITH DATA"),
    /at most 1 view column name/,
  );
  for (const source of [
    "CREATE MATERIALIZED VIEW m",
    "CREATE MATERIALIZED VIEW m AS SELECT 1 WITH",
    "CREATE MATERIALIZED VIEW m AS SELECT 1 WITH NO",
    "CREATE MATERIALIZED VIEW m AS SELECT 1 WITH DATA WITH DATA",
    "CREATE VIEW IF NOT EXISTS v AS SELECT 1",
    "CREATE VIEW v AS SELECT 1 WITH DATA",
    "CREATE MATERIALIZED m AS SELECT 1",
  ]) {
    failure(source);
  }
  // Encoding refuses the materialized-only fields on a plain view.
  for (const value of [
    { _tag: "CreateView", ifNotExists: true, name: "v", query: one },
    { _tag: "CreateView", name: "v", query: one, withData: true },
    { _tag: "CreateView", materialized: false, name: "v", query: one },
  ]) {
    assert.ok(Result.isFailure(run(Effect.result(views.encode(value as never)))));
  }
  // The schema document dispatches MATERIALIZED VIEW to this codec.
  assert.deepEqual(
    run(schemaDocument.decode("CREATE MATERIALIZED VIEW m AS SELECT 1;")).map((s) => s._tag),
    ["CreateView"],
  );
});

test("malformed statements are rejected", () => {
  for (const source of [
    "CREATE VIEW v",
    "CREATE VIEW v AS",
    "CREATE VIEW AS SELECT 1",
    "CREATE VIEW a.b.c AS SELECT 1",
    "CREATE VIEW v AS SELECT 1 SELECT 2",
    "CREATE VIEW v AS (SELECT 1",
    "CREATE VIEW v AS (SELECT 1))",
  ]) {
    failure(source);
  }
});

test("OR REPLACE, TEMP, RECURSIVE, WITH (…) and the check option round-trip canonically", () => {
  assert.deepEqual(
    roundTrip(
      "create or replace global temp recursive view v (a) with (security_barrier, check_option = LOCAL) as select 1 with cascaded check option",
      "CREATE OR REPLACE TEMPORARY RECURSIVE VIEW v (a) WITH (security_barrier, check_option = local) AS SELECT 1 WITH CASCADED CHECK OPTION",
    ),
    {
      _tag: "CreateView",
      checkOption: "CASCADED",
      columns: ["a"],
      name: "v",
      options: [
        { name: "security_barrier" },
        { name: "check_option", value: { _tag: "Word", value: "local" } },
      ],
      orReplace: true,
      query: one,
      recursive: true,
      temporary: true,
    },
  );
  roundTrip("CREATE LOCAL TEMP VIEW v AS SELECT 1", "CREATE TEMPORARY VIEW v AS SELECT 1");
  roundTrip(
    "CREATE VIEW v AS SELECT a FROM t WITH CHECK OPTION",
    "CREATE VIEW v AS SELECT a FROM t WITH CASCADED CHECK OPTION",
  );
  roundTrip(
    "CREATE VIEW v AS SELECT a FROM t WITH LOCAL CHECK OPTION",
    "CREATE VIEW v AS SELECT a FROM t WITH LOCAL CHECK OPTION",
  );
  roundTrip(
    "CREATE VIEW v WITH (toast.x = 1, security_invoker = on) AS SELECT 1",
    "CREATE VIEW v WITH (toast.x = 1, security_invoker = on) AS SELECT 1",
  );
});

test("a recursive view needs a column list, and the forms of a materialized view stay refused", () => {
  failure("CREATE RECURSIVE VIEW v AS SELECT 1");
  failure("CREATE LOCAL VIEW v AS SELECT 1");
  failure("CREATE OR REPLACE MATERIALIZED VIEW v AS SELECT 1");
  failure("CREATE MATERIALIZED VIEW v AS SELECT a FROM t WITH CHECK OPTION");
  for (const value of [
    { _tag: "CreateView", name: "v", query: one, recursive: true },
    { _tag: "CreateView", materialized: true, name: "v", orReplace: true, query: one },
    { _tag: "CreateView", name: "v", query: one, tablespace: "t" },
    { _tag: "CreateView", name: "v", query: one, using: "heap" },
    { _tag: "CreateView", checkOption: "NONE", name: "v", query: one },
    { _tag: "CreateView", name: "v", query: one, temporary: false },
  ]) {
    assert.ok(Result.isFailure(run(Effect.result(views.encode(value as never)))));
  }
});

test("the USING, WITH and TABLESPACE of a materialized view are read in PostgreSQL's order", () => {
  roundTrip(
    "CREATE MATERIALIZED VIEW v USING heap AS SELECT 1",
    "CREATE MATERIALIZED VIEW v USING heap AS SELECT 1",
  );
  roundTrip(
    "CREATE MATERIALIZED VIEW v (a) WITH (fillfactor = 70) AS SELECT 1",
    "CREATE MATERIALIZED VIEW v (a) WITH (fillfactor = 70) AS SELECT 1",
  );
  roundTrip(
    "create materialized view if not exists v using heap with (fillfactor = 70) tablespace t as select 1 with no data",
    "CREATE MATERIALIZED VIEW IF NOT EXISTS v USING heap WITH (fillfactor = 70) TABLESPACE t AS SELECT 1 WITH NO DATA",
  );
  failure("CREATE MATERIALIZED VIEW v TABLESPACE t USING heap AS SELECT 1");
  failure("CREATE VIEW v USING heap AS SELECT 1");
  failure("CREATE VIEW v TABLESPACE t AS SELECT 1");
  roundTrip(
    "CREATE VIEW v AS WITH x AS (SELECT 1 AS a) SELECT a FROM x",
    "CREATE VIEW v AS WITH x AS (SELECT 1 AS a) SELECT a FROM x",
  );
  roundTrip(
    "CREATE MATERIALIZED VIEW v AS WITH x (a) AS (SELECT 1) SELECT a FROM x WITH NO DATA",
    "CREATE MATERIALIZED VIEW v AS WITH x (a) AS (SELECT 1) SELECT a FROM x WITH NO DATA",
  );
});

test("the schema document dispatches CREATE VIEW by key word and _tag", () => {
  const statements = run(
    schemaDocument.decode("CREATE TABLE t (a integer); create view v as select a from t;"),
  );
  assert.deepEqual(
    statements.map((statement) => statement._tag),
    ["CreateTable", "CreateView"],
  );
  assert.match(run(schemaDocument.encode(statements)), /\nCREATE VIEW v AS SELECT a FROM t;$/);
  assert.equal(grammar.statements.VIEW.codec, grammar.createView);
  assert.deepEqual(grammar.statements.VIEW.tags, { CreateView: true });
});

test("CREATE VIEW wraps its name in a QualifiedName node", () => {
  const nameOf = (source: string) =>
    run(views.decodeWithSourceMap(source)).sourceMap[0]?.children[0];
  assert.deepEqual(nameOf("CREATE VIEW s.v AS SELECT 1"), {
    children: [
      { children: [], end: 13, kind: "Identifier", start: 12 },
      { children: [], end: 15, kind: "Identifier", start: 14 },
    ],
    end: 15,
    kind: "QualifiedName",
    start: 12,
  });
  assert.deepEqual(nameOf("CREATE VIEW v (a) AS SELECT 1"), {
    children: [{ children: [], end: 13, kind: "Identifier", start: 12 }],
    end: 13,
    kind: "QualifiedName",
    start: 12,
  });
});
