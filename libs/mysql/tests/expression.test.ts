import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, ParseError } from "@uncutsql/codec";

import { precedence } from "../src/codecs/expression/precedence.ts";
import { expression } from "../src/index.ts";
import type { Expression } from "../src/index.ts";

const codec = document(expression);

const decodeResult = (source: string) => Effect.runSync(Effect.result(codec.decode(source)));

const decode = (source: string): Expression => {
  const result = decodeResult(source);
  assert.ok(
    Result.isSuccess(result),
    `${source}: ${String(Result.isFailure(result) && result.failure)}`,
  );
  return result.success;
};

const encode = (value: Expression): string => Effect.runSync(codec.encode(value));

const encodeFails = (value: unknown): boolean =>
  Result.isFailure(Effect.runSync(Effect.result(codec.encode(value as Expression))));

/** Asserts that `source` formats to `canonical`, which reparses to the same AST. */
const roundTrips = (source: string, canonical = source) => {
  const ast = decode(source);
  assert.equal(encode(ast), canonical, source);
  assert.deepEqual(decode(canonical), ast, canonical);
};

/** Asserts a committed parse error whose expected text contains `message`. */
const rejects = (source: string, message: string) => {
  const result = decodeResult(source);
  assert.ok(Result.isFailure(result), `${source} should fail`);
  const error = result.failure;
  assert.ok(error instanceof ParseError);
  assert.equal(error.committed, true, `${source} should be committed`);
  assert.ok(
    error.expected.some((text) => text.includes(message)),
    `${source}: ${error.expected.join(" | ")}`,
  );
};

/** A fully parenthesized prefix form of an AST, to read groupings at a glance. */
const tree = (node: Expression): string => {
  const neg = (negated: boolean) => (negated ? "NOT " : "");
  switch (node._tag) {
    case "ColumnReference":
      return [node.database, node.table, node.column]
        .filter((part) => part !== undefined)
        .join(".");
    case "NumericLiteral":
      return node.value;
    case "StringLiteral":
      return `'${node.value}'`;
    case "BooleanLiteral":
      return node.value ? "TRUE" : "FALSE";
    case "NullLiteral":
      return "NULL";
    case "BinaryExpression":
    case "LogicalExpression":
      return `(${node.operator} ${tree(node.left)} ${tree(node.right)})`;
    case "NotExpression":
      return `(NOT ${tree(node.operand)})`;
    case "UnaryExpression":
      return `(${node.operator} ${tree(node.operand)})`;
    case "IsExpression":
      return `(IS ${neg(node.negated)}${node.test} ${tree(node.expression)})`;
    case "InExpression":
      return `(${neg(node.negated)}IN ${tree(node.expression)} ${node.list.map(tree).join(" ")})`;
    case "LikeExpression":
      return `(${neg(node.negated)}LIKE ${tree(node.expression)} ${tree(node.pattern)}${node.escape === undefined ? "" : ` ${tree(node.escape)}`})`;
    case "BetweenExpression":
      return `(${neg(node.negated)}BETWEEN ${tree(node.expression)} ${tree(node.low)} ${tree(node.high)})`;
    case "CollateExpression":
      return `(COLLATE ${tree(node.expression)} ${node.collation})`;
    default:
      return node._tag;
  }
};

const groups = (cases: ReadonlyArray<readonly [string, string]>) => {
  for (const [source, expected] of cases) {
    assert.equal(tree(decode(source)), expected, source);
  }
};

test("the precedence table carries the manual's levels, including out-of-scope ones", () => {
  assert.ok(Object.isFrozen(precedence));
  // By level, from tightest to loosest.
  assert.deepEqual(
    Object.entries(precedence).sort(([, a], [, b]) => a - b),
    [
      ["primary", 0],
      ["interval", 1],
      ["collate", 2],
      ["bang", 3],
      ["unary", 4],
      ["bitXor", 5],
      ["multiplicative", 6],
      ["additive", 7],
      ["shift", 8],
      ["bitAnd", 9],
      ["bitOr", 10],
      ["comparison", 11],
      ["between", 12],
      ["not", 13],
      ["and", 14],
      ["xor", 15],
      ["or", 16],
    ],
  );
});

test("arithmetic, COLLATE and unary operators group by level", () => {
  groups([
    ["1 + 2 * 3", "(+ 1 (* 2 3))"],
    ["1 * 2 + 3", "(+ (* 1 2) 3)"],
    ["a - b - c", "(- (- a b) c)"],
    ["a / b DIV c MOD d % e", "(% (% (DIV (/ a b) c) d) e)"],
    ["-a * b", "(* (- a) b)"],
    ["-a COLLATE utf8mb4_bin", "(- (COLLATE a utf8mb4_bin))"],
    ["a COLLATE x + b", "(+ (COLLATE a x) b)"],
    ["a + b = c * d", "(= (+ a b) (* c d))"],
    ["a != b", "(<> a b)"],
    ["a <=> b", "(<=> a b)"],
  ]);
});

test("IS, LIKE and IN share the comparison level 11", () => {
  groups([
    ["a = b IS NULL", "(IS NULL (= a b))"],
    ["a IS NULL = b", "(= (IS NULL a) b)"],
    ["a = b = c", "(= (= a b) c)"],
    ["a IN (1, 2) = b", "(= (IN a 1 2) b)"],
    ["a LIKE 'x' ESCAPE '!' <> b", "(<> (LIKE a 'x' '!') b)"],
    ["a = b IS NOT TRUE", "(IS NOT TRUE (= a b))"],
    ["a + 1 IN (b)", "(IN (+ a 1) b)"],
    ["a NOT LIKE b COLLATE x", "(NOT LIKE a (COLLATE b x))"],
    ["a IS NOT UNKNOWN AND b", "(AND (IS NOT UNKNOWN a) b)"],
  ]);
});

test("BETWEEN is level 12, NOT 13, AND 14, XOR 15 and OR 16", () => {
  groups([
    ["NOT a BETWEEN b AND c", "(NOT (BETWEEN a b c))"],
    ["NOT a = b", "(NOT (= a b))"],
    ["NOT a AND b", "(AND (NOT a) b)"],
    ["a AND NOT b", "(AND a (NOT b))"],
    ["a XOR b OR c", "(OR (XOR a b) c)"],
    ["a OR b XOR c", "(OR a (XOR b c))"],
    ["a AND b XOR c", "(XOR (AND a b) c)"],
    ["a XOR b AND c", "(XOR a (AND b c))"],
    ["a OR b AND c", "(OR a (AND b c))"],
    ["a BETWEEN 1 AND 2 AND b", "(AND (BETWEEN a 1 2) b)"],
    ["a + 1 NOT BETWEEN b - 1 AND c * 2", "(NOT BETWEEN (+ a 1) (- b 1) (* c 2))"],
    ["a AND b BETWEEN 1 AND 2", "(AND a (BETWEEN b 1 2))"],
  ]);
});

test("operators that MySQL's grammar groups differently from its table need parentheses", () => {
  for (const source of [
    "a = b IN (1)",
    "a = b LIKE c",
    "a = b BETWEEN 1 AND 2",
    "a IN (1) IN (2)",
    "a BETWEEN 1 AND 2 = b",
    "a BETWEEN 1 AND 2 IS NULL",
    "a BETWEEN 1 AND b BETWEEN 2 AND 3",
    "a BETWEEN 1 AND b LIKE c",
    "a LIKE b + c",
    "a IS TRUE = 1",
    "a IS FALSE IS NULL",
  ]) {
    rejects(source, "parentheses");
  }
});

test("encoding parenthesizes by comparing levels", () => {
  for (const [source, canonical] of [
    ["(a + b) * c", "(a + b) * c"],
    ["a - (b - c)", "a - (b - c)"],
    ["a * (b * c)", "a * (b * c)"],
    ["-(a + b)", "-(a + b)"],
    ["- -a", "- -a"],
    ["-(-a)", "- -a"],
    ["a = b = c", "(a = b) = c"],
    ["a = (b IN (1))", "a = (b IN (1))"],
    ["(a BETWEEN 1 AND 2) = b", "(a BETWEEN 1 AND 2) = b"],
    ["(a = b) BETWEEN 1 AND 2", "(a = b) BETWEEN 1 AND 2"],
    ["NOT (a AND b)", "NOT (a AND b)"],
    ["(NOT a) = b", "(NOT a) = b"],
    ["(a OR b) AND c", "(a OR b) AND c"],
    ["a AND (b OR c)", "a AND (b OR c)"],
    ["(a XOR b) AND c", "(a XOR b) AND c"],
    ["a XOR (b XOR c)", "a XOR (b XOR c)"],
    ["CASE WHEN a THEN 1 END + 1", "(CASE WHEN a THEN 1 END) + 1"],
    ["(-a) COLLATE x", "(-a) COLLATE x"],
    ["a LIKE (b + c)", "a LIKE (b + c)"],
    ["(a IS TRUE) = 1", "(a IS TRUE) = 1"],
    ["((a))", "a"],
    ["a = b IS NULL", "(a = b) IS NULL"],
    ["NOT a BETWEEN b AND c", "NOT a BETWEEN b AND c"],
    ["a MOD b", "a % b"],
    ["a != b", "a <> b"],
  ] as const) {
    roundTrips(source, canonical);
  }
});

test("literals and typed literals", () => {
  roundTrips("1.5e3");
  roundTrips("'it''s'");
  roundTrips("true", "TRUE");
  roundTrips("False", "FALSE");
  roundTrips("null", "NULL");
  roundTrips("-1");
  roundTrips("DATE '2026-01-01'");
  roundTrips("time '10:00'", "TIME '10:00'");
  roundTrips("TIMESTAMP '2026-01-01 10:00:00'");
  assert.deepEqual(decode("date"), { _tag: "ColumnReference", column: "date" });
  assert.deepEqual(decode("timestamp '2026-01-01'"), {
    _tag: "TypedLiteral",
    type: "TIMESTAMP",
    value: "2026-01-01",
  });
});

test("column references", () => {
  roundTrips("a");
  roundTrips("t.a");
  roundTrips("db.t.a");
  roundTrips("t . a", "t.a");
  roundTrips("t.select", "t.`select`");
  roundTrips("`select`");
  assert.deepEqual(decode("db.t.a"), {
    _tag: "ColumnReference",
    column: "a",
    database: "db",
    table: "t",
  });
  rejects("a.b.c.d", "at most database.table.column");
  assert.ok(encodeFails({ _tag: "ColumnReference", column: "a", database: "db" }));
});

test("function calls", () => {
  roundTrips("count(*)");
  roundTrips("COUNT(DISTINCT a, b)");
  roundTrips("f()");
  roundTrips("db.f(1, 'x')");
  roundTrips("IF(a > 0, 1, 2)");
  roundTrips("left(s, 2)");
  roundTrips("date(d)");
  roundTrips("`my f`(1)");
  roundTrips("`abs`(1)", "abs(1)");
  roundTrips("concat(a, upper(b)) = 'x'");
  roundTrips("substring(s, 1, 2)");
  roundTrips("trim(s)");
  roundTrips("MOD(a, 2)");
  assert.deepEqual(decode("db.f(DISTINCT a)"), {
    _tag: "FunctionCall",
    arguments: [{ _tag: "ColumnReference", column: "a" }],
    database: "db",
    distinct: true,
    name: "f",
  });
  rejects("f (1)", "( directly after the function name");
  rejects("cast (a AS CHAR)", "( directly after the function name");
  rejects("f(*)", "expression");
  rejects("`date`(d)", "a function name without backticks");
  assert.ok(encodeFails({ _tag: "FunctionCall", arguments: "*", name: "f" }));
  assert.ok(encodeFails({ _tag: "FunctionCall", arguments: [], name: "select" }));
});

test("keyword functions with and without ()", () => {
  for (const name of [
    "CURRENT_DATE",
    "CURRENT_TIME",
    "CURRENT_TIMESTAMP",
    "LOCALTIME",
    "LOCALTIMESTAMP",
    "UTC_DATE",
    "UTC_TIME",
    "UTC_TIMESTAMP",
    "CURRENT_USER",
  ]) {
    roundTrips(name);
    roundTrips(`${name.toLowerCase()}()`, name);
    roundTrips(`${name} ( )`, name);
    assert.deepEqual(decode(`${name}()`), { _tag: "KeywordFunction", name });
  }
  roundTrips("CURRENT_TIMESTAMP(3)");
  roundTrips("utc_time(6)", "UTC_TIME(6)");
  rejects("CURRENT_DATE(3)", '")"');
  rejects("CURRENT_USER(1)", '")"');
});

test("CAST reads the closed cast-type list", () => {
  for (const [type, canonical] of [
    ["BINARY", "BINARY"],
    ["binary(4)", "BINARY(4)"],
    ["CHAR", "CHAR"],
    ["CHAR(10)", "CHAR(10)"],
    ["DATE", "DATE"],
    ["DATETIME", "DATETIME"],
    ["DATETIME(6)", "DATETIME(6)"],
    ["TIME(3)", "TIME(3)"],
    ["DECIMAL", "DECIMAL"],
    ["DECIMAL(10)", "DECIMAL(10)"],
    ["decimal(10,2)", "DECIMAL(10, 2)"],
    ["SIGNED", "SIGNED"],
    ["SIGNED INTEGER", "SIGNED"],
    ["UNSIGNED", "UNSIGNED"],
    ["UNSIGNED INT", "UNSIGNED"],
    ["DOUBLE", "DOUBLE"],
    ["FLOAT", "FLOAT"],
    ["FLOAT(24)", "FLOAT(24)"],
    ["REAL", "REAL"],
    ["JSON", "JSON"],
    ["YEAR", "YEAR"],
  ] as const) {
    roundTrips(`CAST(a AS ${type})`, `CAST(a AS ${canonical})`);
  }
  assert.deepEqual(decode("CAST(a + 1 AS DECIMAL(8, 2))"), {
    _tag: "CastExpression",
    expression: {
      _tag: "BinaryExpression",
      left: { _tag: "ColumnReference", column: "a" },
      operator: "+",
      right: { _tag: "NumericLiteral", value: "1" },
    },
    type: { name: "decimal", precision: 8, scale: 2 },
  });
  for (const type of [
    "INT",
    "VARCHAR(10)",
    "NCHAR",
    "TEXT",
    "DATE(3)",
    "SIGNED(1)",
    "CHAR ARRAY",
  ]) {
    const result = decodeResult(`CAST(a AS ${type})`);
    assert.ok(Result.isFailure(result) && result.failure.committed, type);
  }
  rejects("CAST(a AS INT)", "cast type (");
  assert.ok(
    encodeFails({
      _tag: "CastExpression",
      expression: { _tag: "NullLiteral" },
      type: { fsp: 1, name: "date" },
    }),
  );
  assert.ok(
    encodeFails({
      _tag: "CastExpression",
      expression: { _tag: "NullLiteral" },
      type: { name: "int" },
    }),
  );
});

test("predicates, CASE and COLLATE", () => {
  roundTrips("a IS NOT NULL");
  roundTrips("a is unknown", "a IS UNKNOWN");
  roundTrips("a NOT IN (1, 2, 3)");
  roundTrips("a LIKE 'x%' ESCAPE '!'");
  roundTrips("a NOT LIKE 'x'");
  roundTrips("a NOT BETWEEN 1 AND 10");
  roundTrips("CASE a WHEN 1 THEN 'one' WHEN 2 THEN 'two' ELSE 'many' END");
  roundTrips("case when a > 0 then 1 end", "CASE WHEN a > 0 THEN 1 END");
  roundTrips("a COLLATE utf8mb4_bin");
  roundTrips("a COLLATE 'UTF8MB4_BIN'", "a COLLATE utf8mb4_bin");
  roundTrips("a COLLATE `binary`");
  rejects("a IS 1", "NULL, TRUE, FALSE or UNKNOWN after IS");
  rejects("a IN ()", "expression");
  rejects("CASE END", "WHEN");
});

test("out-of-scope forms are committed errors naming them", () => {
  for (const [source, message] of [
    ["EXISTS (SELECT 1)", "subqueries (EXISTS) are not supported"],
    ["(SELECT 1)", "subqueries are not supported"],
    ["a IN (SELECT b FROM t)", "subqueries are not supported"],
    ["(a, b)", "row constructors are not supported"],
    ["ROW(a, b) = ROW(1, 2)", "row constructors are not supported"],
    ["INTERVAL 1 DAY + d", "INTERVAL expressions are not supported"],
    ["d + INTERVAL 1 DAY", "INTERVAL expressions are not supported"],
    ["DATE_ADD(d, INTERVAL 1 DAY)", "INTERVAL expressions are not supported"],
    ["EXTRACT(YEAR FROM d)", "EXTRACT is not supported"],
    ["TRIM(LEADING 'x' FROM s)", "TRIM(… FROM …) is not supported"],
    ["TRIM('x' FROM s)", "TRIM(… FROM …) is not supported"],
    ["SUBSTRING(s FROM 2)", "SUBSTRING(… FROM …) is not supported"],
    ["POSITION('a' IN s)", "POSITION … IN is not supported"],
    ["CONVERT(s USING utf8mb4)", "CONVERT is not supported"],
    ["CHAR(65 USING utf8mb4)", "CHAR(… USING …) is not supported"],
    ["MATCH (a) AGAINST ('x')", "MATCH … AGAINST is not supported"],
    ["a REGEXP 'x'", "REGEXP and RLIKE are not supported"],
    ["a NOT RLIKE 'x'", "REGEXP and RLIKE are not supported"],
    ["a SOUNDS LIKE b", "SOUNDS LIKE is not supported"],
    ["1 MEMBER OF ('[1]')", "MEMBER OF is not supported"],
    ["BINARY a = b", "the BINARY operator is not supported"],
    ["a->'$.x'", "JSON operator -> is not supported"],
    ["a ->> '$.x'", "JSON operator ->> is not supported"],
    ["ROW_NUMBER() OVER ()", "window functions are not supported"],
    ["SUM(a) OVER (PARTITION BY b)", "window functions are not supported"],
    ["@x + 1", "user (@) and system (@@) variables are not supported"],
    ["a = @@sql_mode", "user (@) and system (@@) variables are not supported"],
    ["a = ?", "parameters (?) are not supported"],
    ["a || b", "logical OR (||) is not supported"],
    ["!a", "logical NOT (!) is not supported"],
    ['a = "x"', "double-quoted text"],
  ] as const) {
    rejects(source, message);
  }
});

test("encoding rejects malformed nodes", () => {
  assert.ok(encodeFails({ _tag: "Unknown" }));
  assert.ok(
    encodeFails({
      _tag: "BinaryExpression",
      left: { _tag: "NullLiteral" },
      operator: "^",
      right: { _tag: "NullLiteral" },
    }),
  );
  assert.ok(encodeFails({ _tag: "CaseExpression", branches: [] }));
  assert.ok(encodeFails({ _tag: "KeywordFunction", fsp: 1, name: "CURRENT_DATE" }));
  assert.ok(
    encodeFails({
      _tag: "IsExpression",
      expression: { _tag: "NullLiteral" },
      negated: false,
      test: "X",
    }),
  );
});
