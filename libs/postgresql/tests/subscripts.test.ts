// Positional parameters, subscripts and field selection (ADR 0057 Settled question 2, PGE-04-3).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { expression } from "../src/index.ts";
import type { Expression } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const full = document(expression);
const decode = (source: string): Expression => run(full.decode(source));
const encode = (value: Expression): string => run(full.encode(value));

const roundTrip = (source: string, expected = source) => {
  const value = decode(source);
  const rendered = encode(value);
  assert.equal(rendered, expected, source);
  assert.deepEqual(decode(rendered), value, source);
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, `${source} survives JSON`);
};

const failure = (source: string) => {
  const result = run(Effect.result(full.decode(source)));
  assert.ok(Result.isFailure(result), `${source} should be rejected`);
  return result.failure;
};

test("a positional parameter is an expression primary", () => {
  assert.deepEqual(decode("$1"), { _tag: "ParameterReference", index: 1 });
  roundTrip("$12");
  roundTrip("$1 + $2");
  roundTrip("f($1, $2)");
  roundTrip("$01", "$1");
  assert.deepEqual(decode("$0"), { _tag: "ParameterReference", index: 0 });
  assert.match(failure("$2147483648").message, /parameter number too large/);
  assert.match(failure("$1a").message, /trailing junk after parameter/);
});

test("subscripts and slices round-trip, as one node per chain", () => {
  roundTrip("a[1]");
  roundTrip("m[1][2]");
  roundTrip("a[1:2]");
  roundTrip("a[:2]");
  roundTrip("a[2:]");
  roundTrip("a[:]");
  roundTrip("t.a[i + 1]");
  roundTrip("$1[1]");
  roundTrip("(a + b)[1]");
  roundTrip("($1)[0]", "$1[0]");
  roundTrip("-a[1]::int", "-a[1]::INTEGER");
  assert.deepEqual(decode("m[1][2]"), {
    _tag: "SubscriptExpression",
    expression: { _tag: "ColumnReference", column: "m" },
    subscripts: [
      { index: { _tag: "NumericLiteral", value: "1" }, kind: "index" },
      { index: { _tag: "NumericLiteral", value: "2" }, kind: "index" },
    ],
  });
  // One slice makes the whole chain slices: a plain subscript in it reads as [1:n], as in PostgreSQL.
  roundTrip("a[1:2][3]", "a[1:2][1:3]");
  roundTrip("m[2][1:2]", "m[1:2][1:2]");
  // A slice of a slice is a different value, so it keeps its parentheses.
  roundTrip("(a[1:2])[3]");
  assert.match(failure("a[1").message, /"\]"/);
  assert.match(failure("f(x)[1]").message, /\[/);
});

test("field selection round-trips and keeps a column's parentheses", () => {
  roundTrip("(a).f");
  roundTrip("(a.b).f.g");
  roundTrip("(a + b).f");
  roundTrip("a[1].f");
  roundTrip("(a).f[1]");
  roundTrip("($1).f");
  assert.deepEqual(decode("(a).f"), {
    _tag: "FieldSelection",
    expression: { _tag: "ColumnReference", column: "a" },
    field: "f",
  });
  // `a.f` is the column `f` of table `a`, not a selection.
  assert.deepEqual(decode("a.f"), { _tag: "ColumnReference", column: "f", table: "a" });
  // `(expr).*` is field expansion, which this node does not read.
  assert.ok(failure("(a).*").message.length > 0);
});
