// Value domains and fit outcomes (ADR 0048 Decision 7).
import assert from "node:assert/strict";
import { test } from "node:test";

import { superficiallyEqual } from "../src/data-flow.ts";
import { domainOf, fitsInto, writtenValue } from "../src/index.ts";
import type {
  ColumnDomain,
  Condition,
  DataFlow,
  SemanticValueDomain,
  ValueDomain,
  ValueExpression,
} from "../src/index.ts";

const integer = (minimum?: string, maximum = minimum): SemanticValueDomain => ({
  kind: "integer",
  ...(minimum === undefined ? {} : { minimum }),
  ...(maximum === undefined ? {} : { maximum }),
});
const decimal = (digits: number, scale: number): SemanticValueDomain => ({
  kind: "decimal",
  precision: { digits, radix: 10, scale },
});
const real = (digits: number): SemanticValueDomain => ({
  kind: "real",
  precision: { digits, radix: 2 },
});
const anyText: SemanticValueDomain = { kind: "text" };
const short = (maxLength: number): SemanticValueDomain => ({ kind: "text", maxLength });
const labels = (...values: string[]): SemanticValueDomain => ({ kind: "text", values });

const of = (...values: SemanticValueDomain[]): ValueDomain => ({ null: "never", values });
type Into = "anything" | SemanticValueDomain | readonly SemanticValueDomain[];
const column = (into: Into, nullable = true): ColumnDomain => ({
  nullable,
  values: into === "anything" ? into : [into].flat(),
});
const fit = (value: SemanticValueDomain, into: Into) => fitsInto(of(value), column(into))._tag;

const cases = (
  list: readonly (readonly [SemanticValueDomain, SemanticValueDomain, string])[],
): void => {
  for (const [value, into, outcome] of list) {
    assert.equal(fit(value, into), outcome, JSON.stringify([value, into]));
  }
};

test("numeric bounds are compared exactly, and disjoint ones never fit", () => {
  const big = integer("-9223372036854775808", "9223372036854775807");
  cases([
    [integer("9223372036854775807"), big, "Fits"],
    [integer("9223372036854775808"), big, "NeverFits"],
    [integer("-9223372036854775809"), big, "NeverFits"],
    [integer("0", "9223372036854775808"), big, "MayNotFit"],
    [integer(), big, "MayNotFit"],
    [integer("5"), integer(), "Fits"],
    [{ kind: "decimal", maximum: "0.10", minimum: "0.10" }, integer("0", "1"), "MayNotFit"],
    [
      { kind: "decimal", maximum: "1.0000000000000000001", minimum: "1.0000000000000000001" },
      { kind: "decimal", maximum: "1", minimum: "0" },
      "NeverFits",
    ],
    [integer("-0"), integer("0", "1e1"), "Fits"],
    [integer("-3"), integer("-2", "-1"), "NeverFits"],
  ]);
});

test("precision and scale must be within the column's", () => {
  cases([
    [decimal(5, 2), decimal(10, 2), "Fits"],
    [decimal(5, 0), decimal(5, 2), "MayNotFit"],
    [decimal(10, 4), decimal(10, 2), "MayNotFit"],
    [{ kind: "decimal" }, decimal(10, 2), "MayNotFit"],
    [integer("1"), decimal(10, 2), "MayNotFit"],
    [integer("1"), { kind: "decimal" }, "Fits"],
    [{ kind: "decimal" }, integer(), "MayNotFit"],
    [integer(), real(53), "MayNotFit"],
    [real(24), real(53), "Fits"],
    [real(53), real(24), "MayNotFit"],
    [{ kind: "real" }, real(24), "MayNotFit"],
  ]);
});

test("text values and lengths, enum labels included", () => {
  cases([
    [labels("a", "b"), labels("a", "b", "c"), "Fits"],
    [labels("a", "z"), labels("a"), "MayNotFit"],
    [labels("z"), labels("a"), "NeverFits"],
    [anyText, labels("a"), "MayNotFit"],
    [short(1), labels("a"), "MayNotFit"],
    [labels("a"), anyText, "Fits"],
    [short(50), short(255), "Fits"],
    [short(255), short(50), "MayNotFit"],
    [anyText, short(50), "MayNotFit"],
    // Characters are code points.
    [labels("😀😀"), short(2), "Fits"],
    [labels("abc", "abcd"), short(2), "NeverFits"],
    [labels("a", "abcd"), short(2), "MayNotFit"],
  ]);
});

test("other kinds, nested types, opaque and anything", () => {
  const list = (nullable: boolean): SemanticValueDomain => ({
    element: { domain: integer(), nullable },
    kind: "list",
  });
  const struct: SemanticValueDomain = {
    fields: [{ domain: anyText, name: "a", nullable: true }],
    kind: "struct",
  };
  const map: SemanticValueDomain = {
    key: anyText,
    kind: "map",
    value: { domain: anyText, nullable: true },
  };
  cases([
    [{ kind: "date" }, { kind: "date" }, "Fits"],
    [anyText, integer(), "NeverFits"],
    [{ kind: "boolean" }, anyText, "NeverFits"],
    [list(false), list(false), "Fits"],
    [list(false), list(true), "MayNotFit"],
    [struct, struct, "Fits"],
    [map, map, "Fits"],
    [map, struct, "NeverFits"],
    [{ kind: "opaque" }, integer(), "MayNotFit"],
    [anyText, { kind: "opaque" }, "Fits"],
  ]);
  assert.equal(fit(map, "anything"), "Fits");
  assert.equal(fitsInto({ null: "never", values: "anything" }, column(anyText))._tag, "MayNotFit");
});

test("NULL is never, maybe or always", () => {
  const required = column(integer(), false);
  const tag = (value: ValueDomain, into = required) => fitsInto(value, into)._tag;
  assert.equal(tag({ null: "always", values: [] }), "NeverFits");
  assert.equal(tag({ null: "always", values: [] }, column(integer())), "Fits");
  assert.equal(tag({ null: "maybe", values: [integer()] }), "MayNotFit");
  assert.equal(tag({ null: "maybe", values: "anything" }), "MayNotFit");
  // No possible value fits: NULL is refused and the rest is disjoint.
  assert.equal(tag({ null: "maybe", values: [anyText] }), "NeverFits");
  assert.equal(tag({ null: "maybe", values: [anyText] }, column(integer())), "MayNotFit");
  assert.equal(tag(of(anyText, integer())), "MayNotFit");
});

test("an outcome says why", () => {
  assert.deepEqual(fitsInto(of(labels("12abc")), column(integer("0", "9"))), {
    _tag: "NeverFits",
    reason: "it is text '12abc', and the column holds integer from 0 up to 9",
  });
  assert.deepEqual(fitsInto(of(anyText), column(short(5))), {
    _tag: "MayNotFit",
    reason: "it may be text, and the column holds text of at most 5 characters",
  });
});

const users = { name: "users" };
const read: ValueExpression = { _tag: "Column", column: "name", table: users };
const absent: ValueExpression = { _tag: "Null" };
const literal = (value: string, domain: SemanticValueDomain): ValueExpression => ({
  _tag: "Literal",
  domain,
  value,
});
const number = (value: string) => literal(value, integer(value));
const call = (name: string, ...args: ValueExpression[]): ValueExpression => ({
  _tag: "Call",
  args,
  function: name,
  mayError: false,
  volatile: false,
});
const convert = (
  value: ValueExpression,
  failure: "error" | "null" | "garbage",
  domain?: SemanticValueDomain,
): ValueExpression => ({
  _tag: "Convert",
  ...(domain ? { domain } : {}),
  failure,
  from: "text",
  kind: "explicit",
  mayError: false,
  to: "integer",
  value,
});
const holds = (held: ValueDomain) => (value: ValueExpression) => domainOf(value, () => held);
const nameDomain = holds({ null: "maybe", values: [short(10)] });
const required = holds(of(short(10)));

test("columns, constants and unmodeled values", () => {
  const anything = { null: "maybe", values: "anything" };
  assert.deepEqual(nameDomain(read), { null: "maybe", values: [short(10)] });
  assert.deepEqual(
    domainOf(read, () => undefined),
    anything,
  );
  assert.deepEqual(nameDomain(absent), { null: "always", values: [] });
  assert.deepEqual(nameDomain(number("3")), of(integer("3")));
  // No domain is derived from the JavaScript value.
  assert.deepEqual(nameDomain({ _tag: "Literal", value: 3 }), {
    null: "never",
    values: "anything",
  });
  assert.deepEqual(nameDomain({ _tag: "Opaque", reads: [] }), anything);
});

test("a conversion that yields garbage keeps what went in", () => {
  assert.deepEqual(required(convert(read, "error", integer())), of(integer()));
  assert.deepEqual(required(convert(read, "garbage", integer())), of(integer(), short(10)));
  assert.deepEqual(required(convert(read, "null", integer())), {
    null: "maybe",
    values: [integer()],
  });
  assert.equal(required(convert(read, "error")).values, "anything");
  assert.equal(nameDomain(convert(absent, "null", integer())).null, "always");
  assert.equal(
    fitsInto(required(convert(read, "garbage", integer())), column(integer()))._tag,
    "MayNotFit",
  );
});

test("the core function table", () => {
  for (const name of ["lower", "upper", "trim", "ltrim", "rtrim"]) {
    assert.deepEqual(nameDomain(call(name, read)), { null: "maybe", values: [short(10)] }, name);
    assert.deepEqual(required(call(name, read)), of(short(10)), name);
  }
  assert.deepEqual(required(call("substr", read, number("1"))), of(short(10)));
  assert.deepEqual(required(call("substr", read, number("1"), number("4"))), of(short(4)));
  assert.deepEqual(required(call("substr", read, number("1"), number("40"))), of(short(10)));
  assert.deepEqual(required(call("substr", read, number("1"), number("-1"))), of(short(10)));
  assert.deepEqual(required(call("substr", read, number("1"), number("0"))), of(labels("")));
  assert.deepEqual(required(call("length", read)), of({ kind: "integer", minimum: "0" }));
  assert.deepEqual(required(call("concat", read, literal("ab", labels("ab")))), of(short(12)));
  assert.deepEqual(required(call("concat", read, { _tag: "Opaque", reads: [] })), {
    null: "maybe",
    values: [anyText],
  });
  assert.equal(required(call("concat", read, absent)).null, "always");
  assert.deepEqual(nameDomain(call("coalesce", read, number("1"))), of(short(10), integer("1")));
  assert.equal(nameDomain(call("coalesce", read, read)).null, "maybe");
  assert.deepEqual(nameDomain(call("coalesce", absent, absent)), { null: "always", values: [] });
  assert.deepEqual(required(call("nullif", read, read)), { null: "maybe", values: [short(10)] });
  assert.deepEqual(nameDomain(call("identity")), { null: "never", values: "anything" });
  assert.deepEqual(required(call("soundex", read)), { null: "maybe", values: "anything" });
});

test("a Case may be any of its results", () => {
  const when = { _tag: "IsNull" as const, negated: false, value: read };
  const choose = (then: ValueExpression, otherwise: ValueExpression): ValueExpression => ({
    _tag: "Case",
    // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
    branches: [{ then, when }],
    else: otherwise,
  });
  assert.deepEqual(required(choose(number("1"), read)), of(integer("1"), short(10)));
  assert.deepEqual(required(choose(absent, number("1"))), {
    null: "maybe",
    values: [integer("1")],
  });
  assert.equal(required(choose(absent, absent)).null, "always");
  assert.equal(required(choose(read, { _tag: "Opaque", reads: [] })).values, "anything");
});

test("domains do not make two flows differ", () => {
  const flow = (value: ValueExpression, domains?: DataFlow["domains"]): DataFlow => ({
    _tag: "DataFlow",
    assignments: [{ column: "name", value }],
    ...(domains ? { domains } : {}),
    mayAbort: false,
    reads: [],
    rows: { shape: { _tag: "Total" }, sources: [users] },
    sideWrites: [],
    statement: 0,
    target: users,
    write: "update",
  });
  assert.ok(
    superficiallyEqual(
      flow(literal("a", labels("a")), { reads: [], targets: [] }),
      flow({ _tag: "Literal", value: "a" }),
    ),
  );
});

test("a labelled domain fits the same label or none, and labels prove no disjointness", () => {
  const jsonb: SemanticValueDomain = { class: "pg:jsonb", kind: "json" };
  const uuid: SemanticValueDomain = { class: "pg:uuid", kind: "text", maxLength: 36 };
  cases([
    [jsonb, { kind: "json" }, "Fits"],
    [{ kind: "json" }, jsonb, "MayNotFit"],
    [jsonb, jsonb, "Fits"],
    [{ class: "other", kind: "json" }, jsonb, "MayNotFit"],
    [uuid, anyText, "Fits"],
    [anyText, uuid, "MayNotFit"],
    [{ class: "pg:uuid", kind: "text", values: ["a"] }, uuid, "Fits"],
    [labels("a"), uuid, "MayNotFit"],
  ]);
});

test("finer fractional digits may not fit a coarser column", () => {
  const time = (fractionalDigits?: number): SemanticValueDomain => ({
    kind: "time",
    ...(fractionalDigits === undefined ? {} : { fractionalDigits }),
  });
  cases([
    [time(6), time(3), "MayNotFit"],
    [time(3), time(6), "Fits"],
    [time(3), time(), "Fits"],
    [time(), time(3), "MayNotFit"],
  ]);
});

test("a labelled opaque column is a nominal domain", () => {
  const interval = (fractionalDigits: number, label = "pg:interval"): SemanticValueDomain => ({
    class: label,
    fractionalDigits,
    kind: "opaque",
  });
  cases([
    [interval(3), interval(6), "Fits"],
    [interval(6), interval(3), "MayNotFit"],
    [interval(3, "other"), interval(6), "MayNotFit"],
    [{ kind: "opaque" }, interval(6), "MayNotFit"],
    [anyText, interval(6), "NeverFits"],
  ]);
  assert.deepEqual(fitsInto(of(interval(6)), column(interval(3))), {
    _tag: "MayNotFit",
    reason:
      "it may be opaque with at most 6 fractional digits (pg:interval), and the column holds opaque with at most 3 fractional digits (pg:interval)",
  });
});

test("a column may list several domains", () => {
  const listed = [integer(), short(3)];
  assert.equal(fit(integer("1"), listed), "Fits");
  assert.equal(fit(short(2), listed), "Fits");
  assert.equal(fit(short(9), listed), "MayNotFit");
  assert.equal(fit({ kind: "boolean" }, listed), "NeverFits");
  assert.equal(fit(labels("long"), listed), "NeverFits");
  assert.equal(fitsInto(of(integer("1"), short(2)), column(listed))._tag, "Fits");
  // An unlabelled opaque domain in the list makes it anything.
  assert.equal(fit({ kind: "boolean" }, [integer(), { kind: "opaque" }]), "Fits");
});

test("a non-finite value must be one the column keeps", () => {
  const all = ["NaN", "Infinity", "-Infinity"] as const;
  const numeric = (
    kind: "decimal" | "real",
    nonFinite?: readonly ("NaN" | "Infinity" | "-Infinity")[],
    precision: { digits: number; radix: 2 | 10; scale?: number } = {
      digits: kind === "real" ? 53 : 12,
      radix: kind === "real" ? 2 : 10,
      ...(kind === "decimal" ? { scale: 2 } : {}),
    },
  ): SemanticValueDomain => ({ kind, precision, ...(nonFinite ? { nonFinite } : {}) });
  const decimal12 = numeric("decimal", ["NaN"]);
  assert.deepEqual(fitsInto(of(numeric("real", [...all])), column(decimal12)), {
    _tag: "MayNotFit",
    reason:
      "it may be real(53) including NaN, Infinity and -Infinity, and the column holds decimal(12,2) including NaN",
  });
  assert.deepEqual(fitsInto(of(numeric("decimal", [...all])), column(decimal12)), {
    _tag: "MayNotFit",
    reason:
      "it may be decimal(12,2) including NaN, Infinity and -Infinity, and the column holds decimal(12,2) including NaN",
  });
  assert.equal(fit(numeric("decimal", ["NaN"]), numeric("decimal", [...all])), "Fits");
  assert.equal(
    fit(numeric("real", [...all], { digits: 24, radix: 2 }), numeric("real", [...all])),
    "Fits",
  );
  // An integer keeps no non-finite values, so the column's list does not change its outcome.
  const counted: SemanticValueDomain = {
    kind: "integer",
    maximum: "5",
    minimum: "5",
    precision: { digits: 10, radix: 10, scale: 0 },
  };
  assert.equal(fit(counted, decimal12), fit(counted, numeric("decimal", undefined)));
  assert.equal(fit(counted, decimal12), "Fits");
});

test("domain checks: a failing literal never fits, a passing one fits, an unknown one may not", () => {
  const value = { ...writtenValue, _tag: "Column" } as const;
  const lit = (item: string | number): ValueExpression => ({ _tag: "Literal", value: item });
  const positive: Condition = { _tag: "Compare", left: value, op: ">", right: lit(0) };
  const letters = labels("a", "b");
  const checked = (checks: readonly Condition[], nullable = true): ColumnDomain => ({
    checks,
    nullable,
    values: "anything",
  });
  const outcome = (domain: ValueDomain, checks: readonly Condition[], nullable = true) =>
    fitsInto(domain, checked(checks, nullable))._tag;
  assert.equal(outcome(of(integer("-1")), [positive]), "NeverFits");
  assert.equal(outcome(of(integer("0")), [positive]), "NeverFits");
  assert.equal(outcome(of(integer("5")), [positive]), "Fits");
  assert.equal(outcome(of(integer("-5", "5")), [positive]), "MayNotFit");
  assert.equal(outcome({ null: "never", values: "anything" }, [positive]), "MayNotFit");
  // A literal on the left is the same comparison turned around.
  assert.equal(
    outcome(of(integer("5")), [{ _tag: "Compare", left: lit(10), op: ">", right: value }]),
    "Fits",
  );
  assert.equal(
    outcome(of(integer("50")), [{ _tag: "Compare", left: lit(10), op: ">", right: value }]),
    "NeverFits",
  );
  // An opaque check is never proven.
  assert.equal(outcome(of(integer("5")), [{ _tag: "OpaqueCondition", reads: [] }]), "MayNotFit");
  // Every check must pass; one that fails is enough.
  assert.equal(
    outcome(of(integer("5")), [positive, { _tag: "OpaqueCondition", reads: [] }]),
    "MayNotFit",
  );
  assert.equal(
    outcome(of(integer("-5")), [positive, { _tag: "OpaqueCondition", reads: [] }]),
    "NeverFits",
  );
  // Text: equality only.
  const isA: Condition = { _tag: "Compare", left: value, op: "=", right: lit("a") };
  assert.equal(outcome(of(labels("a")), [isA]), "Fits");
  assert.equal(outcome(of(labels("b")), [isA]), "NeverFits");
  assert.equal(outcome(of(letters), [isA]), "MayNotFit");
  assert.equal(outcome(of(anyText), [isA]), "MayNotFit");
  assert.equal(
    outcome(of(labels("b")), [{ _tag: "Compare", left: value, op: "<", right: lit("a") }]),
    "MayNotFit",
  );
  // NULL passes a comparison but not `IS NOT NULL`.
  const aNull: ValueDomain = { null: "always", values: [] };
  assert.equal(outcome(aNull, [positive]), "Fits");
  assert.equal(outcome(aNull, [{ _tag: "IsNull", negated: true, value }]), "NeverFits");
  assert.equal(outcome({ null: "maybe", values: [integer("5")] }, [positive]), "Fits");
  assert.equal(
    outcome({ null: "maybe", values: [integer("5")] }, [{ _tag: "IsNull", negated: true, value }]),
    "MayNotFit",
  );
  // A failing literal into a column that refuses NULL still never fits; a NULL cannot rescue it.
  assert.equal(outcome({ null: "maybe", values: [integer("-5")] }, [positive], false), "NeverFits");
  assert.equal(outcome({ null: "maybe", values: [integer("-5")] }, [positive]), "MayNotFit");
  // Not, And and Or follow SQL's three values.
  assert.equal(outcome(of(integer("-1")), [{ _tag: "Not", condition: positive }]), "Fits");
  assert.equal(
    outcome(of(integer("-1")), [{ _tag: "Or", conditions: [positive, isA] }]),
    "MayNotFit",
  );
  // No checks: the outcome is the column values' alone.
  assert.equal(fitsInto(of(integer("-1")), column("anything"))._tag, "Fits");
});

// MYF-05 (ADR 0065 Decision 3.5): statement-local read versions in domains.

test("a column read forwards its version class to the lookup", () => {
  const seen: unknown[] = [];
  const lookup = (ref: unknown) => {
    seen.push(ref);
    return of(short(10));
  };
  const at = (version?: number): ValueExpression => ({
    _tag: "Column",
    column: "name",
    table: users,
    ...(version === undefined ? {} : { version }),
  });
  // Absent and 0 share the input key: the canonical ref carries no version.
  assert.deepEqual(domainOf(at(), lookup), of(short(10)));
  assert.deepEqual(domainOf(at(0), lookup), of(short(10)));
  assert.deepEqual(seen, [
    { column: "name", table: users },
    { column: "name", table: users },
  ]);
  // A positive version keeps its ordinal, as a canonical ref.
  seen.length = 0;
  assert.deepEqual(domainOf(at(2), lookup), of(short(10)));
  assert.deepEqual(seen, [{ column: "name", table: users, version: 2 }]);
  // A malformed version is anything without a lookup.
  seen.length = 0;
  assert.deepEqual(domainOf(at(-1), lookup), { null: "maybe", values: "anything" });
  assert.deepEqual(domainOf(at(1.5), lookup), { null: "maybe", values: "anything" });
  assert.deepEqual(seen, []);
});

test("a domain CHECK reads the written value at the input version only", () => {
  const lit = (item: string | number): ValueExpression => ({ _tag: "Literal", value: item });
  const written = (version?: number): ValueExpression => ({
    _tag: "Column",
    ...writtenValue,
    ...(version === undefined ? {} : { version }),
  });
  const outcome = (domain: ValueDomain, checks: readonly Condition[]) =>
    fitsInto(domain, { checks, nullable: true, values: "anything" })._tag;
  const greater = (version?: number): Condition => ({
    _tag: "Compare",
    left: written(version),
    op: ">",
    right: lit(0),
  });
  // Absent and 0 are the written value, as before versions.
  assert.equal(outcome(of(integer("5")), [greater()]), "Fits");
  assert.equal(outcome(of(integer("5")), [greater(0)]), "Fits");
  assert.equal(outcome(of(integer("-1")), [greater(0)]), "NeverFits");
  // A positive or malformed version reads statement-local content: the check is not proven.
  assert.equal(outcome(of(integer("5")), [greater(1)]), "MayNotFit");
  assert.equal(outcome(of(integer("-1")), [greater(1)]), "MayNotFit");
  assert.equal(outcome(of(integer("5")), [greater(-1)]), "MayNotFit");
  const notNull = (version?: number): Condition => ({
    _tag: "IsNull",
    negated: true,
    value: written(version),
  });
  assert.equal(outcome({ null: "always", values: [] }, [notNull()]), "NeverFits");
  assert.equal(outcome({ null: "always", values: [] }, [notNull(0)]), "NeverFits");
  assert.equal(outcome({ null: "always", values: [] }, [notNull(1)]), "MayNotFit");
});
