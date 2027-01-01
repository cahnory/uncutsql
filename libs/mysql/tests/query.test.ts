import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, make, read } from "@uncutsql/codec";
import type { Codec, SourceNode } from "@uncutsql/codec";

import type { MysqlNames } from "../src/codecs/lexical.ts";
import { tableReferenceRule } from "../src/codecs/query/from.ts";
import { mysqlSyntax } from "../src/codecs/syntax.ts";
import { query } from "../src/index.ts";
import type { Query } from "../src/index.ts";
import { mysqlLexicon, mysqlNames, mysqlTokens, mysqlTrivia, trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const queries = document(query, trivia);

const roundTrip = (source: string, expected: string): Query => {
  const value = run(queries.decode(source));
  const rendered = run(queries.encode(value));
  assert.equal(rendered, expected, source);
  assert.deepEqual(run(queries.decode(rendered)), value, source);
  assert.equal(run(queries.encode(JSON.parse(JSON.stringify(value)))), rendered, source);
  return value;
};

const failure = (source: string): string => {
  const result = run(Effect.result(queries.decode(source)));
  assert.ok(Result.isFailure(result), `${source} is accepted`);
  return String(result.failure);
};

const refusal = (value: unknown): string => {
  const result = run(Effect.result(queries.encode(value as Query)));
  assert.ok(Result.isFailure(result), "encoded");
  return String(result.failure);
};

const column = (name: string, table?: string) => ({
  _tag: "ColumnReference" as const,
  column: name,
  ...(table === undefined ? {} : { table }),
});

test("SELECT [ALL | DISTINCT] with *, table.* and expr [[AS] alias]", () => {
  assert.deepEqual(
    roundTrip(
      "select all *, t.*, a, b x, c + 1 as `y z` from t",
      "SELECT *, t.*, a, b AS x, c + 1 AS `y z` FROM t",
    ),
    {
      _tag: "Query",
      body: {
        _tag: "SelectCore",
        columns: [
          { _tag: "AllColumns" },
          { _tag: "AllColumns", table: "t" },
          { _tag: "ExpressionColumn", expression: column("a") },
          { _tag: "ExpressionColumn", alias: "x", expression: column("b") },
          {
            _tag: "ExpressionColumn",
            alias: "y z",
            expression: {
              _tag: "BinaryExpression",
              left: column("c"),
              operator: "+",
              right: { _tag: "NumericLiteral", value: "1" },
            },
          },
        ],
        distinct: false,
        from: { _tag: "TableReference", table: "t" },
      },
    } as unknown as Query,
  );
  roundTrip("SELECT DISTINCT a FROM t", "SELECT DISTINCT a FROM t");
  roundTrip("SELECT 1 AS x", "SELECT 1 AS x");
  roundTrip(
    "SELECT count(*) AS n, count(DISTINCT a) AS d FROM t",
    "SELECT count(*) AS n, count(DISTINCT a) AS d FROM t",
  );
});

test("FROM [db.]table [[AS] alias] with joins, read left associatively", () => {
  const value = roundTrip(
    "SELECT a FROM db.t AS x INNER JOIN u y ON x.a = y.a left outer join v using (a, b) RIGHT JOIN w ON 1 CROSS JOIN z",
    "SELECT a FROM db.t AS x JOIN u AS y ON x.a = y.a LEFT JOIN v USING (a, b) RIGHT JOIN w ON 1 CROSS JOIN z",
  );
  const from = (value.body as { readonly from: unknown }).from as {
    readonly kind: string;
    readonly left: { readonly kind: string; readonly left: { readonly kind: string } };
    readonly on?: unknown;
  };
  assert.equal(from.kind, "CROSS");
  assert.equal(from.on, undefined);
  assert.equal(from.left.kind, "RIGHT");
  assert.equal(from.left.left.kind, "LEFT");
  roundTrip(
    "SELECT a FROM t CROSS JOIN u ON t.a = u.a",
    "SELECT a FROM t CROSS JOIN u ON t.a = u.a",
  );
  roundTrip("SELECT a FROM t JOIN u", "SELECT a FROM t JOIN u");
});

test("WHERE, GROUP BY and HAVING", () => {
  const value = roundTrip(
    "SELECT a, count(*) AS n FROM t WHERE b > 0 GROUP BY a, b + 1 HAVING count(*) > 1",
    "SELECT a, count(*) AS n FROM t WHERE b > 0 GROUP BY a, b + 1 HAVING count(*) > 1",
  );
  const core = value.body as { readonly groupBy?: readonly unknown[] };
  assert.equal(core.groupBy?.length, 2);
});

test("UNION | INTERSECT | EXCEPT [ALL | DISTINCT], INTERSECT binding tighter", () => {
  const value = roundTrip(
    "SELECT a FROM t UNION DISTINCT SELECT b FROM u INTERSECT ALL SELECT c FROM v EXCEPT SELECT d FROM w",
    "SELECT a FROM t UNION SELECT b FROM u INTERSECT ALL SELECT c FROM v EXCEPT SELECT d FROM w",
  );
  const body = value.body as {
    readonly left: {
      readonly operator: string;
      readonly right: { readonly all: boolean; readonly operator: string };
    };
    readonly operator: string;
  };
  assert.equal(body.operator, "EXCEPT");
  assert.equal(body.left.operator, "UNION");
  assert.deepEqual([body.left.right.operator, body.left.right.all], ["INTERSECT", true]);
  // A compound operand that needs parentheses cannot be written.
  const core = (body.left as unknown as { readonly left: unknown }).left;
  assert.match(
    refusal({
      _tag: "Query",
      body: {
        _tag: "CompoundSelect",
        all: false,
        left: core,
        operator: "INTERSECT",
        right: { _tag: "CompoundSelect", all: false, left: core, operator: "UNION", right: core },
      },
    }),
    /needs parentheses/,
  );
});

test("ORDER BY expr [ASC | DESC]; LIMIT n [OFFSET m], and LIMIT m, n as LIMIT n OFFSET m", () => {
  const value = roundTrip(
    "SELECT a FROM t ORDER BY a DESC, b asc, c LIMIT 10",
    "SELECT a FROM t ORDER BY a DESC, b ASC, c LIMIT 10",
  );
  assert.deepEqual(
    value.orderBy?.map((term) => term.order),
    ["DESC", "ASC", undefined],
  );
  const comma = roundTrip("SELECT a FROM t LIMIT 5, 10", "SELECT a FROM t LIMIT 10 OFFSET 5");
  const offset = roundTrip(
    "SELECT a FROM t LIMIT 10 OFFSET 5",
    "SELECT a FROM t LIMIT 10 OFFSET 5",
  );
  assert.deepEqual(comma, offset);
  assert.deepEqual([comma.limit, comma.offset], ["10", "5"]);
  assert.match(failure("SELECT a FROM t OFFSET 5"), /end of input|OFFSET/);
  assert.match(failure("SELECT a FROM t LIMIT -1"), /an integer/);
  assert.match(
    refusal({ ...offset, limit: undefined, offset: "5" } as unknown as Query),
    /OFFSET is not supported without LIMIT/,
  );
});

test("out-of-scope query forms are committed errors naming them", () => {
  for (const [source, what] of [
    ["WITH x AS (SELECT a FROM t) SELECT a FROM x", "WITH"],
    ["SELECT a FROM (SELECT a FROM t) AS d", "a derived table"],
    ["SELECT a FROM (t JOIN u ON 1)", "a parenthesized join"],
    ["SELECT a FROM LATERAL (SELECT 1 AS a) AS d", "LATERAL"],
    ["SELECT a FROM t NATURAL JOIN u", "NATURAL JOIN"],
    ["SELECT a FROM t STRAIGHT_JOIN u", "STRAIGHT_JOIN"],
    ["SELECT STRAIGHT_JOIN a FROM t", "STRAIGHT_JOIN"],
    ["SELECT a FROM t GROUP BY a WITH ROLLUP", "WITH ROLLUP"],
    ["SELECT a FROM t WINDOW w AS (ORDER BY a)", "WINDOW"],
    ["VALUES ROW(1, 2)", "a VALUES statement"],
    ["TABLE t", "a TABLE statement"],
    ["SELECT a INTO @x FROM t", "SELECT … INTO"],
    ["SELECT a FROM t INTO @x", "SELECT … INTO"],
    ["SELECT a FROM t FOR UPDATE", "a locking clause"],
    ["SELECT a FROM t LOCK IN SHARE MODE", "a locking clause"],
    ["SELECT a FROM t USE INDEX (i)", "an index hint"],
    ["SELECT a FROM t FORCE INDEX (i)", "an index hint"],
    ["SELECT a FROM t AS x IGNORE KEY (i)", "an index hint"],
    ["SELECT SQL_NO_CACHE a FROM t", "SQL_NO_CACHE"],
    ["SELECT DISTINCT SQL_CALC_FOUND_ROWS a FROM t", "SQL_CALC_FOUND_ROWS"],
    ["SELECT SQL_SMALL_RESULT a FROM t", "SQL_SMALL_RESULT"],
    ["SELECT SQL_BIG_RESULT a FROM t", "SQL_BIG_RESULT"],
    ["SELECT SQL_BUFFER_RESULT a FROM t", "SQL_BUFFER_RESULT"],
    ["SELECT HIGH_PRIORITY a FROM t", "HIGH_PRIORITY"],
    ["SELECT DISTINCTROW a FROM t", "DISTINCTROW"],
    ["SELECT a FROM t UNION (SELECT b FROM u)", "a parenthesized query operand"],
    ["(SELECT a FROM t)", "a parenthesized query operand"],
    ["SELECT a FROM t, u", "a comma-separated FROM list"],
    ["SELECT a FROM t JOIN u JOIN v ON 1", "a join after a JOIN without ON or USING"],
    ["SELECT 1 AS a FROM DUAL", "FROM DUAL"],
    ["SELECT a FROM t PARTITION (p0)", "PARTITION selection"],
    ["SELECT a 'x' FROM t", "a string alias"],
    ["SELECT a AS 'x' FROM t", "a string alias"],
    ["SELECT db.t.* FROM db.t", "db.table.*"],
    ["SELECT a + 1 FROM t", "an expression column without AS alias"],
    ["SELECT a FROM t WHERE a IN (SELECT b FROM u)", "subquer"],
  ] as const) {
    const message = failure(source);
    assert.ok(message.includes(what), `${source}: ${message}`);
    assert.match(message, /not supported/, source);
  }
  assert.match(failure("SELECT a FROM t LEFT JOIN u"), /ON or USING/);
  assert.match(failure("SELECT"), /result column/);
});

test("the encoder refuses join and column shapes it cannot write", () => {
  const core = (
    from: unknown,
    columns: unknown = [{ _tag: "ExpressionColumn", expression: column("a") }],
  ) => ({
    _tag: "Query",
    body: { _tag: "SelectCore", columns, distinct: false, from },
  });
  const t = { _tag: "TableReference", table: "t" };
  const u = { _tag: "TableReference", table: "u" };
  assert.match(
    refusal(core({ _tag: "Join", kind: "LEFT", left: t, right: u })),
    /needs ON or USING/,
  );
  assert.match(
    refusal(
      core({
        _tag: "Join",
        kind: "INNER",
        left: { _tag: "Join", kind: "CROSS", left: t, right: u },
        on: column("a"),
        right: t,
      }),
    ),
    /must be the last join/,
  );
  assert.match(
    refusal(
      core(t, [{ _tag: "ExpressionColumn", expression: { _tag: "NumericLiteral", value: "1" } }]),
    ),
    /needs an alias/,
  );
});

/** A codec that reads like `codec` but emits no source node, as a custom name codec may. */
const noNodes = <A, E, R>(codec: Codec<A, E, R>): Codec<A, E, R> =>
  make({
    decode: (cursor) =>
      Effect.map(codec.decode(cursor), (result) => read(result.value, result.next)),
    encode: codec.encode,
    ...(codec.refuse === undefined ? {} : { refuse: codec.refuse }),
  });

test("FROM wraps [db.]table as QualifiedName even when the name codec emits no node", () => {
  const tokens = mysqlTokens(mysqlTrivia);
  const syntax = mysqlSyntax(tokens);
  const names = mysqlNames(mysqlLexicon, tokens);
  // A custom name record whose codecs read the same text but push no source node: the wrap
  // cannot take its start from a node the identifier read pushed.
  const bare: MysqlNames = {
    ...names,
    identifier: noNodes(names.identifier),
    memberIdentifier: noNodes(names.memberIdentifier),
  };
  const table = document(tableReferenceRule(bare, syntax));
  for (const [source, value, name, encoded] of [
    [
      "  db.t AS x",
      { _tag: "TableReference", alias: "x", database: "db", table: "t" },
      "db.t",
      "db.t AS x",
    ],
    ["t y", { _tag: "TableReference", alias: "y", table: "t" }, "t", "t AS y"],
  ] as const) {
    const parsed = Effect.runSync(table.decodeWithSourceMap(source));
    assert.deepEqual(parsed.value, value, source);
    assert.equal(parsed.sourceMap.length, 1, source);
    const reference = parsed.sourceMap[0]!;
    assert.equal(reference.kind, "TableReference", source);
    // The alias read emitted no node either, so the wrap is the only child.
    assert.deepEqual(
      reference.children.map((node) => node.kind),
      ["QualifiedName"],
      source,
    );
    const qualified = reference.children[0]!;
    // The wrap spans the name tokens exactly, starting at the first token after the trivia.
    assert.equal(qualified.start, source.indexOf(name), source);
    assert.equal(source.slice(qualified.start, qualified.end), name, source);
    assert.deepEqual(qualified.children, [], source);
    assert.equal(Effect.runSync(table.encode(parsed.value)), encoded, source);
  }
});

test("FROM wraps [db.]table as QualifiedName over the name tokens, excluding the alias", () => {
  const tokens = mysqlTokens(mysqlTrivia);
  const table = document(tableReferenceRule(mysqlNames(mysqlLexicon, tokens), mysqlSyntax(tokens)));
  for (const [source, value, children] of [
    [
      "  db.t AS x",
      { _tag: "TableReference", alias: "x", database: "db", table: "t" },
      [
        ["QualifiedName", "db.t"],
        ["Identifier", "x"],
      ],
    ],
    [
      "t y",
      { _tag: "TableReference", alias: "y", table: "t" },
      [
        ["QualifiedName", "t"],
        ["Identifier", "y"],
      ],
    ],
    [
      "db.`select`",
      { _tag: "TableReference", database: "db", table: "select" },
      [["QualifiedName", "db.`select`"]],
    ],
  ] as const) {
    const parsed = Effect.runSync(table.decodeWithSourceMap(source));
    assert.deepEqual(parsed.value, value, source);
    const reference = parsed.sourceMap[0]!;
    assert.equal(reference.kind, "TableReference", source);
    assert.deepEqual(
      reference.children.map((node) => [node.kind, source.slice(node.start, node.end)]),
      children,
      source,
    );
    // The QualifiedName starts at the name's first token, after any leading trivia, and its
    // children are the one or two Identifier nodes of the name parts.
    const qualified = reference.children[0]!;
    assert.equal(qualified.start, source.indexOf(children[0]![1]), source);
    assert.deepEqual(
      qualified.children.map((node) => node.kind),
      children[0]![1].split(".").map(() => "Identifier"),
      source,
    );
    // The alias, when present, stays outside the QualifiedName span.
    if (reference.children.length > 1) {
      assert.equal(source[qualified.end], " ", source);
    }
  }
});

test("the query FROM keeps the QualifiedName spans on the name tokens", () => {
  const source = "SELECT a FROM db.t1 AS x JOIN t2 y ON x.a = y.a";
  const parsed = Effect.runSync(queries.decodeWithSourceMap(source));
  const all: SourceNode[] = [];
  const visit = (node: SourceNode): void => {
    all.push(node);
    node.children.forEach(visit);
  };
  parsed.sourceMap.forEach(visit);
  const tables = all.filter((node) => node.kind === "TableReference");
  assert.equal(tables.length, 2);
  assert.deepEqual(
    tables[0]!.children.map((node) => [node.kind, source.slice(node.start, node.end)]),
    [
      ["QualifiedName", "db.t1"],
      ["Identifier", "x"],
    ],
  );
  assert.deepEqual(
    tables[1]!.children.map((node) => [node.kind, source.slice(node.start, node.end)]),
    [
      ["QualifiedName", "t2"],
      ["Identifier", "y"],
    ],
  );
  // The alias is outside the QualifiedName span.
  assert.equal(source[tables[0]!.children[0]!.end], " ");
});
