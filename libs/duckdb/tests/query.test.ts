import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, ParseError } from "@uncutsql/codec";

import { unsupportedMessages } from "../src/codecs/expression/syntax.ts";
import { queryMessages } from "../src/codecs/query/types.ts";
import { query } from "../src/index.ts";
import type { Query } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const codec = document(query, trivia);

const decode = (source: string) => run(Effect.result(codec.decode(source)));

const parse = (source: string): Query => {
  const result = decode(source);
  assert.ok(Result.isSuccess(result), `${source}: ${String(result)}`);
  return result.success as Query;
};

/** parse → format gives `canonical`, which parses back to the same AST. */
const roundTrip = (source: string, canonical = source): void => {
  const value = parse(source);
  assert.equal(run(query.encode(value)), canonical, source);
  assert.deepEqual(parse(canonical), value, canonical);
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, source);
};

/** A committed ParseError naming `message`, at `offset` when given. */
const committed = (source: string, message: string, offset?: number): void => {
  const result = decode(source);
  assert.ok(Result.isFailure(result), `${source} should fail`);
  const error: unknown = result.failure;
  assert.ok(error instanceof ParseError && error.committed, `${source} fails committed`);
  assert.ok(
    error.expected.some((text) => text.includes(message)),
    `${source}: ${JSON.stringify(error.expected)} should name ${message}`,
  );
  if (offset !== undefined) {
    assert.equal(error.offset, offset, `${source} offset`);
  }
};

const encodeFails = (value: unknown): void => {
  assert.ok(Result.isFailure(run(Effect.result(query.encode(value as Query)))), String(value));
};

const ref = (...path: string[]) => ({ _tag: "ColumnReference" as const, path });
const table = (name: string) => ({ _tag: "TableReference" as const, table: name });

test("a SELECT core reads its clauses into the AST", () => {
  assert.deepEqual(
    parse(
      'select distinct a, t.*, b + 1 x, c as "Mixed" from s.t as u where a > 0 group by a, b having count(*) > 1',
    ),
    {
      _tag: "Query",
      body: {
        _tag: "SelectCore",
        columns: [
          { _tag: "ExpressionColumn", expression: ref("a") },
          { _tag: "AllColumns", table: "t" },
          {
            _tag: "ExpressionColumn",
            alias: "x",
            expression: {
              _tag: "BinaryExpression",
              left: ref("b"),
              operator: "+",
              right: { _tag: "NumericLiteral", value: "1" },
            },
          },
          { _tag: "ExpressionColumn", alias: "Mixed", expression: ref("c") },
        ],
        distinct: true,
        from: { _tag: "TableReference", alias: "u", schema: "s", table: "t" },
        groupBy: [ref("a"), ref("b")],
        having: {
          _tag: "BinaryExpression",
          left: { _tag: "FunctionCall", arguments: "*", name: "count" },
          operator: ">",
          right: { _tag: "NumericLiteral", value: "1" },
        },
        where: {
          _tag: "BinaryExpression",
          left: ref("a"),
          operator: ">",
          right: { _tag: "NumericLiteral", value: "0" },
        },
      },
    } satisfies Query,
  );
});

test("queries format canonically and read back", () => {
  roundTrip("SELECT * FROM t");
  roundTrip("select all a from t", "SELECT a FROM t");
  roundTrip("SELECT a x, b AS select FROM t u", 'SELECT a AS x, b AS "select" FROM t AS u');
  roundTrip("SELECT DISTINCT t.*, [1, 2] AS l, {'k': a} AS s FROM main.t");
  roundTrip(
    "SELECT t.a FROM t INNER JOIN u ON t.a = u.a LEFT OUTER JOIN s.w AS w USING (a, b) RIGHT JOIN x ON TRUE FULL OUTER JOIN y USING (a) CROSS JOIN z",
    "SELECT t.a FROM t JOIN u ON t.a = u.a LEFT JOIN s.w AS w USING (a, b) RIGHT JOIN x ON TRUE FULL JOIN y USING (a) CROSS JOIN z",
  );
  roundTrip("SELECT a FROM t ORDER BY a DESC NULLS LAST, b NULLS FIRST, c ASC LIMIT 10 OFFSET 2");
  roundTrip("SELECT a FROM t LIMIT 0");
});

test("joins are left associative and keep their kind", () => {
  const value = parse("SELECT * FROM a JOIN b USING (x) CROSS JOIN c");
  assert.deepEqual(value.body._tag === "SelectCore" ? value.body.from : undefined, {
    _tag: "Join",
    kind: "CROSS",
    left: { _tag: "Join", kind: "INNER", left: table("a"), right: table("b"), using: ["x"] },
    right: table("c"),
  });
});

test("INTERSECT binds tighter than UNION and EXCEPT, which are left associative", () => {
  const value = parse(
    "SELECT a FROM t UNION SELECT a FROM u INTERSECT ALL SELECT a FROM v EXCEPT ALL SELECT a FROM w",
  );
  const core = (name: string) => ({
    _tag: "SelectCore" as const,
    columns: [{ _tag: "ExpressionColumn" as const, expression: ref("a") }],
    distinct: false,
    from: table(name),
  });
  assert.deepEqual(value.body, {
    _tag: "CompoundSelect",
    all: true,
    left: {
      _tag: "CompoundSelect",
      all: false,
      left: core("t"),
      operator: "UNION",
      right: {
        _tag: "CompoundSelect",
        all: true,
        left: core("u"),
        operator: "INTERSECT",
        right: core("v"),
      },
    },
    operator: "EXCEPT",
    right: core("w"),
  });
  roundTrip(
    "SELECT a FROM t UNION SELECT a FROM u INTERSECT ALL SELECT a FROM v EXCEPT ALL SELECT a FROM w",
  );
  roundTrip(
    "SELECT a FROM t UNION DISTINCT SELECT a FROM u ORDER BY a LIMIT 3",
    "SELECT a FROM t UNION SELECT a FROM u ORDER BY a LIMIT 3",
  );
  // A UNION under an INTERSECT needs parentheses, which the subset does not write.
  const union = { ...value.body, operator: "UNION" };
  encodeFails({
    _tag: "Query",
    body: {
      _tag: "CompoundSelect",
      all: false,
      left: core("t"),
      operator: "INTERSECT",
      right: union,
    },
  });
});

test("every out-of-scope query form is a committed error naming it", () => {
  committed("FROM t SELECT a", queryMessages.fromFirst, 0);
  committed("SELECT 1 AS x", queryMessages.noFrom, 13);
  committed("SELECT a WHERE a > 1", queryMessages.noFrom, 9);
  committed("SELECT a FROM t GROUP BY ALL", queryMessages.groupByAll, 25);
  committed("SELECT a FROM t ORDER BY ALL", queryMessages.orderByAll, 25);
  committed("SELECT a FROM t UNION BY NAME SELECT a FROM u", queryMessages.byName, 22);
  committed("SELECT a FROM t UNION ALL BY NAME SELECT a FROM u", queryMessages.byName, 26);
  committed("SELECT * EXCLUDE (b) FROM t", unsupportedMessages.starModifier, 9);
  committed("SELECT t.* REPLACE (1 AS b) FROM t", unsupportedMessages.starModifier, 11);
  committed("SELECT COLUMNS('a') FROM t", unsupportedMessages.columns, 7);
  committed("SELECT a FROM t QUALIFY a = 1", queryMessages.qualify, 16);
  committed("SELECT a FROM t WINDOW w AS (ORDER BY a)", queryMessages.window, 16);
  committed("WITH x AS (SELECT 1) SELECT a FROM x", queryMessages.with, 0);
  committed("SELECT * FROM range(3)", queryMessages.tableFunction, 14);
  committed("SELECT * FROM main.read_csv('x')", queryMessages.tableFunction, 14);
  committed("SELECT * FROM 'file.csv'", queryMessages.filePath, 14);
  committed("SELECT * FROM t PIVOT (count(*) FOR a IN (1))", queryMessages.pivot, 16);
  committed("SELECT * FROM UNPIVOT t ON a INTO NAME k VALUE v", queryMessages.pivot, 14);
  committed("PIVOT t ON a", queryMessages.pivot, 0);
  committed("SELECT t.a FROM t ASOF JOIN u ON t.a >= u.a", queryMessages.asof, 18);
  committed("SELECT t.a FROM t POSITIONAL JOIN u", queryMessages.positional, 18);
  committed("SELECT t.a FROM t SEMI JOIN u ON t.a = u.a", queryMessages.semi, 18);
  committed("SELECT t.a FROM t ANTI JOIN u ON t.a = u.a", queryMessages.anti, 18);
  committed("SELECT t.a FROM t NATURAL JOIN u", queryMessages.natural, 18);
  committed("SELECT t.a FROM t JOIN LATERAL (SELECT 1) x ON TRUE", queryMessages.lateral, 23);
  committed("SELECT t.a FROM t, u", queryMessages.commaJoin, 17);
  committed("SELECT a FROM t USING SAMPLE 10%", queryMessages.sample, 16);
  committed("SELECT a FROM t TABLESAMPLE 10%", queryMessages.sample, 16);
  committed("VALUES (1)", queryMessages.values, 0);
  committed("TABLE t", queryMessages.tableStatement, 0);
  committed("SELECT x.a FROM (SELECT a FROM t) x", queryMessages.derivedTable, 16);
  committed("SELECT a FROM (t JOIN u USING (a))", queryMessages.parenthesizedJoin, 14);
  committed("(SELECT a FROM t) UNION (SELECT a FROM u)", queryMessages.parenthesizedOperand, 0);
  committed("SELECT a FROM t UNION (SELECT a FROM u)", queryMessages.parenthesizedOperand, 22);
  committed("SELECT a FROM t AS x (z)", queryMessages.tableColumnAliases, 21);
  committed("SELECT DISTINCT ON (a) a FROM t", queryMessages.distinctOn, 16);
  committed("SELECT a FROM t OFFSET 1", queryMessages.offsetWithoutLimit, 16);
  committed("SELECT a FROM t LIMIT ALL", queryMessages.rowCount, 22);
  committed("SELECT a FROM t LIMIT 10%", queryMessages.rowCount, 24);
  committed("SELECT a FROM t LIMIT 1.5", queryMessages.rowCount, 22);
  committed("SELECT a FROM t LIMIT 1 + 1", queryMessages.rowCount, 24);
  committed("SELECT a FROM t WHERE a IN (SELECT a FROM u)", unsupportedMessages.subquery);
  committed("SELECT a FROM t WHERE EXISTS (SELECT 1)", unsupportedMessages.exists);
  committed("SELECT row_number() OVER () AS r FROM t", unsupportedMessages.window);
});

test("forms DuckDB rejects fail", () => {
  for (const source of [
    "SELECT t.a FROM t JOIN u",
    "SELECT t.a FROM t LEFT JOIN u",
    "SELECT t.a FROM t CROSS JOIN u ON t.a = u.a",
    "SELECT a FROM t LIMIT 1, 2",
    "SELECT a FROM t ORDER BY a USING <",
    "SELECT FROM t",
    "SELECT a, FROM t",
    "SELECT a FROM",
    "SELECT a FROM t ORDER BY a NULLS",
    "SELECT a FROM a.b.c",
    "SELECT a 'x' FROM t",
  ]) {
    assert.ok(Result.isFailure(decode(source)), source);
  }
});

test("invalid ASTs do not encode", () => {
  const core = {
    _tag: "SelectCore",
    columns: [{ _tag: "AllColumns" }],
    distinct: false,
    from: table("t"),
  };
  const valid = { _tag: "Query", body: core };
  assert.equal(run(query.encode(valid as Query)), "SELECT * FROM t");
  for (const value of [
    { ...valid, _tag: "Select" },
    { ...valid, body: { ...core, columns: [] } },
    { ...valid, body: { ...core, from: undefined } },
    { ...valid, offset: "1" },
    { ...valid, limit: "-1" },
    { ...valid, orderBy: [] },
    { ...valid, orderBy: [{ expression: ref("a"), nulls: "MIDDLE" }] },
    {
      ...valid,
      body: {
        ...core,
        from: { _tag: "Join", kind: "CROSS", left: table("t"), on: ref("a"), right: table("u") },
      },
    },
    {
      ...valid,
      body: { ...core, from: { _tag: "Join", kind: "LEFT", left: table("t"), right: table("u") } },
    },
    {
      ...valid,
      body: {
        ...core,
        from: { _tag: "Join", kind: "NATURAL", left: table("t"), right: table("u") },
      },
    },
    { ...valid, body: { ...core, columns: [{ _tag: "Star" }] } },
  ]) {
    encodeFails(value);
  }
});
