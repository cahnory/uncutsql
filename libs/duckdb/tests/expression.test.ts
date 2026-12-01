import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, ParseError } from "@uncutsql/codec";

import { expression } from "../src/index.ts";
import type { Expression } from "../src/index.ts";

const codec = document(expression);

const decode = (source: string) => Effect.runSync(Effect.result(codec.decode(source)));

const parse = (source: string): Expression => {
  const result = decode(source);
  assert.ok(Result.isSuccess(result), `${source} should decode: ${String(result)}`);
  return result.success;
};

const format = (value: Expression): string => Effect.runSync(codec.encode(value));

/** parse → format gives `canonical`, and canonical parses back to the same AST. */
const roundTrip = (source: string, canonical = source): void => {
  const value = parse(source);
  assert.equal(format(value), canonical, source);
  assert.deepEqual(parse(canonical), value, canonical);
};

/** A committed ParseError whose expected text contains `message`. */
const committed = (source: string, message: string): void => {
  const result = decode(source);
  assert.ok(Result.isFailure(result), `${source} should fail`);
  const error = result.failure;
  assert.ok(error instanceof ParseError, `${source} should fail with a ParseError`);
  assert.equal(error.committed, true, `${source} should fail committed`);
  assert.ok(
    error.expected.some((text) => text.includes(message)),
    `${source}: ${JSON.stringify(error.expected)} should name ${message}`,
  );
};

const ref = (...path: string[]): Expression => ({ _tag: "ColumnReference", path });
const num = (value: string): Expression => ({ _tag: "NumericLiteral", value });

// ---------------------------------------------------------------------------
// Every in-scope form.

test("literals", () => {
  roundTrip("1");
  roundTrip("1.5e3");
  roundTrip(".5");
  roundTrip("'it''s'");
  roundTrip("true", "TRUE");
  roundTrip("FALSE");
  roundTrip("null", "NULL");
  assert.deepEqual(parse("TRUE"), { _tag: "BooleanLiteral", value: true });
});

test("typed literals read the type codec's spelling", () => {
  roundTrip("date '2026-01-01'", "DATE '2026-01-01'");
  roundTrip("TIME '10:00'");
  roundTrip("TIMESTAMP '2026-01-01 10:00'");
  roundTrip("timestamptz '2026-01-01 10:00+00'", "TIMESTAMP WITH TIME ZONE '2026-01-01 10:00+00'");
  roundTrip("TIMESTAMP WITH TIME ZONE 'x'");
  assert.deepEqual(parse("TIMESTAMPTZ 'x'"), {
    _tag: "TypedLiteral",
    type: { name: "timestamptz" },
    value: "x",
  });
  // Without a string the word is a column or a call.
  assert.deepEqual(parse("date"), ref("date"));
  roundTrip("date(x)");
  roundTrip("timestamp[1]", '"timestamp"[1]');
  committed("TIME WITH TIME ZONE '10:00'", "TIME WITH TIME ZONE is not supported");
  committed("TIMESTAMP WITHOUT TIME ZONE 'x'", "WITHOUT TIME ZONE is not supported");
});

test("nested constructors", () => {
  roundTrip("[1, 2, [3]]");
  roundTrip("[]");
  roundTrip("{'a': 1, 'B': [2]}");
  roundTrip("{'a':{'b':NULL}}", "{'a': {'b': NULL}}");
  roundTrip("map {'k': 1, 'l': 2}", "MAP {'k': 1, 'l': 2}");
  roundTrip("MAP {}");
  roundTrip("MAP {[1]: {'a': 1}}");
  assert.deepEqual(parse("{'a': 1}"), {
    _tag: "StructConstructor",
    entries: [{ key: "a", value: num("1") }],
  });
  committed("{'a': 1, 'A': 2}", "distinct struct keys ('A' repeats");
  committed("{a: 1}", "struct keys are string literals");
  committed("{}", "the empty struct {} is not supported");
});

test("references are uninterpreted paths, and subscripts chain", () => {
  assert.deepEqual(parse('a.B."c d"'), ref("a", "B", "c d"));
  roundTrip("t.s.f.g");
  roundTrip('"select"');
  roundTrip("a.select", 'a."select"');
  roundTrip("a[1][i + 1]");
  roundTrip("a.b[1]");
  roundTrip("[1, 2][1]");
  roundTrip("{'a': 1}['a']");
  assert.deepEqual(parse("a[1]"), {
    _tag: "SubscriptExpression",
    expression: ref("a"),
    index: num("1"),
  });
  // A one-part reference named like a keyword function is written quoted.
  assert.deepEqual(parse('"current_date"'), ref("current_date"));
  roundTrip('"current_date"');
  roundTrip("current_date.x");
});

test("calls and keyword functions", () => {
  roundTrip("count(*)");
  roundTrip("COUNT(*)");
  roundTrip("count(DISTINCT a)");
  roundTrip("count(distinct a, b)", "count(DISTINCT a, b)");
  roundTrip("f()");
  roundTrip("coalesce(a, 1)");
  roundTrip("left(s, 2)");
  roundTrip('"my f"(1)');
  roundTrip("list_value(1, 2)");
  roundTrip("map([1], [2])");
  roundTrip("current_date", "CURRENT_DATE");
  for (const name of ["CURRENT_TIME", "CURRENT_TIMESTAMP", "LOCALTIME", "LOCALTIMESTAMP"]) {
    assert.deepEqual(parse(name.toLowerCase()), { _tag: "KeywordFunction", name });
  }
  assert.deepEqual(parse("current_date()"), {
    _tag: "FunctionCall",
    arguments: [],
    name: "current_date",
  });
  assert.deepEqual(parse("count(*)"), { _tag: "FunctionCall", arguments: "*", name: "count" });
  committed('"coalesce"(1, 2)', "a function name without quotes");
  assert.ok(Result.isFailure(decode("f(*)")));
});

test("CAST and :: over the type codec, nested types included", () => {
  roundTrip("CAST(a AS int)", "CAST(a AS INTEGER)");
  roundTrip("a::text", "a::VARCHAR");
  roundTrip("a::STRUCT(x INTEGER[], y MAP(VARCHAR, DECIMAL(10,2)))");
  roundTrip("a::INTEGER::VARCHAR");
  roundTrip("'[1]'::INTEGER[3][]");
  roundTrip("x::TIMESTAMP WITH TIME ZONE");
  assert.deepEqual(parse("a::int"), {
    _tag: "CastExpression",
    expression: ref("a"),
    syntax: "::",
    type: { name: "integer" },
  });
  assert.deepEqual(parse("CAST(a AS int)"), {
    _tag: "CastExpression",
    expression: ref("a"),
    syntax: "CAST",
    type: { name: "integer" },
  });
  committed("a::VARCHAR(10)", "DuckDB ignores VARCHAR lengths");
  committed("CAST(a AS JSON)", "JSON is not supported");
});

test("operators", () => {
  roundTrip("-a");
  roundTrip("+a");
  roundTrip("- -1");
  roundTrip("-(-1)", "- -1");
  roundTrip("a * b / c // d % e");
  roundTrip("a + b - c");
  roundTrip("a - -1");
  roundTrip("'a' || 'b' || c");
  roundTrip("a == b", "a = b");
  roundTrip("a != b", "a <> b");
  for (const operator of ["=", "<>", "<", "<=", ">", ">="]) {
    roundTrip(`a ${operator} b`);
  }
  roundTrip("not a and b or c", "NOT a AND b OR c");
  roundTrip("NOT NOT a");
});

test("predicates", () => {
  roundTrip("a is null", "a IS NULL");
  roundTrip("a IS NOT NULL");
  roundTrip("a IS DISTINCT FROM b");
  roundTrip("a is not distinct from b", "a IS NOT DISTINCT FROM b");
  roundTrip("a IN (1, 2)");
  roundTrip("a NOT IN (1)");
  roundTrip("a LIKE 'x%'");
  roundTrip("a NOT LIKE 'x!%' ESCAPE '!'");
  roundTrip("a ilike 'X'", "a ILIKE 'X'");
  roundTrip("a NOT ILIKE b || '%'");
  roundTrip("a BETWEEN 1 AND 2");
  roundTrip("a NOT BETWEEN b + 1 AND c || d");
  assert.deepEqual(parse("a NOT ILIKE 'x'"), {
    _tag: "LikeExpression",
    expression: ref("a"),
    negated: true,
    operator: "ILIKE",
    pattern: { _tag: "StringLiteral", value: "x" },
  });
  committed("a IS TRUE", "NULL or DISTINCT FROM after IS");
});

test("CASE and parentheses", () => {
  roundTrip("CASE WHEN a THEN 1 WHEN b THEN 2 ELSE 3 END");
  roundTrip("case a when 1 then 'x' end", "CASE a WHEN 1 THEN 'x' END");
  roundTrip("((a))", "a");
  roundTrip("CASE WHEN a THEN 1 END + 1");
});

// ---------------------------------------------------------------------------
// Precedence: grouping on decode, and parentheses on encode only where the table needs them.

test("decoding groups by the table", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["[1, 2][1]::VARCHAR", "([1, 2][1])::VARCHAR"],
    ["-128::TINYINT", "-(128::TINYINT)"],
    ["-a * b", "(-a) * b"],
    ["a + b * c", "a + (b * c)"],
    ["a || b + c", "a || (b + c)"],
    ["a || b LIKE c", "(a || b) LIKE c"],
    ["a LIKE b = c", "(a LIKE b) = c"],
    ["a = b IS NULL", "(a = b) IS NULL"],
    ["a = b IS DISTINCT FROM c", "(a = b) IS DISTINCT FROM c"],
    ["a IS DISTINCT FROM b = c", "a IS DISTINCT FROM (b = c)"],
    ["NOT a IS NULL", "NOT (a IS NULL)"],
    ["NOT a AND b", "(NOT a) AND b"],
    ["a OR b AND c", "a OR (b AND c)"],
    ["a - b - c", "(a - b) - c"],
    ["a = NOT b", "a = (NOT b)"],
    ["a = NOT b = c", "a = (NOT (b = c))"],
    ["a IN (1) IN (TRUE)", "(a IN (1)) IN (TRUE)"],
    ["a IN (1) LIKE b", "(a IN (1)) LIKE b"],
    ["a IN (1) BETWEEN b AND c", "(a IN (1)) BETWEEN b AND c"],
    ["a IS NULL IS NULL", "(a IS NULL) IS NULL"],
    ["a IS NULL IS DISTINCT FROM b", "(a IS NULL) IS DISTINCT FROM b"],
    ["a IS DISTINCT FROM b IS NULL", "(a IS DISTINCT FROM b) IS NULL"],
    ["a BETWEEN b || c AND d = e", "(a BETWEEN (b || c) AND d) = e"],
  ];
  for (const [source, grouped] of cases) {
    assert.deepEqual(parse(source), parse(grouped), source);
  }
});

test("encoding parenthesizes only where the table requires", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["(a + b) * c", "(a + b) * c"],
    ["a + (b * c)", "a + b * c"],
    ["(a - b) - c", "a - b - c"],
    ["a - (b - c)", "a - (b - c)"],
    ["(-a)::INTEGER", "(-a)::INTEGER"],
    ["-(a::INTEGER)", "-a::INTEGER"],
    ["(a::INTEGER[])[1]", "(a::INTEGER[])[1]"],
    ["(a + 1)[1]", "(a + 1)[1]"],
    ["(a || b) LIKE c", "a || b LIKE c"],
    ["a LIKE (b = c)", "a LIKE (b = c)"],
    ["a LIKE (b || c)", "a LIKE b || c"],
    ["(a = b) = c", "(a = b) = c"],
    ["a = (b = c)", "a = (b = c)"],
    ["(a LIKE b) LIKE c", "(a LIKE b) LIKE c"],
    ["(a IN (1)) IN (2)", "a IN (1) IN (2)"],
    ["(a IN (1)) LIKE b", "a IN (1) LIKE b"],
    ["(a LIKE b) IN (TRUE)", "(a LIKE b) IN (TRUE)"],
    ["(a IN (1)) || b", "(a IN (1)) || b"],
    ["(a IS NULL) = b", "(a IS NULL) = b"],
    ["(a IS NULL) IS DISTINCT FROM b", "a IS NULL IS DISTINCT FROM b"],
    ["(a IS DISTINCT FROM b) IS DISTINCT FROM c", "(a IS DISTINCT FROM b) IS DISTINCT FROM c"],
    ["a IS DISTINCT FROM (b IS DISTINCT FROM c)", "a IS DISTINCT FROM (b IS DISTINCT FROM c)"],
    ["(NOT a) IS NULL", "(NOT a) IS NULL"],
    ["NOT (a AND b)", "NOT (a AND b)"],
    ["(a OR b) AND c", "(a OR b) AND c"],
    ["a || (NOT b)", "a || (NOT b)"],
    ["a = (NOT b)", "a = (NOT b)"],
    ["a BETWEEN (b = c) AND d", "a BETWEEN (b = c) AND d"],
  ];
  for (const [source, canonical] of cases) {
    roundTrip(source, canonical);
  }
});

test("operators DuckDB does not chain need parentheses", () => {
  for (const source of [
    "a = b = c",
    "a < b <> c",
    "a IS DISTINCT FROM b IS DISTINCT FROM c",
    "a LIKE b LIKE c",
    "a LIKE b IN (1)",
    "a BETWEEN 1 AND 2 BETWEEN 3 AND 4",
    "a IN (1) || b",
    "a IN (1) + 1",
    "a IS NULL = b",
  ]) {
    committed(source, "parentheses");
  }
  // NOT starts an operand of a comparison, never one of `||`, LIKE or BETWEEN.
  for (const source of ["a || NOT b", "a + NOT b", "a LIKE NOT b", "a BETWEEN NOT b AND c"]) {
    assert.ok(Result.isFailure(decode(source)), source);
  }
});

// ---------------------------------------------------------------------------
// Out of scope: each form is a committed error that names it.

test("every out-of-scope form is a committed error naming it", () => {
  const rejected: readonly (readonly [string, string])[] = [
    ["(SELECT 1)", "subqueries are not supported"],
    ["a IN (SELECT 1)", "subqueries are not supported"],
    ["(FROM t)", "subqueries are not supported"],
    ["(WITH x AS (SELECT 1) SELECT 1)", "subqueries are not supported"],
    ["EXISTS (SELECT 1)", "subqueries (EXISTS) are not supported"],
    ["ARRAY(SELECT 1)", "subqueries are not supported"],
    ["TRY_CAST(a AS INTEGER)", "TRY_CAST is not supported"],
    ["a[1:2]", "slices (e[a:b]) are not supported"],
    ["a[:2]", "slices (e[a:b]) are not supported"],
    ["a.len()", "method-call chains"],
    ["a.b.upper()", "method-call chains"],
    ["f(a).len()", "method-call chains"],
    ["f(a).b", "field access after a subscript, call or parentheses"],
    ["a[1].b", "field access after a subscript, call or parentheses"],
    ["lambda x: x + 1", "lambdas are not supported"],
    // The lexer names `->` and `:=`, before any member sees them.
    ["list_transform(l, x -> x + 1)", "operator -> is not supported"],
    ["[x * 2 FOR x IN l]", "list comprehensions"],
    ["f(a := 1)", "operator := is not supported"],
    ["struct_pack(a := 1)", "operator := is not supported"],
    ["row(1, 2)", "row(…) and tuples are not supported"],
    ["(1, 2)", "row(…) and tuples are not supported"],
    ["ARRAY[1, 2]", "ARRAY[…] is not supported"],
    ["a COLLATE nocase", "COLLATE is not supported"],
    ["INTERVAL 1 DAY", "INTERVAL literals and arithmetic forms"],
    ["INTERVAL '1 day'", "INTERVAL literals and arithmetic forms"],
    ["a + INTERVAL (b) DAY", "INTERVAL literals and arithmetic forms"],
    ["a SIMILAR TO 'x'", "SIMILAR TO is not supported"],
    ["a NOT SIMILAR TO 'x'", "SIMILAR TO is not supported"],
    ["a GLOB 'x*'", "GLOB is not supported"],
    ["a NOT GLOB 'x*'", "GLOB is not supported"],
    ["a ~ 'x'", "operator ~ is not supported"],
    ["a !~~ 'x'", "operator !~~ is not supported"],
    ["COLUMNS('a.*')", "COLUMNS(…) is not supported"],
    ["count(* EXCLUDE (a))", "* modifiers"],
    ["sum(a) OVER (PARTITION BY b)", "window functions are not supported"],
    ["count(*) FILTER (WHERE a)", "FILTER is not supported"],
    ["$1", "positional parameters ($n) are not supported"],
    ["?", "operator ? is not supported"],
    ["a ISNULL", "ISNULL and NOTNULL are not supported"],
    ["a NOTNULL", "ISNULL and NOTNULL are not supported"],
  ];
  for (const [source, message] of rejected) {
    committed(source, message);
  }
});

test("encoding rejects malformed nodes", () => {
  const invalid: readonly unknown[] = [
    { _tag: "Nope" },
    { _tag: "FunctionCall", arguments: "*", name: "sum" },
    { _tag: "FunctionCall", arguments: [], distinct: true, name: "count" },
    { _tag: "FunctionCall", arguments: [], name: "select" },
    { _tag: "StructConstructor", entries: [] },
    {
      _tag: "StructConstructor",
      entries: [
        { key: "a", value: num("1") },
        { key: "A", value: num("2") },
      ],
    },
    { _tag: "InExpression", expression: ref("a"), list: [], negated: false },
    { _tag: "CaseExpression", branches: [] },
    { _tag: "ColumnReference", path: [] },
    { _tag: "TypedLiteral", type: { name: "interval" }, value: "1" },
    { _tag: "KeywordFunction", name: "NOW" },
    { _tag: "CastExpression", expression: ref("a"), syntax: "AS", type: { name: "integer" } },
    { _tag: "BinaryExpression", left: ref("a"), operator: "^", right: ref("b") },
  ];
  for (const value of invalid) {
    const result = Effect.runSync(Effect.result(codec.encode(value as Expression)));
    assert.ok(Result.isFailure(result), JSON.stringify(value));
  }
});
