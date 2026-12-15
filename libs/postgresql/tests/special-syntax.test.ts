// The special-syntax functions (ADR 0057 Decision 2, PGE-06-4): their typed nodes, canonical
// encoding, refusals and data flow. Typing against PostgreSQL is in `query-result-cases.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DataFlow, ValueExpression } from "@uncutsql/core";

import { expression } from "../src/index.ts";
import type { Expression } from "../src/index.ts";
import { lastFlow } from "./fit-verdict.ts";

const full = document(expression);
const decode = (source: string): Expression => Effect.runSync(full.decode(source));
const encode = (value: Expression): string => Effect.runSync(full.encode(value));

/** decode → encode gives `expected`, which reads back to the same AST. */
const roundTrip = (source: string, expected = source): Expression => {
  const value = decode(source);
  assert.equal(encode(value), expected, source);
  assert.deepEqual(decode(expected), value, source);
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, source);
  return value;
};

const refused = (source: string): string => {
  const result = Effect.runSync(Effect.result(full.decode(source)));
  assert.ok(Result.isFailure(result), `${source} should be rejected`);
  return result.failure.message;
};

const column = (name: string): Expression => ({ _tag: "ColumnReference", column: name });
const number = (value: string): Expression => ({ _tag: "NumericLiteral", value });
const text = (value: string): Expression => ({ _tag: "StringLiteral", value });

test("POSITION reads b_expr operands", () => {
  assert.deepEqual(roundTrip("position('b' IN t)", "POSITION('b' IN t)"), {
    _tag: "PositionCall",
    string: column("t"),
    substring: text("b"),
  });
  roundTrip("POSITION(a || b IN c)");
  // A comparison is a b_expr; a predicate is not and needs parentheses.
  roundTrip("POSITION(a = b IN c)");
  roundTrip("POSITION((a IN (b)) IN c)");
  assert.match(refused("POSITION(a, b)"), /IN/);
});

test("SUBSTRING forms", () => {
  assert.deepEqual(roundTrip("substring(t FROM 2 FOR 3)", "SUBSTRING(t FROM 2 FOR 3)"), {
    _tag: "SubstringCall",
    for: number("3"),
    from: number("2"),
    string: column("t"),
  });
  roundTrip("SUBSTRING(t FROM 2)");
  roundTrip("SUBSTRING(t FOR 3)");
  assert.deepEqual(roundTrip("SUBSTRING(t FOR 3 FROM 2)"), {
    _tag: "SubstringCall",
    for: number("3"),
    forFirst: true,
    from: number("2"),
    string: column("t"),
  });
  assert.deepEqual(roundTrip(`SUBSTRING(t SIMILAR '%#"o_b#"%' ESCAPE '#')`), {
    _tag: "SubstringCall",
    escape: text("#"),
    pattern: text('%#"o_b#"%'),
    string: column("t"),
  });
  // The plain list is a call of the function, written without quotes.
  assert.deepEqual(roundTrip("substring(t, 2, 3)"), {
    _tag: "FunctionCall",
    arguments: [column("t"), number("2"), number("3")],
    name: "substring",
  });
  assert.equal(encode(decode('"substring"(t, 2)')), "substring(t, 2)");
  assert.match(refused("SUBSTRING(t FROM)"), /expression/i);
  assert.match(refused("SUBSTRING(t SIMILAR 'a')"), /ESCAPE/);
});

test("TRIM forms", () => {
  assert.deepEqual(roundTrip("trim(LEADING 'x' FROM t)", "TRIM(LEADING 'x' FROM t)"), {
    _tag: "TrimCall",
    arguments: [column("t")],
    characters: text("x"),
    side: "LEADING",
  });
  roundTrip("TRIM('x' FROM t)");
  roundTrip("TRIM(BOTH FROM t, 'xyz')");
  roundTrip("TRIM(FROM t)");
  roundTrip("TRIM(t, 'xyz')");
  roundTrip("TRIM(t)");
  roundTrip("TRIM(TRAILING t, 'x')");
  assert.deepEqual(decode("trim(LEADING FROM t)"), {
    _tag: "TrimCall",
    arguments: [column("t")],
    from: true,
    side: "LEADING",
  });
  refused("TRIM()");
  refused("TRIM(LEADING)");
});

test("OVERLAY, COLLATION FOR, EXTRACT, GROUPING", () => {
  assert.deepEqual(
    roundTrip("overlay(t PLACING 'h' FROM 2 FOR 4)", "OVERLAY(t PLACING 'h' FROM 2 FOR 4)"),
    {
      _tag: "OverlayCall",
      for: number("4"),
      from: number("2"),
      placing: text("h"),
      string: column("t"),
    },
  );
  roundTrip("OVERLAY(t PLACING u FROM 2)");
  roundTrip("overlay(t, 'h', 2, 4)");
  assert.deepEqual(roundTrip("collation for (t)", "COLLATION FOR (t)"), {
    _tag: "CollationFor",
    expression: column("t"),
  });
  assert.deepEqual(roundTrip("extract(month FROM d)", "EXTRACT(MONTH FROM d)"), {
    _tag: "ExtractCall",
    field: "month",
    source: column("d"),
  });
  roundTrip("EXTRACT(epoch FROM d)", "EXTRACT('epoch' FROM d)");
  roundTrip("EXTRACT('quarter' FROM d)");
  assert.deepEqual(decode(`EXTRACT("Year" FROM d)`), {
    _tag: "ExtractCall",
    field: "Year",
    source: column("d"),
  });
  assert.match(refused("EXTRACT(select FROM d)"), /field/);
  assert.deepEqual(roundTrip("grouping(i, k)", "GROUPING(i, k)"), {
    _tag: "GroupingCall",
    arguments: [column("i"), column("k")],
  });
  // The words stay usable as plain names.
  assert.deepEqual(decode("position"), column("position"));
});

test("AT TIME ZONE, AT LOCAL and OVERLAPS", () => {
  assert.deepEqual(roundTrip("ts at time zone 'UTC'", "ts AT TIME ZONE 'UTC'"), {
    _tag: "AtTimeZone",
    expression: column("ts"),
    zone: text("UTC"),
  });
  assert.deepEqual(roundTrip("ts at local", "ts AT LOCAL"), {
    _tag: "AtLocal",
    expression: column("ts"),
  });
  // AT binds tighter than the arithmetic and `||`, looser than `::` and COLLATE.
  roundTrip("1 + ts AT TIME ZONE 'x' || 'y'");
  assert.equal((decode("ts AT TIME ZONE 'x' || 'y'") as { _tag: string })._tag, "BinaryExpression");
  assert.equal(
    (decode("ts AT TIME ZONE z::text") as { zone: { _tag: string } }).zone._tag,
    "CastExpression",
  );
  roundTrip("ts AT TIME ZONE 'a' AT TIME ZONE 'b'");
  roundTrip("(ts AT TIME ZONE 'a')::date", "(ts AT TIME ZONE 'a')::DATE");
  roundTrip("ts AT LOCAL AT TIME ZONE 'b'");
  assert.deepEqual(roundTrip("(a, b) overlaps (c, d)", "(a, b) OVERLAPS (c, d)"), {
    _tag: "OverlapsExpression",
    left: { _tag: "RowExpression", elements: [column("a"), column("b")], implicit: true },
    right: { _tag: "RowExpression", elements: [column("c"), column("d")], implicit: true },
  });
  roundTrip("ROW(a, b) OVERLAPS ROW(c, d) AND x");
  roundTrip("(a, b) OVERLAPS (c, d) = TRUE");
  assert.match(refused("(a, b, c) OVERLAPS (c, d)"), /left side/);
  assert.match(refused("(a, b) OVERLAPS (c, d, e)"), /right side/);
  assert.match(refused("a OVERLAPS (c, d)"), /row/);
});

test("the SQL value functions", () => {
  for (const name of ["USER", "CURRENT_ROLE", "CURRENT_CATALOG", "SYSTEM_USER", "CURRENT_SCHEMA"]) {
    assert.deepEqual(roundTrip(name.toLowerCase(), name), { _tag: "SqlValueFunction", name });
  }
  assert.deepEqual(roundTrip("current_time(2)", "CURRENT_TIME(2)"), {
    _tag: "SqlValueFunction",
    name: "CURRENT_TIME",
    precision: 2,
  });
  roundTrip("LOCALTIMESTAMP(6)");
  roundTrip("CURRENT_TIMESTAMP(0)");
  roundTrip("LOCALTIME(3)");
  refused("CURRENT_DATE(2)");
  refused("USER(2)");
  refused("CURRENT_TIME(1.5)");
  refused("CURRENT_TIME(x)");
});

// Data flow: a special call is never exact, so a fit check cannot pass because of it.
const structure = `CREATE TABLE t (id integer PRIMARY KEY, c text, d text NOT NULL, ts timestamp, n integer);`;
const flow = (sql: string): DataFlow => lastFlow(`${structure}${sql};`);
const valueOf = (expression: string): ValueExpression =>
  flow(`UPDATE t SET c = ${expression}`).assignments[0]!.value;

test("a special call assigns an opaque value over its reads", () => {
  for (const sql of [
    "substring(d FROM 2 FOR 3)",
    "trim(BOTH 'x' FROM d)",
    "overlay(d PLACING 'a' FROM 1)",
    "USER",
    "SYSTEM_USER",
    "CURRENT_ROLE",
    "CURRENT_CATALOG",
    "(ts AT TIME ZONE 'UTC')::text",
    "extract(year FROM ts)::text",
    "position('a' IN d)::text",
    "(collation for (d))::text",
    "current_time(2)::text",
  ]) {
    // A conversion of the opaque value stays over it.
    let found: ValueExpression = valueOf(sql);
    while (found._tag === "Convert") {
      found = found.value;
    }
    assert.equal(found._tag, "Opaque", sql);
  }
  assert.deepEqual(valueOf("substring(d FROM 2)"), {
    _tag: "Opaque",
    reads: [{ column: "d", table: { name: "t", schema: "public" } }],
  });
});
