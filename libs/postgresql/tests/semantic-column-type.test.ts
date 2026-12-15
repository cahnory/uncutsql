import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { SemanticFact, SemanticValueDomain } from "@uncutsql/core";

import { typeName, typeNames } from "../src/codecs/type-name.ts";
import type { TypeName } from "../src/codecs/type-name.ts";
import { toDataType } from "../src/model/data-type.ts";
import type { DataType, DataTypeName } from "../src/model/data-type.ts";
import { resolveColumnType } from "../src/semantic/column-type.ts";
import type { ColumnTypeResolution } from "../src/semantic/column-type.ts";

const codec = typeName();

const decode = (source: string): TypeName => {
  const result = Effect.runSync(Effect.result(codec.decode({ offset: 0, source })));
  assert.ok(Result.isSuccess(result), source);
  assert.equal(result.success.next.offset, source.length, `${source} should be read whole`);
  return result.success.value;
};

/** The model value of a type written as SQL, as `toDatabaseSchema` produces it. */
const model = (source: string): DataType => {
  const result = toDataType(decode(source));
  assert.ok(Result.isSuccess(result), source);
  return result.success;
};

/** The model value after a JSON round trip, the form a restored schema carries. */
const restored = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const known = <T>(value: T): SemanticFact<T> => ({ status: "known", value });
const unknown = { status: "unknown" };

const integer16 = {
  kind: "integer",
  maximum: "32767",
  minimum: "-32768",
  precision: { digits: 16, radix: 2 },
} as const;
const integer32 = {
  kind: "integer",
  maximum: "2147483647",
  minimum: "-2147483648",
  precision: { digits: 32, radix: 2 },
} as const;
const integer64 = {
  kind: "integer",
  maximum: "9223372036854775807",
  minimum: "-9223372036854775808",
  precision: { digits: 64, radix: 2 },
} as const;
const nonFinite = ["NaN", "Infinity", "-Infinity"] as const;
const real24 = { kind: "real", nonFinite, precision: { digits: 24, radix: 2 } } as const;
const real53 = { kind: "real", nonFinite, precision: { digits: 53, radix: 2 } } as const;
const decimal = (digits: number, scale: number) =>
  ({ kind: "decimal", nonFinite: ["NaN"], precision: { digits, radix: 10, scale } }) as const;
const text = { kind: "text" } as const;
const temporalDomain = (kind: "time" | "timestamp", label: string, fractionalDigits = 6) =>
  ({ class: `postgresql:${label}`, fractionalDigits, kind }) as const;
const json = { kind: "json" } as const;

const expectedResolution = (domain: SemanticValueDomain): ColumnTypeResolution => ({
  diagnostics: [],
  type: {
    declared: known(domain),
    enforcement: known("enforced"),
    possibleValues: known([domain]),
  },
});

/** Every name with its ADR 0005 domain, bare and with the modifiers that change it. */
const cases: readonly (readonly [string, SemanticValueDomain])[] = [
  ["smallint", integer16],
  ["integer", integer32],
  ["bigint", integer64],
  ["numeric", { kind: "decimal", nonFinite }],
  ["numeric(5)", decimal(5, 0)],
  ["numeric(10)", decimal(10, 0)],
  ["numeric(10,2)", decimal(10, 2)],
  ["numeric(12,2)", decimal(12, 2)],
  ["real", real24],
  ["double precision", real53],
  ["text", text],
  ["character varying", text],
  ["character varying(20)", { kind: "text", maxLength: 20 }],
  ["character", { kind: "text", maxLength: 1 }],
  ["character(3)", { kind: "text", maxLength: 3 }],
  ["uuid", { class: "postgresql:uuid", kind: "text", maxLength: 36 }],
  ["boolean", { kind: "boolean" }],
  ["bytea", { kind: "binary" }],
  ["date", { kind: "date" }],
  ["time without time zone", temporalDomain("time", "time")],
  ["time(3) without time zone", temporalDomain("time", "time", 3)],
  ["time with time zone", temporalDomain("time", "timetz")],
  ["time(6) with time zone", temporalDomain("time", "timetz")],
  ["timestamp without time zone", temporalDomain("timestamp", "timestamp")],
  ["timestamp(2) without time zone", temporalDomain("timestamp", "timestamp", 2)],
  ["timestamp with time zone", temporalDomain("timestamp", "timestamptz")],
  ["timestamp(0) with time zone", temporalDomain("timestamp", "timestamptz", 0)],
  ["json", json],
  ["jsonb", { class: "postgresql:jsonb", kind: "json" }],
];

test("every DataTypeName resolves to its ADR 0005 domain, bare and with modifiers", () => {
  for (const [source, domain] of cases) {
    assert.deepEqual(
      resolveColumnType(restored(model(source))),
      expectedResolution(domain),
      source,
    );
    assert.deepEqual(resolveColumnType(model(source)), expectedResolution(domain), source);
  }
});

const intervalSources = [
  ["interval", 6],
  ["interval(3)", 3],
] as const;

const opaqueSources = [
  "int4range",
  "int8range",
  "numrange",
  "tsrange",
  "tstzrange",
  "daterange",
  "int4multirange",
  "int8multirange",
  "nummultirange",
  "tsmultirange",
  "tstzmultirange",
  "datemultirange",
  "tsvector",
] as const;

test("range, multirange and tsvector columns are labelled text of any content", () => {
  for (const source of opaqueSources) {
    const domain = { class: `postgresql:${source}`, kind: "text" } as const;
    assert.deepEqual(
      resolveColumnType(restored(model(source))),
      expectedResolution(domain),
      source,
    );
  }
});

/** The types whose values the model does not interpret: the source, and the label of its domain. */
const nominalSources: readonly (readonly [string, string])[] = [
  ...[
    "bpchar",
    "name",
    "money",
    "point",
    "line",
    "lseg",
    "box",
    "path",
    "polygon",
    "circle",
    "inet",
    "cidr",
    "macaddr",
    "macaddr8",
    "tsquery",
    "xml",
    "jsonpath",
    "oid",
    "regclass",
    "regcollation",
    "regconfig",
    "regdictionary",
    "regnamespace",
    "regoper",
    "regoperator",
    "regproc",
    "regprocedure",
    "regrole",
    "regtype",
    "xid",
    "xid8",
    "cid",
    "tid",
    "pg_lsn",
    "pg_snapshot",
    "txid_snapshot",
    "aclitem",
    "gtsvector",
    "int2vector",
    "oidvector",
    "pg_node_tree",
    "pg_ndistinct",
    "pg_dependencies",
    "pg_mcv_list",
    "pg_brin_bloom_summary",
    "pg_brin_minmax_multi_summary",
    "refcursor",
    "pg_class",
    "pg_stat_activity",
  ].map((name): readonly [string, string] => [name, name]),
  ["bit", "bit"],
  ["bit(8)", "bit"],
  ["pg_catalog.bit", "bit"],
  ["bit varying(8)", "varbit"],
  ["bit varying", "varbit"],
  ['"char"', "char"],
  ["numeric(2, -3)", "numeric"],
];

/** What `pg` returns as a number or an object, and the catalog row types: no text domain. */
const unmapped = new Set(["oid", "point", "circle", "numeric", "pg_class", "pg_stat_activity"]);

test("every other column type is a labelled text, or a labelled value of any content", () => {
  for (const [source, label] of nominalSources) {
    const opaque = unmapped.has(label);
    const domain = opaque
      ? ({ class: `postgresql:${label}`, kind: "opaque" } as const)
      : ({ class: `postgresql:${label}`, kind: "text" } as const);
    const resolution = resolveColumnType(restored(model(source)));
    assert.deepEqual(resolution.type.declared, known(domain), source);
    assert.deepEqual(
      resolution.diagnostics.map(({ code }) => code),
      opaque ? ["postgresql.type.opaque"] : [],
      source,
    );
  }
});

test("interval with fields is labelled, and its warning names the fields as format_type does", () => {
  for (const [source, formatted, fractionalDigits] of [
    ["interval year", "interval year", 6],
    ["interval day to second(3)", "interval day to second(3)", 3],
    ["interval hour to minute", "interval hour to minute", 6],
  ] as const) {
    const resolution = resolveColumnType(restored(model(source)));
    const domain = { class: "postgresql:interval", fractionalDigits, kind: "opaque" } as const;
    assert.deepEqual(resolution.type.declared, known(domain), source);
    assert.ok(resolution.diagnostics[0]!.message.includes(`Column type ${formatted} has`), source);
  }
});

test("the table covers every DataTypeName except float", () => {
  const covered = new Set([
    ...cases.map(([source]) => model(source).name),
    ...intervalSources.map(([source]) => model(source).name),
    ...opaqueSources.map((source) => model(source).name),
    ...nominalSources.map(([source]) => model(source).name),
  ]);
  const names: readonly DataTypeName[] = typeNames.filter(
    (name): name is DataTypeName => name !== "float",
  );
  assert.deepEqual(
    names.filter((name) => !covered.has(name)),
    [],
  );
});

test("float(p) resolves through the normalized model value", () => {
  assert.deepEqual(resolveColumnType(model("float")), expectedResolution(real53));
  for (const source of ["float(1)", "float(24)"]) {
    assert.deepEqual(resolveColumnType(model(source)), expectedResolution(real24), source);
  }
  for (const source of ["float(25)", "float(53)"]) {
    assert.deepEqual(resolveColumnType(model(source)), expectedResolution(real53), source);
  }
});

test("interval is opaque with a warning that names the formatted type", () => {
  for (const [formatted, fractionalDigits] of intervalSources) {
    const resolution = resolveColumnType(restored(model(formatted)));
    const domain = { class: "postgresql:interval", fractionalDigits, kind: "opaque" } as const;
    assert.deepEqual(resolution.type, {
      declared: known<SemanticValueDomain>(domain),
      enforcement: known("enforced"),
      possibleValues: known<readonly SemanticValueDomain[]>([domain]),
    });
    assert.deepEqual(resolution.diagnostics, [
      {
        code: "postgresql.type.opaque",
        message: `Column type ${formatted} has no semantic domain. Configure a qualified column type override in the mapper profile.`,
        severity: "warning",
      },
    ]);
  }
});

test("one- and two-dimensional arrays are opaque, whatever the element type", () => {
  for (const [source, formatted] of [
    ["integer[]", "integer[]"],
    ["integer[3]", "integer[]"],
    ["integer[][]", "integer[][]"],
    ["text[]", "text[]"],
    ["numeric(10,2)[]", "numeric(10,2)[]"],
    ["json[][]", "json[][]"],
  ] as const) {
    const resolution = resolveColumnType(restored(model(source)));
    assert.deepEqual(resolution.type.declared, known({ kind: "opaque" }), source);
    assert.deepEqual(
      resolution.diagnostics.map(({ code, severity }) => [code, severity]),
      [["postgresql.type.opaque", "warning"]],
      source,
    );
    assert.ok(
      resolution.diagnostics[0]?.message.includes(`Column type ${formatted} has`),
      `${source}: ${resolution.diagnostics[0]?.message}`,
    );
  }
});

const invalid: readonly unknown[] = [
  null,
  undefined,
  "integer",
  {},
  { name: "nope" },
  { name: "float" },
  { extra: true, name: "integer" },
  { modifiers: [1], name: "integer" },
  { modifiers: [], name: "numeric" },
  { modifiers: [1001, 0], name: "numeric" },
  { dimensions: 0, name: "integer" },
  { modifiers: [7], name: "timestamp with time zone" },
];

test("invalid and null data types resolve to unknown facts with an error", () => {
  for (const value of invalid) {
    const resolution = resolveColumnType(value);
    assert.deepEqual(
      resolution.type,
      {
        declared: unknown,
        enforcement: unknown,
        possibleValues: unknown,
      },
      String(JSON.stringify(value)),
    );
    assert.deepEqual(
      resolution.diagnostics.map(({ code, severity }) => [code, severity]),
      [["postgresql.type.invalid", "error"]],
      String(JSON.stringify(value)),
    );
  }
  assert.equal(
    resolveColumnType(null).diagnostics[0]?.message,
    "Column type is invalid: the column data type is missing. Correct the column type declaration.",
  );
});

test("a domain column resolves to the domain of its base type, through a chain and as an array", () => {
  const domain = (name: string, base: unknown) => ({
    definition: { "postgresql:type": base },
    identity: { name, schema: "public" },
    name,
  });
  const domains = [
    domain("positive", { name: "integer" }),
    domain("small", { kind: "domain", name: "positive", schema: "public" }),
  ] as never;
  assert.deepEqual(
    resolveColumnType({ kind: "domain", name: "small", schema: "public" }, [], domains),
    expectedResolution(integer32),
  );
  assert.deepEqual(
    resolveColumnType({ kind: "domain", name: "small", schema: "public" }, [], []).diagnostics.map(
      ({ code }) => code,
    ),
    ["postgresql.type.opaque"],
  );
});
