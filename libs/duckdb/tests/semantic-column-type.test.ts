import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { SemanticFact, SemanticValueDomain } from "@uncutsql/core";

import { primitiveTypeNames } from "../src/codecs/type-name.ts";
import { typeName } from "../src/grammar.ts";
import { toDataType } from "../src/model/data-type.ts";
import type { DuckdbDataType } from "../src/model/data-type.ts";
import { resolveColumnType } from "../src/semantic/column-type.ts";
import type { ColumnTypeResolution } from "../src/semantic/column-type.ts";

/** The model value of a type written as SQL, as `toDatabaseSchema` produces it. */
const model = (source: string): DuckdbDataType => {
  const result = Effect.runSync(Effect.result(typeName.decode({ offset: 0, source })));
  assert.ok(Result.isSuccess(result), source);
  assert.equal(result.success.next.offset, source.length, `${source} should be read whole`);
  return toDataType(result.success.value);
};

/** The model value after a JSON round trip, the form a restored schema carries. */
const restored = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const known = <T>(value: T): SemanticFact<T> => ({ status: "known", value });

const strict = (domain: SemanticValueDomain): ColumnTypeResolution["type"] => ({
  declared: known(domain),
  enforcement: known("enforced"),
  possibleValues: known([domain]),
});

const integer = (minimum: string, maximum: string, digits: number): SemanticValueDomain => ({
  kind: "integer",
  maximum,
  minimum,
  precision: { digits, radix: 2 },
});
const decimal = (digits: number, scale: number, limit: string): SemanticValueDomain => ({
  kind: "decimal",
  maximum: limit,
  minimum: `-${limit}`,
  precision: { digits, radix: 10, scale },
});
const text = { kind: "text" } as const;
const int32 = integer("-2147483648", "2147483647", 32);
const opaque = { kind: "opaque" } as const;
const element = (domain: SemanticValueDomain) => ({ domain, nullable: true });

const intervalReason = "DuckDB INTERVAL values combine months, days and microseconds";
const unionReason = "DuckDB UNION values hold one tagged member";
const remedy = "Configure a qualified column type override in the mapper profile.";

/** SQL type, then its domain. Every primitive name appears once. */
const primitives: readonly (readonly [string, SemanticValueDomain])[] = [
  ["TINYINT", integer("-128", "127", 8)],
  ["UTINYINT", integer("0", "255", 8)],
  ["SMALLINT", integer("-32768", "32767", 16)],
  ["USMALLINT", integer("0", "65535", 16)],
  ["INTEGER", int32],
  ["UINTEGER", integer("0", "4294967295", 32)],
  ["BIGINT", integer("-9223372036854775808", "9223372036854775807", 64)],
  ["UBIGINT", integer("0", "18446744073709551615", 64)],
  [
    "HUGEINT",
    integer(
      "-170141183460469231731687303715884105728",
      "170141183460469231731687303715884105727",
      128,
    ),
  ],
  ["UHUGEINT", integer("0", "340282366920938463463374607431768211455", 128)],
  ["FLOAT", { kind: "real", precision: { digits: 24, radix: 2 } }],
  ["DOUBLE", { kind: "real", precision: { digits: 53, radix: 2 } }],
  ["BOOLEAN", { kind: "boolean" }],
  ["VARCHAR", text],
  ["UUID", text],
  ["BLOB", { kind: "binary" }],
  ["DATE", { kind: "date" }],
  ["TIME", { kind: "time" }],
  ["TIMESTAMP", { kind: "timestamp" }],
  ["TIMESTAMPTZ", { kind: "timestamp" }],
  ["INTERVAL", opaque],
];

test("the 128-bit bounds are 2^127 and 2^128 exactly", () => {
  assert.equal(String(-(2n ** 127n)), "-170141183460469231731687303715884105728");
  assert.equal(String(2n ** 127n - 1n), "170141183460469231731687303715884105727");
  assert.equal(String(2n ** 128n - 1n), "340282366920938463463374607431768211455");
});

test("every primitive name maps to its domain, enforced, from the model and restored", () => {
  assert.deepEqual(
    primitives.map(([source]) => (model(source) as { name: string }).name).toSorted(),
    [...primitiveTypeNames].toSorted(),
  );
  for (const [source, domain] of primitives) {
    for (const value of [model(source), restored(model(source))]) {
      const resolution = resolveColumnType(value);
      assert.deepEqual(resolution.type, strict(domain), source);
      assert.equal(resolution.diagnostics.length, domain.kind === "opaque" ? 1 : 0, source);
    }
  }
});

test("decimals have the precision, the scale and the bounds ∓(10^(p−s) − 10^−s)", () => {
  const cases: readonly (readonly [string, SemanticValueDomain])[] = [
    ["DECIMAL", decimal(18, 3, "999999999999999.999")],
    ["DECIMAL(5,2)", decimal(5, 2, "999.99")],
    ["DECIMAL(1,0)", decimal(1, 0, "9")],
    ["DECIMAL(1,1)", decimal(1, 1, "0.9")],
    ["DECIMAL(38,0)", decimal(38, 0, "9".repeat(38))],
    ["DECIMAL(38,38)", decimal(38, 38, `0.${"9".repeat(38)}`)],
  ];
  for (const [source, domain] of cases) {
    assert.deepEqual(resolveColumnType(restored(model(source))), {
      diagnostics: [],
      type: strict(domain),
    });
  }
});

test("enum is text with its values in order, also inside a list", () => {
  const values: SemanticValueDomain = { kind: "text", values: ["pro", "free", "Free "] };
  const cases: readonly (readonly [string, SemanticValueDomain])[] = [
    ["ENUM('pro', 'free', 'Free ')", values],
    ["ENUM('pro', 'free', 'Free ')[]", { element: element(values), kind: "list" }],
    [
      "STRUCT(p ENUM('pro', 'free', 'Free ')[2])",
      {
        fields: [{ name: "p", ...element({ element: element(values), kind: "list", length: 2 }) }],
        kind: "struct",
      },
    ],
  ];
  for (const [source, domain] of cases) {
    for (const value of [model(source), restored(model(source))]) {
      assert.deepEqual(resolveColumnType(value), { diagnostics: [], type: strict(domain) }, source);
    }
  }
});

test("nested types recurse to depth three with nullable elements", () => {
  const cases: readonly (readonly [string, SemanticValueDomain])[] = [
    ["INTEGER[]", { element: element(int32), kind: "list" }],
    ["INTEGER[3]", { element: element(int32), kind: "list", length: 3 }],
    [
      "INTEGER[3][]",
      { element: element({ element: element(int32), kind: "list", length: 3 }), kind: "list" },
    ],
    [
      'STRUCT(Ab INTEGER, "x y" VARCHAR[])',
      {
        fields: [
          { name: "Ab", ...element(int32) },
          { name: "x y", ...element({ element: element(text), kind: "list" }) },
        ],
        kind: "struct",
      },
    ],
    ["MAP(VARCHAR, INTEGER)", { key: text, kind: "map", value: element(int32) }],
    [
      "MAP(STRUCT(a INTEGER), ENUM('x')[2])",
      {
        key: { fields: [{ name: "a", ...element(int32) }], kind: "struct" },
        kind: "map",
        value: element({
          element: element({ kind: "text", values: ["x"] }),
          kind: "list",
          length: 2,
        }),
      },
    ],
    [
      "STRUCT(m MAP(INTEGER, DECIMAL(5,2)[]))[]",
      {
        element: element({
          fields: [
            {
              name: "m",
              ...element({
                key: int32,
                kind: "map",
                value: element({ element: element(decimal(5, 2, "999.99")), kind: "list" }),
              }),
            },
          ],
          kind: "struct",
        }),
        kind: "list",
      },
    ],
  ];
  for (const [source, domain] of cases) {
    for (const value of [model(source), restored(model(source))]) {
      assert.deepEqual(resolveColumnType(value), { diagnostics: [], type: strict(domain) }, source);
    }
  }
});

test("duckdb.type.opaque is one warning per column, with its paths in path order", () => {
  const cases: readonly (readonly [string, string, SemanticValueDomain])[] = [
    [
      "INTERVAL",
      `Column type INTERVAL has no semantic domain: ${intervalReason}. ${remedy}`,
      opaque,
    ],
    [
      "UNION(n INTEGER, s VARCHAR)",
      `Column type UNION(n INTEGER, s VARCHAR) has no semantic domain: ${unionReason}. ${remedy}`,
      opaque,
    ],
    [
      "STRUCT(a INTEGER, u UNION(n INTEGER, s VARCHAR))",
      `Column type STRUCT(a INTEGER, u UNION(n INTEGER, s VARCHAR)) has no semantic domain at .u: ${unionReason}. ${remedy}`,
      {
        fields: [
          { name: "a", ...element(int32) },
          { name: "u", ...element(opaque) },
        ],
        kind: "struct",
      },
    ],
    [
      "INTERVAL[]",
      `Column type INTERVAL[] has no semantic domain at []: ${intervalReason}. ${remedy}`,
      { element: element(opaque), kind: "list" },
    ],
    [
      'MAP(INTERVAL, STRUCT("b c" UNION(n INTEGER), d INTERVAL[2])[])',
      `Column type MAP(INTERVAL, STRUCT("b c" UNION(n INTEGER), d INTERVAL[2])[]) has no semantic domain at {key}: ${intervalReason}; at {value}[]."b c": ${unionReason}; at {value}[].d[]: ${intervalReason}. ${remedy}`,
      {
        key: opaque,
        kind: "map",
        value: element({
          element: element({
            fields: [
              { name: "b c", ...element(opaque) },
              { name: "d", ...element({ element: element(opaque), kind: "list", length: 2 }) },
            ],
            kind: "struct",
          }),
          kind: "list",
        }),
      },
    ],
  ];
  for (const [source, message, domain] of cases) {
    assert.deepEqual(
      resolveColumnType(restored(model(source))),
      {
        diagnostics: [{ code: "duckdb.type.opaque", message, severity: "warning" }],
        type: strict(domain),
      },
      source,
    );
  }
});

test("duckdb.type.invalid is an error with unknown facts", () => {
  const unknownType = {
    declared: { status: "unknown" },
    enforcement: { status: "unknown" },
    possibleValues: { status: "unknown" },
  };
  const invalid: readonly unknown[] = [
    null,
    undefined,
    "integer",
    { name: "int" },
    { name: "INTEGER" },
    { name: "integer", unsigned: true },
    { name: "decimal", precision: 39, scale: 0 },
    { name: "decimal", precision: 5, scale: 6 },
    { name: "decimal", precision: 5 },
    { element: { name: "integer" }, length: 0, name: "array" },
    { element: { name: "bogus" }, name: "list" },
    { fields: [], name: "struct" },
    { fields: [{ key: "A", name: "A", type: { name: "integer" } }], name: "struct" },
    { fields: { a: { name: "integer" } }, name: "struct" },
    { name: "enum", values: [] },
    { key: { name: "varchar" }, name: "map" },
  ];
  for (const value of invalid) {
    const resolution = resolveColumnType(value);
    assert.deepEqual(resolution.type, unknownType, JSON.stringify(value));
    assert.equal(resolution.diagnostics.length, 1);
    const [diagnostic] = resolution.diagnostics;
    assert.equal(diagnostic?.code, "duckdb.type.invalid");
    assert.equal(diagnostic?.severity, "error");
    assert.match(
      diagnostic?.message ?? "",
      /^Column type is invalid: .+\. Correct the column type declaration\.$/,
    );
  }
  assert.equal(
    resolveColumnType(null).diagnostics[0]?.message,
    "Column type is invalid: the column data type is missing. Correct the column type declaration.",
  );
});

test("the resolver reads only dataType and returns equal results for equal inputs", () => {
  const value = model("STRUCT(a INTEGER, u UNION(n INTEGER))[]");
  const frozen = restored(value);
  assert.deepEqual(resolveColumnType(value), resolveColumnType(frozen));
  assert.deepEqual(frozen, restored(value));
});
