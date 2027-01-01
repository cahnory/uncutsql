import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { SemanticFact, SemanticValueDomain } from "@uncutsql/core";

import { typeName, typeNames } from "../src/codecs/type-name.ts";
import type { TypeName, TypeNameKey } from "../src/codecs/type-name.ts";
import { toDataType } from "../src/model/data-type.ts";
import type { DataType } from "../src/model/data-type.ts";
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

const integer = (minimum: string, maximum: string, digits: 8 | 16 | 24 | 32 | 64) =>
  ({
    kind: "integer",
    maximum,
    minimum,
    precision: { digits, radix: 2 },
  }) as const;
const tinyint = integer("-128", "127", 8);
const tinyintUnsigned = integer("0", "255", 8);
const smallint = integer("-32768", "32767", 16);
const smallintUnsigned = integer("0", "65535", 16);
const mediumint = integer("-8388608", "8388607", 24);
const mediumintUnsigned = integer("0", "16777215", 24);
const int = integer("-2147483648", "2147483647", 32);
const intUnsigned = integer("0", "4294967295", 32);
const bigint = integer("-9223372036854775808", "9223372036854775807", 64);
const bigintUnsigned = integer("0", "18446744073709551615", 64);
const year = { kind: "integer", maximum: "2155", minimum: "0" } as const;
const real24 = { kind: "real", precision: { digits: 24, radix: 2 } } as const;
const real53 = { kind: "real", precision: { digits: 53, radix: 2 } } as const;
const decimal = (precision: number, scale: number, limit: string): SemanticValueDomain => ({
  kind: "decimal",
  maximum: limit,
  minimum: `-${limit}`,
  precision: { digits: precision, radix: 10, scale },
});
const text = { kind: "text" } as const;
const binary = { kind: "binary" } as const;
const date = { kind: "date" } as const;
const timestamp = { kind: "timestamp" } as const;
const json = { kind: "json" } as const;
const opaque = { kind: "opaque" } as const;

const strict = (domain: SemanticValueDomain): ColumnTypeResolution => ({
  diagnostics: [],
  type: {
    declared: known(domain),
    enforcement: known("enforced"),
    possibleValues: known([domain]),
  },
});

const cases: readonly (readonly [string, SemanticValueDomain])[] = [
  ["tinyint", tinyint],
  ["tinyint unsigned", tinyintUnsigned],
  ["smallint", smallint],
  ["smallint unsigned", smallintUnsigned],
  ["mediumint", mediumint],
  ["mediumint unsigned", mediumintUnsigned],
  ["int", int],
  ["integer", int],
  ["int unsigned", intUnsigned],
  ["bigint", bigint],
  ["bigint unsigned", bigintUnsigned],
  ["decimal(5,2)", decimal(5, 2, "999.99")],
  ["decimal(10,0)", decimal(10, 0, "9999999999")],
  ["decimal(3,3)", decimal(3, 3, "0.999")],
  ["decimal(2,2)", decimal(2, 2, "0.99")],
  ["decimal(1,0)", decimal(1, 0, "9")],
  ["decimal(65,30)", decimal(65, 30, `${"9".repeat(35)}.${"9".repeat(30)}`)],
  ["float", real24],
  ["float(24)", real24],
  ["float(25)", real53],
  ["double", real53],
  ["double precision", real53],
  ["real", real53],
  ["year", year],
  ["date", date],
  ["datetime", timestamp],
  ["timestamp", timestamp],
  ["char(0)", { kind: "text", values: [""] }],
  ["char(10)", { kind: "text", maxLength: 10 }],
  ["varchar(0)", { kind: "text", values: [""] }],
  ["varchar(20)", { kind: "text", maxLength: 20 }],
  ["tinytext", text],
  ["text", text],
  ["mediumtext", text],
  ["longtext", text],
  ["enum('a','b')", { kind: "text", values: ["a", "b"] }],
  ["set('a')", text],
  ["binary(4)", binary],
  ["varbinary(8)", binary],
  ["tinyblob", binary],
  ["blob", binary],
  ["mediumblob", binary],
  ["longblob", binary],
  ["json", json],
];

test("every TypeNameKey resolves to its ADR 0011 domain, with and without unsigned", () => {
  for (const [source, domain] of cases) {
    const type = model(source);
    assert.deepEqual(resolveColumnType(restored(type)), strict(domain), source);
    assert.deepEqual(resolveColumnType(type), strict(domain), source);
  }
});

test("ADR 0065 limits: sized text uses code points, byte text has no limit, reals are finite", () => {
  for (const source of ["char(0)", "varchar(0)"]) {
    assert.deepEqual(
      resolveColumnType(model(source)),
      strict({ kind: "text", values: [""] }),
      source,
    );
  }
  assert.deepEqual(resolveColumnType(model("char(255)")), strict({ kind: "text", maxLength: 255 }));
  assert.deepEqual(
    resolveColumnType(model("varchar(65535)")),
    strict({ kind: "text", maxLength: 65_535 }),
  );
  for (const source of ["tinytext", "text", "mediumtext", "longtext"]) {
    assert.deepEqual(resolveColumnType(model(source)), strict(text), source);
  }
  for (const source of ["float", "float(25)", "double", "double precision"]) {
    const declared = resolveColumnType(model(source)).type.declared;
    assert.ok(declared.status === "known" && declared.value !== null, source);
    assert.equal(declared.value.kind, "real", source);
    assert.equal("nonFinite" in declared.value, false, source);
  }
});

test("enum values are the members in order, exact and unique; set is plain text", () => {
  assert.deepEqual(
    resolveColumnType(model("enum('pro', 'free ', 'Free') collate utf8mb4_bin")),
    strict({ kind: "text", values: ["pro", "free", "Free"] }),
  );
  // MySQL refuses a repeated member, but a hand-written model can hold one.
  assert.deepEqual(
    resolveColumnType({ name: "enum", values: ["a", "a ", "b"] }),
    strict({ kind: "text", values: ["a", "b"] }),
  );
  assert.deepEqual(resolveColumnType(model("set('a', 'b')")), strict(text));
});

test("the cases cover every TypeNameKey, including time", () => {
  const covered = new Set<TypeNameKey>([
    ...cases.map(([source]) => model(source).name),
    "boolean",
    "time",
  ]);
  for (const name of typeNames) {
    assert.ok(covered.has(name), `${name} has no case`);
  }
});

test("boolean is advisory, and its possible values are the signed tinyint domain", () => {
  assert.deepEqual(resolveColumnType(restored(model("boolean"))), {
    diagnostics: [],
    type: {
      declared: known({ kind: "boolean" }),
      enforcement: known("advisory"),
      possibleValues: known([tinyint]),
    },
  });
});

test("every fractional-seconds precision maps to the same temporal domain", () => {
  for (let fsp = 0; fsp <= 6; fsp++) {
    assert.deepEqual(
      resolveColumnType(model(`datetime(${fsp})`)),
      strict(timestamp),
      `datetime(${fsp})`,
    );
    assert.deepEqual(
      resolveColumnType(model(`timestamp(${fsp})`)),
      strict(timestamp),
      `timestamp(${fsp})`,
    );
    assert.deepEqual(resolveColumnType(model(`time(${fsp})`)).type, {
      declared: known(opaque),
      enforcement: known("enforced"),
      possibleValues: known([opaque]),
    });
  }
});

test("time is opaque, with one mysql.type.opaque warning naming its range", () => {
  for (const [source, fsp] of [
    ["time", 0],
    ["time(3)", 3],
  ] as const) {
    assert.deepEqual(resolveColumnType(restored(model(source))), {
      diagnostics: [
        {
          code: "mysql.type.opaque",
          message: `Column type TIME(${fsp}) has no semantic domain: MySQL TIME values range from -838:59:59 to 838:59:59. Configure a qualified column type override in the mapper profile.`,
          severity: "warning",
        },
      ],
      type: {
        declared: known(opaque),
        enforcement: known("enforced"),
        possibleValues: known([opaque]),
      },
    });
  }
});

const invalidValues: readonly (readonly [string, unknown])[] = [
  ["null", null],
  ["a string", "int"],
  ["an unknown name", { name: "bit" }],
  ["unsigned false", { name: "int", unsigned: false }],
  ["fsp on int", { fsp: 3, name: "int" }],
  ["decimal precision out of range", { name: "decimal", precision: 66, scale: 0 }],
  ["varchar length out of range", { length: 70_000, name: "varchar" }],
];

test("an invalid or null dataType is unknown in all three facts, with mysql.type.invalid", () => {
  for (const [label, value] of invalidValues) {
    const resolution = resolveColumnType(value);
    assert.deepEqual(
      resolution.type,
      {
        declared: { status: "unknown" },
        enforcement: { status: "unknown" },
        possibleValues: { status: "unknown" },
      },
      label,
    );
    assert.equal(resolution.diagnostics.length, 1, label);
    const [diagnostic] = resolution.diagnostics;
    assert.equal(diagnostic?.code, "mysql.type.invalid", label);
    assert.equal(diagnostic?.severity, "error", label);
    assert.match(
      diagnostic?.message ?? "",
      /^Column type is invalid: .+\. Correct the column type declaration\.$/,
      label,
    );
  }
});

test("a null dataType names the missing type", () => {
  assert.equal(
    resolveColumnType(null).diagnostics[0]?.message,
    "Column type is invalid: the column data type is missing. Correct the column type declaration.",
  );
});
