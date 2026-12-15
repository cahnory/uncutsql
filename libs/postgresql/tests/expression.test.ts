import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { expression, grammar } from "../src/index.ts";
import type { Expression } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const full = document(expression);
const decode = (source: string): Expression => run(full.decode(source));
const encode = (value: Expression): string => run(full.encode(value));
const format = (source: string): string => encode(decode(source));

/** decode → encode gives `expected`; the output reads back to the same AST and formats stably. */
const roundTrip = (source: string, expected = source) => {
  const value = decode(source);
  const rendered = encode(value);
  assert.equal(rendered, expected, source);
  const again = decode(rendered);
  assert.deepEqual(again, value, source);
  assert.equal(encode(again), rendered, source);
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, `${source} survives JSON`);
  assert.equal(encode(JSON.parse(JSON.stringify(value)) as Expression), rendered, source);
};

const column = (name: string): Expression => ({ _tag: "ColumnReference", column: name });
const number = (value: string): Expression => ({ _tag: "NumericLiteral", value });
const binary = (
  operator: Extract<Expression, { _tag: "BinaryExpression" }>["operator"],
  left: Expression,
  right: Expression,
): Expression => ({ _tag: "BinaryExpression", left, operator, right });

const failure = (source: string, codec: Codec<Expression> = expression) => {
  const result = run(Effect.result(document(codec).decode(source)));
  assert.ok(Result.isFailure(result), `${source} should be rejected`);
  return result.failure;
};

test("literals round-trip", () => {
  roundTrip("1");
  roundTrip("1.5e3");
  roundTrip(".5");
  roundTrip("'it''s'");
  roundTrip("E'it\\'s'", "'it''s'");
  roundTrip("true", "TRUE");
  roundTrip("FALSE");
  roundTrip("null", "NULL");
  assert.deepEqual(decode("TRUE"), { _tag: "BooleanLiteral", value: true });
});

test("lexical forms decode to their value and encode canonically", () => {
  // Strings: every spelling is one StringLiteral written as a standard string.
  for (const [source, value] of [
    ["$$it's$$", "it's"],
    ["$tag$ $$ $tag$", " $$ "],
    ["U&'d\\0061t\\+000061'", "data"],
    ["U&'d!0061t' UESCAPE '!'", "dat"],
    ["'a'\n'b'", "ab"],
    ["E'a\\n'\n-- c\n'b'", "a\nb"],
  ] as const) {
    assert.deepEqual(decode(source), { _tag: "StringLiteral", value }, source);
    roundTrip(source, `'${value.replaceAll("'", "''")}'`);
  }
  // Bit strings: the digits, whatever the base.
  assert.deepEqual(decode("B'101'"), { _tag: "BitStringLiteral", value: "101" });
  assert.deepEqual(decode("x'1F'"), { _tag: "BitStringLiteral", value: "00011111" });
  roundTrip("X'1F'", "B'00011111'");
  roundTrip("B''");
  roundTrip("B'01'\n'10'", "B'0110'");
  // Numbers: the canonical decimal spelling.
  roundTrip("0x1F", "31");
  roundTrip("0o_1_755", "1005");
  roundTrip("0B1_0", "2");
  roundTrip("1_000e1_0", "1000e10");
  roundTrip("-0x10", "-16");
  roundTrip("a + 1_0", "a + 10");
  // Identifiers.
  assert.deepEqual(decode('U&"d\\0061t"'), column("dat"));
  roundTrip('U&"A\\0062"', '"Ab"');
  roundTrip('t.U&"x"', "t.x");
  // A typed constant takes every string spelling.
  roundTrip("DATE $$2026-01-01$$", "DATE '2026-01-01'");
  // The prefixes are not names before a quote.
  assert.ok(failure("b '1'"));
});

test("typed literals use the type-name codec", () => {
  roundTrip("DATE '2026-01-01'");
  roundTrip("interval '1 day'", "INTERVAL '1 day'");
  roundTrip("interval '1' day", "INTERVAL '1' DAY");
  roundTrip("interval '1-2' year to month", "INTERVAL '1-2' YEAR TO MONTH");
  roundTrip("interval '1.234' second(2)", "INTERVAL '1.234' SECOND(2)");
  roundTrip("interval(2) '1.234 s'", "INTERVAL(2) '1.234 s'");
  // The fields follow the string, never the word.
  assert.ok(failure("interval day '1'"));
  roundTrip("timestamptz '2026-01-01'", "TIMESTAMP WITH TIME ZONE '2026-01-01'");
  roundTrip("varchar(10) 'x'", "CHARACTER VARYING(10) 'x'");
  roundTrip("numeric(10, 2) '1.5'", "NUMERIC(10, 2) '1.5'");
  roundTrip("int4 '1'", "INTEGER '1'");
  assert.deepEqual(decode("date '2026-01-01'"), {
    _tag: "TypedLiteral",
    type: { name: "date" },
    value: "2026-01-01",
  });
  // A type word without a string is a column or a function.
  assert.deepEqual(decode("date"), column("date"));
  assert.equal(decode("date(a)")._tag, "FunctionCall");
});

test("column references", () => {
  roundTrip("a");
  roundTrip("t.a");
  roundTrip("s.t.a");
  roundTrip('"A"."Order".a', '"A"."Order".a');
  roundTrip('t."select"');
  // A COL_NAME_KEYWORD is a bare column name, written quoted.
  roundTrip("coalesce", '"coalesce"');
  assert.deepEqual(decode("s.t.a"), {
    _tag: "ColumnReference",
    column: "a",
    schema: "s",
    table: "t",
  });
});

test("function calls, conditional expressions and SQL value functions", () => {
  roundTrip("now()");
  roundTrip("count(*)");
  roundTrip("count(DISTINCT a)");
  roundTrip("count(distinct a, b)", "count(DISTINCT a, b)");
  roundTrip("pg_catalog.lower(a)");
  roundTrip("f(a, b + 1)");
  roundTrip("left(a, 2)", '"left"(a, 2)');
  roundTrip("coalesce(a, 0)", "COALESCE(a, 0)");
  roundTrip("nullif(a, '')", "NULLIF(a, '')");
  roundTrip("greatest(1, 2, 3)", "GREATEST(1, 2, 3)");
  roundTrip("LEAST(a)");
  for (const name of [
    "CURRENT_DATE",
    "CURRENT_TIME",
    "CURRENT_TIMESTAMP",
    "LOCALTIME",
    "LOCALTIMESTAMP",
    "CURRENT_USER",
    "SESSION_USER",
    "CURRENT_SCHEMA",
  ]) {
    roundTrip(name.toLowerCase(), name);
    assert.deepEqual(decode(name), { _tag: "SqlValueFunction", name });
  }
  // With parentheses, current_schema is a function call.
  assert.equal(decode("current_schema()")._tag, "FunctionCall");
  assert.deepEqual(decode("count(*)"), { _tag: "FunctionCall", arguments: "*", name: "count" });
});

test("casts, unary operators, COLLATE, CASE, ARRAY and parentheses", () => {
  roundTrip("a::int", "a::INTEGER");
  roundTrip("a::text[]", "a::TEXT[]");
  roundTrip("a::int::text", "a::INTEGER::TEXT");
  roundTrip("CAST(a AS text)", "CAST(a AS TEXT)");
  roundTrip("(a + b)::int", "(a + b)::INTEGER");
  roundTrip("-a::int", "-a::INTEGER");
  roundTrip("+a");
  roundTrip("-a");
  roundTrip("- -1");
  roundTrip("-(-1)", "- -1");
  roundTrip("NOT a");
  roundTrip('a COLLATE "C"');
  roundTrip('a COLLATE pg_catalog."default"');
  roundTrip("CASE a WHEN 1 THEN 'one' ELSE 'other' END");
  roundTrip("case when a > 0 then 1 end", "CASE WHEN a > 0 THEN 1 END");
  roundTrip("ARRAY[1, 2]");
  roundTrip("array[]", "ARRAY[]");
  roundTrip("((a))", "a");
  // The cast binds tighter than unary minus.
  assert.deepEqual(decode("-a::int"), {
    _tag: "UnaryExpression",
    operand: {
      _tag: "CastExpression",
      expression: column("a"),
      syntax: "::",
      type: { name: "integer" },
    },
    operator: "-",
  });
});

test("the mathematical operators: bitwise, shifts and the prefix operators", () => {
  roundTrip("a & b | c # d << e >> f");
  roundTrip("|/a", "|/a");
  roundTrip("|/ a", "|/a");
  roundTrip("||/ a", "||/a");
  roundTrip("@ a", "@a");
  roundTrip("~ a", "~a");
  roundTrip("@ -a");
  roundTrip("~ ~ a", "~(~a)");
  // A prefix operator reads the operand above the level of the other operators: `|/ a + b` is
  // `|/ (a + b)`, and `|/ a || b` is `(|/ a) || b`; the signs bind tighter.
  assert.deepEqual(decode("|/ a + b"), {
    _tag: "UnaryExpression",
    operand: binary("+", column("a"), column("b")),
    operator: "|/",
  });
  assert.deepEqual(
    decode("|/ a || b"),
    binary("||", { _tag: "UnaryExpression", operand: column("a"), operator: "|/" }, column("b")),
  );
  roundTrip("|/ (a || b)", "|/(a || b)");
  roundTrip("|/ a + b", "|/a + b");
  roundTrip("(|/ a) + b", "(|/a) + b");
  roundTrip("-a & b");
  roundTrip("a & b = c");
});

test("binary operators and predicates", () => {
  roundTrip("a ^ b * c / d % e + f - g || h");
  roundTrip("a = b");
  roundTrip("a != b", "a <> b");
  roundTrip("a <> b");
  roundTrip("a < b");
  roundTrip("a > b");
  roundTrip("a <= b");
  roundTrip("a >= b");
  roundTrip("a AND b OR c");
  roundTrip("a OR b AND c");
  roundTrip("(a OR b) AND c");
  roundTrip("a IS NULL");
  roundTrip("a IS NOT TRUE");
  roundTrip("a is false", "a IS FALSE");
  roundTrip("a IS DISTINCT FROM b");
  roundTrip("a IS NOT DISTINCT FROM b");
  roundTrip("a BETWEEN 1 AND 2");
  roundTrip("a NOT BETWEEN b AND c");
  roundTrip("a BETWEEN 1 AND 2 AND b");
  roundTrip("a IN (1, 2)");
  roundTrip("a NOT IN ('x')");
  roundTrip("a LIKE 'x%'");
  roundTrip("a NOT ILIKE 'x' ESCAPE '!'");
  assert.equal(decode("a BETWEEN 1 AND 2 AND b")._tag, "LogicalExpression");
});

test("precedence follows PostgreSQL's table, not SQLite's", () => {
  // || binds tighter than =.
  assert.deepEqual(
    decode("a || b = c"),
    binary("=", binary("||", column("a"), column("b")), column("c")),
  );
  assert.equal(
    encode(binary("||", column("a"), binary("=", column("b"), column("c")))),
    "a || (b = c)",
  );
  // Unary minus binds tighter than ^.
  assert.deepEqual(decode("-a ^ b"), {
    ...binary("^", { _tag: "UnaryExpression", operand: column("a"), operator: "-" }, column("b")),
  });
  roundTrip("-a ^ b");
  roundTrip("-(a ^ b)");
  // NOT binds looser than =.
  assert.deepEqual(decode("NOT a = b"), {
    _tag: "NotExpression",
    operand: binary("=", column("a"), column("b")),
  });
  roundTrip("NOT a = b");
  roundTrip("(NOT a) = b");
  // IS binds looser than comparison, and a finished IS NULL may still be compared.
  const isNull: Expression = {
    _tag: "IsExpression",
    expression: column("a"),
    negated: false,
    test: "NULL",
  };
  assert.deepEqual(decode("a IS NULL = b"), binary("=", isNull, column("b")));
  roundTrip("a IS NULL = b", "(a IS NULL) = b");
  assert.deepEqual(decode("a = b IS NULL"), {
    ...isNull,
    expression: binary("=", column("a"), column("b")),
  });
  roundTrip("a = b IS NULL");
  // `<-` is not one operator token: `a<-1` compares with minus one.
  const negativeOne: Expression = { _tag: "UnaryExpression", operand: number("1"), operator: "-" };
  assert.deepEqual(decode("a<-1"), binary("<", column("a"), negativeOne));
  roundTrip("a < -1");
  roundTrip("a<-1", "a < -1");
  // Associativity: left for arithmetic, parentheses on the right.
  roundTrip("a - b - c");
  roundTrip("a - (b - c)");
  roundTrip("a ^ b ^ c");
  roundTrip("a ^ (b ^ c)");
  roundTrip("a + b * c");
  roundTrip("(a + b) * c");
  roundTrip("a * -b");
  roundTrip('a COLLATE "C" || b');
  roundTrip('(a || b) COLLATE "C"');
  roundTrip("a + b BETWEEN c AND d");
  roundTrip("(a BETWEEN b AND c) = d", "a BETWEEN b AND c = d");
  roundTrip("a = (b BETWEEN c AND d)", "a = b BETWEEN c AND d");
  roundTrip("a = (NOT b)");
  roundTrip("a AND NOT b OR c");
  // Comparison, IS and predicates are non-associative.
  roundTrip("(a = b) = c");
  roundTrip("(a LIKE b) IN (c)");
  roundTrip("(a IS DISTINCT FROM b) IS NULL");
  assert.equal(format("a = (b = c)"), "a = (b = c)");
});

test("JSON operators -> and ->> bind at the other-operator level", () => {
  // ->> is one token, and binds tighter than the comparison.
  assert.deepEqual(
    decode("data->>'kind' = 'a'"),
    binary("=", binary("->>", column("data"), { _tag: "StringLiteral", value: "kind" }), {
      _tag: "StringLiteral",
      value: "a",
    }),
  );
  roundTrip("data ->> 'kind' = 'a'");
  roundTrip("data->>'kind'", "data ->> 'kind'");
  // Left associative, like `||`: `a || b -> 'k'` is `(a || b) -> 'k'`.
  assert.deepEqual(
    decode("a || b -> 'k'"),
    binary("->", binary("||", column("a"), column("b")), { _tag: "StringLiteral", value: "k" }),
  );
  roundTrip("a || b -> 'k'");
  // `->` chains: `data->'a'->>'b'` is `(data -> 'a') ->> 'b'`.
  roundTrip("data -> 'a' ->> 'b'", "data -> 'a' ->> 'b'");
  assert.deepEqual(
    decode("data->'a'->>'b'"),
    binary("->>", binary("->", column("data"), { _tag: "StringLiteral", value: "a" }), {
      _tag: "StringLiteral",
      value: "b",
    }),
  );
  // Operators of the same level take parentheses only on the right.
  roundTrip("a -> (b || c)", "a -> (b || c)");
  assert.equal(
    encode(binary("->", column("a"), binary("->", column("b"), column("c")))),
    "a -> (b -> c)",
  );
  assert.equal(
    encode(binary("->", binary("->", column("a"), column("b")), column("c"))),
    "a -> b -> c",
  );
  // Tighter operators need no parentheses on either side.
  assert.equal(
    encode(binary("->", binary("+", column("a"), column("b")), column("c"))),
    "a + b -> c",
  );
  assert.equal(
    encode(binary("+", binary("->", column("a"), column("b")), column("c"))),
    "(a -> b) + c",
  );
  // Every other operator token is read at the same level.
  roundTrip("data <@ '{}'");
  roundTrip("a @@ b -> c", "a @@ b -> c");
});

test("regular expression and JSON containment operators bind at the other-operator level", () => {
  for (const operator of [
    "~",
    "~*",
    "!~",
    "!~*",
    "~~",
    "~~*",
    "!~~",
    "!~~*",
    "@>",
    "?",
    "#>",
  ] as const) {
    roundTrip(`a ${operator} 'x'`);
    roundTrip(`a${operator}'x'`, `a ${operator} 'x'`);
    assert.deepEqual(
      decode(`a ${operator} 'x' = b`),
      binary(
        "=",
        binary(operator, column("a"), { _tag: "StringLiteral", value: "x" }),
        column("b"),
      ),
    );
    // Left associative, with `||`.
    assert.deepEqual(
      decode(`a || b ${operator} 'x'`),
      binary(operator, binary("||", column("a"), column("b")), {
        _tag: "StringLiteral",
        value: "x",
      }),
    );
    assert.equal(
      encode(binary(operator, column("a"), binary("||", column("b"), column("c")))),
      `a ${operator} (b || c)`,
    );
  }
  roundTrip("a ~ 'x' AND b !~* 'y' OR c @> d");
  roundTrip("a #> '{k}' ? 'z'");
  roundTrip("a ~ -1");
});

test("non-associative operators cannot follow one another", () => {
  for (const source of ["a = b = c", "a < b = c", "a LIKE b IN (c)", "a LIKE b LIKE c"]) {
    assert.ok(failure(source).committed, source);
  }
});

test("the b_expr variant stops before predicates and boolean operators", () => {
  const restricted = grammar.defaultExpression;
  const prefix = (source: string) => {
    const result = run(restricted.decode({ offset: 0, source }));
    return { rest: source.slice(result.next.offset), value: result.value };
  };
  assert.deepEqual(prefix("1 NOT NULL"), { rest: " NOT NULL", value: number("1") });
  assert.deepEqual(prefix("a AND b").rest, " AND b");
  assert.deepEqual(prefix("a OR b").rest, " OR b");
  assert.deepEqual(prefix("a IS NULL").rest, " IS NULL");
  assert.deepEqual(prefix("a IN (1)").rest, " IN (1)");
  assert.deepEqual(prefix("a BETWEEN 1 AND 2").rest, " BETWEEN 1 AND 2");
  assert.deepEqual(prefix("a LIKE 'x'").rest, " LIKE 'x'");
  assert.deepEqual(prefix("'a' COLLATE \"C\"").rest, ' COLLATE "C"');
  assert.deepEqual(prefix("1 + 2 * 3 NOT NULL").rest, " NOT NULL");
  assert.deepEqual(prefix("now()::date PRIMARY KEY").rest, " PRIMARY KEY");
  assert.equal(prefix("(a AND b) NOT NULL").value._tag, "LogicalExpression");
  failure("NOT a", restricted);

  const restrictedDocument = document(restricted);
  const writes = (source: string, expected: string) => {
    const value = decode(source);
    const rendered = run(restrictedDocument.encode(value));
    assert.equal(rendered, expected, source);
    assert.deepEqual(run(restrictedDocument.decode(rendered)), value, source);
  };
  writes("a AND b", "(a AND b)");
  writes("a OR b", "(a OR b)");
  writes("NOT a", "(NOT a)");
  writes("a IS NULL", "(a IS NULL)");
  writes("a IS DISTINCT FROM b", "(a IS DISTINCT FROM b)");
  writes("a IN (1)", "(a IN (1))");
  writes("a BETWEEN 1 AND 2", "(a BETWEEN 1 AND 2)");
  writes("a LIKE 'x'", "(a LIKE 'x')");
  writes('a COLLATE "C"', '(a COLLATE "C")');
  // Nested non-b_expr nodes are parenthesized too, wherever precedence would not.
  writes('a COLLATE "C" || b', '(a COLLATE "C") || b');
  writes("a = (NOT b)", "a = (NOT b)");
  writes("-a + f(b AND c)", "-a + f(b AND c)");
  writes("1 + 2", "1 + 2");
  writes("CURRENT_TIMESTAMP", "CURRENT_TIMESTAMP");
});

test("subqueries read the grammar's query", () => {
  const one = run(document(grammar.query).decode("SELECT 1"));
  assert.deepEqual(decode("(SELECT 1)"), { _tag: "ScalarSubquery", query: one });
  assert.deepEqual(decode("EXISTS (SELECT 1)"), { _tag: "ExistsExpression", query: one });
  assert.deepEqual(decode("ARRAY(SELECT 1)"), { _tag: "ArraySubquery", query: one });
  assert.deepEqual(decode("a NOT IN (SELECT 1)"), {
    _tag: "InSubquery",
    expression: column("a"),
    negated: true,
    query: one,
  });
  roundTrip("(SELECT 1)");
  roundTrip(
    "(select a from t where b > 0 order by a limit 1)",
    "(SELECT a FROM t WHERE b > 0 ORDER BY a LIMIT 1)",
  );
  roundTrip("EXISTS (SELECT 1 FROM t WHERE t.a = u.a)");
  roundTrip("ARRAY(SELECT a FROM t ORDER BY a)");
  roundTrip("a IN (SELECT b FROM t UNION SELECT c FROM u)");
  roundTrip("((SELECT 1))", "(SELECT 1)");
  roundTrip("(SELECT (SELECT 1) + 1)");
  // A list stays a list, including a parenthesized subquery inside it.
  assert.equal(decode("a IN ((SELECT 1), 2)")._tag, "InExpression");
  roundTrip("a IN ((SELECT 1), 2)");
  roundTrip("a IN ((SELECT 1))");
});

test("quantified comparisons round-trip and keep SOME as written", () => {
  roundTrip("a = ANY (ARRAY[20, 30])");
  roundTrip("a <> ALL (b)");
  roundTrip("a < some (b)", "a < SOME (b)");
  roundTrip("a != ANY (b)", "a <> ANY (b)");
  roundTrip("a >= ALL (SELECT b FROM t)");
  roundTrip("a = ANY (ARRAY[1]) AND b = SOME (SELECT 1)");
  roundTrip("a + 1 = ANY (b)");
  roundTrip("(a = b) = ANY (c)", "(a = b) = ANY (c)");
  roundTrip("a = ANY ((SELECT b FROM t))");
  roundTrip("a = ANY (b) = c", "(a = ANY (b)) = c");
  assert.deepEqual(decode("a = ANY (b)"), {
    _tag: "QuantifiedComparison",
    array: column("b"),
    expression: column("a"),
    operator: "=",
    quantifier: "ANY",
  });
  assert.equal(decode("a = some (SELECT 1)")._tag, "QuantifiedSubquery");
  // Any operator is quantified: the keyword forms, any token and `OPERATOR(…)`.
  roundTrip("a LIKE ANY (b)");
  roundTrip("a not ilike all (ARRAY['x'])", "a NOT ILIKE ALL (ARRAY['x'])");
  roundTrip("a ~ SOME (SELECT 'x')");
  roundTrip("a + ALL (b)");
  roundTrip("a OPERATOR(pg_catalog.=) ANY (b)");
  assert.deepEqual(decode("a OPERATOR(s.~) ANY (b)"), {
    _tag: "QuantifiedComparison",
    array: column("b"),
    explicit: true,
    expression: column("a"),
    operator: "~",
    quantifier: "ANY",
    schema: "s",
  });
  assert.equal((decode("a NOT LIKE ALL (b)") as { operator: string }).operator, "NOT LIKE");
  assert.equal(decode("a = ((SELECT 1))")._tag, "BinaryExpression");
  assert.ok(
    Result.isFailure(run(Effect.result(full.encode({ _tag: "QuantifiedComparison" } as never)))),
  );
});

test("subqueries take their place in the precedence table", () => {
  // EXISTS and scalar subqueries are primary; IN (query) is a predicate.
  assert.deepEqual(decode("NOT EXISTS (SELECT 1)"), {
    _tag: "NotExpression",
    operand: decode("EXISTS (SELECT 1)"),
  });
  roundTrip("NOT EXISTS (SELECT 1)");
  roundTrip("NOT EXISTS (SELECT 1) AND a");
  const conjunction = decode("x IN (SELECT a FROM t) AND y");
  assert.equal(conjunction._tag, "LogicalExpression");
  roundTrip("x IN (SELECT a FROM t) AND y");
  roundTrip("x NOT IN (SELECT a FROM t) OR y IS NULL");
  roundTrip("(SELECT 1) + 2 * (SELECT 3)");
  roundTrip("-(SELECT 1)");
  roundTrip("(SELECT 1)::TEXT");
  roundTrip("a + b IN (SELECT 1)");
  roundTrip("(a = b) IN (SELECT TRUE)");
  roundTrip("(a IN (SELECT 1)) = b", "a IN (SELECT 1) = b");
  roundTrip("(a IN (SELECT 1)) IS NULL", "a IN (SELECT 1) IS NULL");
  roundTrip("a = b IN (SELECT 1)");
  assert.ok(failure("a LIKE b IN (SELECT 1)").committed);
  // b_expr: subqueries are c_expr, IN (query) is not.
  const restricted = document(grammar.defaultExpression);
  const writes = (source: string) => run(restricted.encode(decode(source)));
  assert.throws(() => writes("(SELECT 1)"), /subqueries in DEFAULT/);
  assert.throws(() => writes("a IN (SELECT 1)"), /subqueries in DEFAULT/);
});

test("a malformed or unsupported subquery is a committed error", () => {
  const cases: readonly (readonly [string, RegExp])[] = [
    ["(SELECT 1", /\)/],
    ["EXISTS (1)", /SELECT/],
    ["(VALUES (1)", /\)/],
    ["a IN (TABLE t", /\)/],
    ["a = ANY (SELECT 1", /\)/],
    ["a = ANY (VALUES (1), (1, 2))", /same length/],
  ];
  for (const [source, message] of cases) {
    const error = failure(source);
    assert.ok(error.committed, `${source}: ${error.message}`);
    assert.match(error.message, message, source);
  }
});

test("encoding a subquery needs a query", () => {
  for (const value of [
    { _tag: "ScalarSubquery" },
    { _tag: "ExistsExpression", query: { _tag: "SelectCore" } },
    { _tag: "InSubquery", expression: column("a"), negated: false, query: null },
  ]) {
    assert.ok(Result.isFailure(run(Effect.result(full.encode(value as Expression)))));
  }
});

test("out-of-scope syntax is rejected", () => {
  const cases: readonly (readonly [string, RegExp])[] = [
    ["ARRAY[1][1]", /end of input|;/],
    ["ANY(b)", /ANY, ALL and SOME outside/],
    ["a NOT ANY (b)", /end of input/],
    ["a = ANY b", /expression|\(/],
    ["a IS 1", /DISTINCT FROM after IS/],
    ["nullif(a)", /two arguments/],
    ["a.b.c.d.e", /at most database.schema.table.column/],
    ["int[] '{}'", /array type/],
  ];
  for (const [source, message] of cases) {
    const error = failure(source);
    assert.ok(error.committed, `${source}: ${error.message}`);
    assert.match(error.message, message, source);
  }
  // `t.*` is left to the query, uncommitted.
  assert.equal(failure("t.*").committed, false);
});

test("encoding rejects nodes outside the AST", () => {
  const fails = (value: unknown) =>
    assert.ok(Result.isFailure(run(Effect.result(expression.encode(value as Expression)))));
  fails({ _tag: "SubqueryExpression" });
  fails(null);
  fails({ _tag: "BinaryExpression", left: column("a"), operator: "a b", right: column("b") });
  fails({ _tag: "BinaryExpression", left: column("a"), operator: "=>", right: column("b") });
  fails({ _tag: "FunctionCall", arguments: [], distinct: true, name: "f" });
  fails({ _tag: "ConditionalExpression", arguments: [number("1")], function: "NULLIF" });
  fails({ _tag: "CaseExpression", branches: [] });
  fails({ _tag: "ColumnReference", column: "a", schema: "s" });
  fails({ _tag: "TypedLiteral", type: { dimensions: [{}], name: "integer" }, value: "{}" });
});

test("every operator token is an operator, at PostgreSQL's level for it", () => {
  for (const operator of [
    "@@",
    "@@@",
    "&&",
    "<->",
    "<@",
    "?|",
    "?&",
    "#>>",
    "#-",
    "@?",
    "-|-",
    "<<=",
    ">>=",
    "^@",
    "##",
    "?-|",
    "?||",
    "&<|",
    "|&>",
    "<<|",
    "|>>",
    "<^",
    ">^",
    "~=",
    "?#",
  ]) {
    roundTrip(`a ${operator} b`);
    assert.deepEqual(
      decode(`a ${operator} b = c`),
      binary("=", binary(operator, column("a"), column("b")), column("c")),
    );
  }
  // `*` and `+` bind tighter than the other operators, `=` and `AND` looser.
  roundTrip("a + b @@ c * d");
  assert.deepEqual(
    decode("a @@ b + c"),
    binary("@@", column("a"), binary("+", column("b"), column("c"))),
  );
  // `!=` reads as `<>`; `=>` is not an operator.
  assert.deepEqual(decode("a != b"), binary("<>", column("a"), column("b")));
  assert.ok(failure("a => b"));
});

test("prefix operators take any operator token but the ones with their own token", () => {
  for (const operator of ["!!", "@-@", "@@", "#", "?-", "?|", "|/", "||/", "~", "@", "-", "+"]) {
    roundTrip(`${operator} a`, `${operator}a`);
  }
  assert.equal(failure("* a").committed, false);
  assert.equal(failure("< a").committed, false);
  assert.deepEqual(decode("!! a + b"), {
    _tag: "UnaryExpression",
    operand: binary("+", column("a"), column("b")),
    operator: "!!",
  });
});

test("OPERATOR(schema.op) binds at the other level and prints as written", () => {
  roundTrip("3 OPERATOR(pg_catalog.+) 4");
  roundTrip("3 OPERATOR(*) 5");
  roundTrip("OPERATOR(pg_catalog.-) 4");
  roundTrip("operator(a.@) 4", "OPERATOR(a.@) 4");
  assert.deepEqual(decode("a OPERATOR(pg_catalog.+) b"), {
    _tag: "BinaryExpression",
    explicit: true,
    left: column("a"),
    operator: "+",
    right: column("b"),
    schema: "pg_catalog",
  });
  // The level is the other-operator one, whatever the operator.
  assert.deepEqual(decode("a OPERATOR(pg_catalog.*) b + c"), {
    _tag: "BinaryExpression",
    explicit: true,
    left: column("a"),
    operator: "*",
    right: binary("+", column("b"), column("c")),
    schema: "pg_catalog",
  });
  roundTrip("a OPERATOR(pg_catalog.*) (b + c)", "a OPERATOR(pg_catalog.*) b + c");
  assert.equal(decode("operator")._tag, "ColumnReference");
});

test("ISNULL, NOTNULL, IS UNKNOWN, BETWEEN SYMMETRIC and SIMILAR TO", () => {
  roundTrip("a ISNULL", "a IS NULL");
  roundTrip("a notnull", "a IS NOT NULL");
  roundTrip("a IS UNKNOWN");
  roundTrip("a IS NOT UNKNOWN");
  roundTrip("a BETWEEN SYMMETRIC 10 AND 1");
  roundTrip("a NOT BETWEEN SYMMETRIC 10 AND 1");
  roundTrip("a BETWEEN ASYMMETRIC 1 AND 10", "a BETWEEN 1 AND 10");
  roundTrip("a SIMILAR TO 'x'");
  roundTrip("a NOT SIMILAR TO '%(b|d)%'");
  roundTrip("a SIMILAR TO 'a#%' ESCAPE '#'");
  roundTrip("a NOT SIMILAR TO 'a#%' ESCAPE '#'");
  assert.equal(failure("a SIMILAR 'x'").committed, true);
});

test("IS [NOT] [form] NORMALIZED and NORMALIZE(…)", () => {
  roundTrip("t IS NORMALIZED");
  roundTrip("t IS NOT NORMALIZED");
  roundTrip("t IS nfc NORMALIZED", "t IS NFC NORMALIZED");
  roundTrip("t IS NOT NFKD NORMALIZED");
  roundTrip("normalize(t)", "NORMALIZE(t)");
  roundTrip("NORMALIZE(t, NFC)");
  roundTrip("normalize(t, nfkd)", "NORMALIZE(t, NFKD)");
  // The form is a key word: PostgreSQL has no string form.
  assert.equal(failure("normalize(t, 'NFC')").committed, true);
  assert.equal(failure("t IS NORMALIZED NORMALIZED").committed, true);
});
