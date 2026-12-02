import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { ParseError } from "@uncutsql/codec";
import type { SchemaValue } from "@uncutsql/core";

import { typeName } from "../src/codecs/type-name.ts";
import type { TypeName } from "../src/codecs/type-name.ts";
import { fromDataType, toDataType } from "../src/model/data-type.ts";
import type { DataType } from "../src/model/data-type.ts";

const codec = typeName();

const decodeResult = (source: string) =>
  Effect.runSync(Effect.result(codec.decode({ offset: 0, source })));

/** Decodes the whole of `source`. */
const decode = (source: string): TypeName => {
  const result = decodeResult(source);
  assert.ok(
    Result.isSuccess(result),
    `${source}: ${String(Result.isFailure(result) && result.failure)}`,
  );
  assert.equal(result.success.next.offset, source.length, `${source} should be read whole`);
  return result.success.value;
};

const encode = (value: TypeName): string => Effect.runSync(codec.encode(value));

const encodeFails = (value: unknown): boolean =>
  Result.isFailure(Effect.runSync(Effect.result(codec.encode(value as TypeName))));

/** The canonical model value of `source`. */
const model = (source: string): DataType => {
  const result = toDataType(decode(source));
  assert.ok(
    Result.isSuccess(result),
    `${source}: ${String(Result.isFailure(result) && result.failure.message)}`,
  );
  return result.success;
};

const modelError = (source: string): string => {
  const result = toDataType(decode(source));
  assert.ok(Result.isFailure(result), `${source} should be a diagnostic`);
  return result.failure.message;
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

/** Asserts that `source` formats to `canonical`, which reparses to the same AST. */
const roundTrips = (source: string, canonical: string) => {
  const ast = decode(source);
  assert.equal(encode(ast), canonical, source);
  assert.deepEqual(decode(canonical), ast, canonical);
};

test("every accepted spelling decodes to its canonical model value and spelling", () => {
  const cases: ReadonlyArray<readonly [string, string, DataType]> = [
    ["tinyint", "TINYINT", { name: "tinyint" }],
    ["SMALLINT", "SMALLINT", { name: "smallint" }],
    ["MediumInt", "MEDIUMINT", { name: "mediumint" }],
    ["int", "INT", { name: "int" }],
    ["integer", "INT", { name: "int" }],
    ["bigint", "BIGINT", { name: "bigint" }],
    ["int signed", "INT", { name: "int" }],
    ["int unsigned", "INT UNSIGNED", { name: "int", unsigned: true }],
    ["BIGINT UNSIGNED", "BIGINT UNSIGNED", { name: "bigint", unsigned: true }],
    ["tinyint unsigned", "TINYINT UNSIGNED", { name: "tinyint", unsigned: true }],
    ["bool", "BOOLEAN", { name: "boolean" }],
    ["boolean", "BOOLEAN", { name: "boolean" }],
    ["decimal", "DECIMAL", { name: "decimal", precision: 10, scale: 0 }],
    ["dec(5)", "DECIMAL(5)", { name: "decimal", precision: 5, scale: 0 }],
    ["numeric(8,2)", "DECIMAL(8, 2)", { name: "decimal", precision: 8, scale: 2 }],
    ["fixed( 12 , 4 )", "DECIMAL(12, 4)", { name: "decimal", precision: 12, scale: 4 }],
    ["decimal(5,2) signed", "DECIMAL(5, 2)", { name: "decimal", precision: 5, scale: 2 }],
    ["float", "FLOAT", { name: "float" }],
    ["float signed", "FLOAT", { name: "float" }],
    ["double", "DOUBLE", { name: "double" }],
    ["double precision", "DOUBLE", { name: "double" }],
    ["real", "DOUBLE", { name: "double" }],
    ["date", "DATE", { name: "date" }],
    ["year", "YEAR", { name: "year" }],
    ["time", "TIME", { fsp: 0, name: "time" }],
    ["time(3)", "TIME(3)", { fsp: 3, name: "time" }],
    ["datetime(6)", "DATETIME(6)", { fsp: 6, name: "datetime" }],
    ["timestamp", "TIMESTAMP", { fsp: 0, name: "timestamp" }],
    ["timestamp(0)", "TIMESTAMP(0)", { fsp: 0, name: "timestamp" }],
    ["char", "CHAR", { length: 1, name: "char" }],
    ["character(10)", "CHAR(10)", { length: 10, name: "char" }],
    ["char(0)", "CHAR(0)", { length: 0, name: "char" }],
    ["varchar(255)", "VARCHAR(255)", { length: 255, name: "varchar" }],
    ["char varying(20)", "VARCHAR(20)", { length: 20, name: "varchar" }],
    ["character varying (20)", "VARCHAR(20)", { length: 20, name: "varchar" }],
    ["binary", "BINARY", { length: 1, name: "binary" }],
    ["binary(16)", "BINARY(16)", { length: 16, name: "binary" }],
    ["varbinary(100)", "VARBINARY(100)", { length: 100, name: "varbinary" }],
    ["tinytext", "TINYTEXT", { name: "tinytext" }],
    ["text", "TEXT", { name: "text" }],
    ["mediumtext", "MEDIUMTEXT", { name: "mediumtext" }],
    ["longtext", "LONGTEXT", { name: "longtext" }],
    ["tinyblob", "TINYBLOB", { name: "tinyblob" }],
    ["blob", "BLOB", { name: "blob" }],
    ["mediumblob", "MEDIUMBLOB", { name: "mediumblob" }],
    ["longblob", "LONGBLOB", { name: "longblob" }],
    ["enum('a','b')", "ENUM('a', 'b')", { name: "enum", values: ["a", "b"] }],
    ["SET ( 'x' , 'it''s' )", "SET('x', 'it''s')", { name: "set", values: ["x", "it's"] }],
    ["json", "JSON", { name: "json" }],
  ];
  for (const [source, canonical, value] of cases) {
    roundTrips(source, canonical);
    assert.deepEqual(model(source), value, source);
    const schemaValue: SchemaValue = model(source);
    assert.ok(schemaValue);
  }
});

test("float(p) is float up to 24 and double from 25 to 53", () => {
  for (const [source, canonical] of [
    ["float(0)", "FLOAT"],
    ["float(24)", "FLOAT"],
    ["float(25)", "DOUBLE"],
    ["float(53)", "DOUBLE"],
  ] as const) {
    roundTrips(source, canonical);
  }
  rejects("float(54)", "float precision 54 is out of range");
});

test("enum and set members lose their trailing spaces, as MySQL deletes them", () => {
  for (const name of ["enum", "set"]) {
    assert.deepEqual(model(`${name}(' a  ', 'b\t ', ' ', 'c　')`), {
      name,
      values: [" a", "b\t", "", "c　"],
    });
  }
});

test("enum and set keep their values in order with charsets", () => {
  assert.deepEqual(model("enum('b', 'a', 'c') character set latin1"), {
    charset: "latin1",
    collation: "latin1_swedish_ci",
    name: "enum",
    values: ["b", "a", "c"],
  });
  roundTrips(
    "set('b','a') charset utf8mb4 collate utf8mb4_bin",
    "SET('b', 'a') CHARACTER SET utf8mb4 COLLATE utf8mb4_bin",
  );
  assert.deepEqual(model("set('a') collate UTF8MB4_BIN"), {
    charset: "utf8mb4",
    collation: "utf8mb4_bin",
    name: "set",
    values: ["a"],
  });
});

test("CHARACTER SET and COLLATE follow string types", () => {
  roundTrips(
    "varchar(10) character set 'UTF8' collate `utf8_bin`",
    "VARCHAR(10) CHARACTER SET utf8 COLLATE utf8_bin",
  );
  assert.deepEqual(model("varchar(10) character set 'UTF8' collate `utf8_bin`"), {
    charset: "utf8mb3",
    collation: "utf8mb3_bin",
    length: 10,
    name: "varchar",
  });
  assert.deepEqual(model("char charset ascii"), {
    charset: "ascii",
    collation: "ascii_general_ci",
    length: 1,
    name: "char",
  });
  assert.deepEqual(model("text collate latin1_bin"), {
    charset: "latin1",
    collation: "latin1_bin",
    name: "text",
  });
  assert.match(modelError("int collate utf8mb4_bin"), /int has no charset/);
  assert.match(modelError("blob character set utf8mb4"), /blob has no charset/);
  assert.match(modelError("varbinary(4) character set utf8mb4"), /varbinary has no charset/);
  assert.match(modelError("char(4) character set binary"), /use BINARY, VARBINARY or BLOB/);
  assert.match(modelError("char(4) character set utf16"), /unsupported charset utf16/);
  assert.match(
    modelError("char(4) character set latin1 collate utf8mb4_bin"),
    /not valid for CHARACTER SET 'latin1'/,
  );
});

test("parameters out of MySQL's range are model diagnostics", () => {
  assert.match(modelError("decimal(66)"), /precision 66/);
  assert.match(modelError("decimal(0)"), /precision 0/);
  assert.match(modelError("decimal(5,6)"), /scale 6/);
  assert.match(modelError("decimal(65,31)"), /scale 31/);
  assert.deepEqual(model("decimal(65,30)"), { name: "decimal", precision: 65, scale: 30 });
  assert.match(modelError("time(7)"), /between 0 and 6/);
  assert.match(modelError("char(256)"), /at most 255/);
  assert.match(modelError("binary(256)"), /at most 255/);
  assert.match(modelError("varchar(65536)"), /at most 65535/);
  assert.match(
    modelError(`set(${Array.from({ length: 65 }, (_, i) => `'v${i}'`).join(",")})`),
    /64 values/,
  );
});

test("deprecated and out-of-scope forms are named committed errors", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["int(11)", "integer display widths are deprecated"],
    ["tinyint(1)", "integer display widths are deprecated"],
    ["bigint(20) unsigned", "integer display widths are deprecated"],
    ["int zerofill", "ZEROFILL is deprecated"],
    ["int unsigned zerofill", "ZEROFILL is deprecated"],
    ["decimal(5,2) zerofill", "ZEROFILL is deprecated"],
    ["decimal(5,2) unsigned", "UNSIGNED is deprecated on DECIMAL"],
    ["float unsigned", "UNSIGNED is deprecated on FLOAT"],
    ["double unsigned", "UNSIGNED is deprecated on DOUBLE"],
    ["real unsigned", "UNSIGNED is deprecated on DOUBLE"],
    ["int signed unsigned", "a single SIGNED or UNSIGNED"],
    ["float(7,2)", "FLOAT(M,D) is deprecated"],
    ["double(7,2)", "DOUBLE(M,D) is deprecated"],
    ["double precision(7,2)", "DOUBLE(M,D) is deprecated"],
    ["real(7,2)", "REAL(M,D) is deprecated"],
    ["year(4)", "year(4) display width is deprecated"],
    ["text(100)", "text(n) picks a type by size"],
    ["blob(100)", "blob(n) picks a type by size"],
    ["char(10) binary", "the BINARY attribute is deprecated"],
    ["varchar(10) character set latin1 binary", "the BINARY attribute is deprecated"],
    ["text ascii", "the ASCII attribute is deprecated"],
    ["char unicode", "the UNICODE attribute"],
    ["char(3) byte", "the BYTE attribute"],
    ["national char(10)", "NATIONAL, NCHAR and NVARCHAR are not supported"],
    ["nchar(10)", "NATIONAL, NCHAR and NVARCHAR are not supported"],
    ["nvarchar(10)", "NATIONAL, NCHAR and NVARCHAR are not supported"],
    ["long", "LONG and LONG VARCHAR are not supported"],
    ["long varchar", "LONG and LONG VARCHAR are not supported"],
    ["serial", "SERIAL is not supported"],
    ["bit(8)", "the bit type is not supported"],
    ["geometry", "spatial types are not supported"],
    ["point", "spatial types are not supported"],
    ["multipolygon", "spatial types are not supported"],
    ["int4", "INT4 is not supported"],
    ["varchar", "varchar length (n)"],
    ["char varying", "varchar length (n)"],
    ["varbinary", "varbinary length (n)"],
    ["enum", "enum value list"],
    ["date(3)", "date without parameters"],
    ["tinytext(3)", "tinytext without parameters"],
    ["`int`", "quoted type names are not supported"],
  ];
  for (const [source, message] of cases) {
    rejects(source, message);
  }
});

test("an unknown word fails uncommitted", () => {
  const result = decodeResult("money");
  assert.ok(Result.isFailure(result));
  assert.equal(result.failure.committed, false);
});

test("the formatter rejects malformed ASTs", () => {
  assert.equal(encodeFails({ name: "money" }), true);
  assert.equal(encodeFails({ name: "varchar" }), true);
  assert.equal(encodeFails({ length: 3, name: "int" }), true);
  assert.equal(encodeFails({ name: "decimal", scale: 2 }), true);
  assert.equal(encodeFails({ name: "enum", values: [] }), true);
  assert.equal(encodeFails({ name: "int", unsigned: false }), true);
  assert.equal(encodeFails({ charset: "utf8 mb4", length: 1, name: "char" }), true);
});

test("fromDataType inverts toDataType", () => {
  for (const source of [
    "int unsigned",
    "decimal",
    "time",
    "datetime(3)",
    "char",
    "varchar(20) character set utf8 collate utf8_bin",
    "binary",
    "enum('a', 'b') collate latin1_bin",
    "longtext charset ascii",
    "json",
  ]) {
    const value = model(source);
    const ast = fromDataType(value);
    assert.ok(Result.isSuccess(ast), source);
    const reparsed = toDataType(decode(encode(ast.success)));
    assert.deepEqual(Result.isSuccess(reparsed) && reparsed.success, value, source);
  }
  for (const value of [
    { name: "money" },
    { length: 3, name: "int" },
    { name: "varchar" },
    { name: "time" },
    { charset: "utf8mb4", name: "text" },
    { charset: "utf8mb4", collation: "utf8mb4_bin", name: "blob" },
    { name: "set", values: [1] },
    "int",
  ]) {
    assert.ok(Result.isFailure(fromDataType(value)), JSON.stringify(value));
  }
});
