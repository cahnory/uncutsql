// Column facts of ADR 0011 Decision 2: nullability, default kinds, usable defaults under the
// insert-time rule, write policies, computed storage and conflicting generation declarations.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseTable, SemanticColumn, SemanticFact } from "@uncutsql/core";

import { schema, toDatabaseSchema, trivia } from "../src/index.ts";
import {
  nonNullFunctionDefaults,
  nonNullKeywordDefaults,
  resolveTableColumns,
} from "../src/semantic/columns.ts";
import type { TableColumnsResolution } from "../src/semantic/columns.ts";

const schemaDocument = document(schema, trivia);

const known = <T>(value: T): SemanticFact<T> => ({ status: "known", value });
const unknown = { status: "unknown" };
const reason =
  "Omission depends on the default expression evaluating to a permitted non-NULL value.";

/** The only table of a document, as `toDatabaseSchema` maps it. */
const tableOf = (sql: string): DatabaseTable => {
  const model = Effect.runSync(toDatabaseSchema(Effect.runSync(schemaDocument.decode(sql))));
  assert.equal(model.tables.length, 1, sql);
  return model.tables[0]!;
};

const resolve = (sql: string): TableColumnsResolution => resolveTableColumns(tableOf(sql), []);

/** The facts of column `c` of `CREATE TABLE t (c <declaration>)`, without type warnings. */
const column = (declaration: string, options = ""): SemanticColumn => {
  const { columns, diagnostics } = resolve(`CREATE TABLE t (c ${declaration})${options}`);
  assert.deepEqual(
    diagnostics.filter(({ code }) => code !== "mysql.type.opaque"),
    [],
    declaration,
  );
  const found = columns.find(({ name }) => name === "c");
  assert.ok(found, declaration);
  return found;
};

/** Column `c` of a table whose constraints are replaced, as a JSON-restored model can hold. */
const handWritten = (declaration: string, constraints: readonly unknown[]): SemanticColumn => {
  const table = tableOf(`CREATE TABLE t (c ${declaration})`);
  const restored: DatabaseTable = JSON.parse(
    JSON.stringify({ ...table, columns: [{ ...table.columns[0], constraints }] }),
  );
  return resolveTableColumns(restored, []).columns[0]!;
};

const policies = (item: SemanticColumn) => ({
  computed: item.computed,
  default: item.default,
  identityGeneration: item.identityGeneration,
  insert: item.insert,
  readNullable: item.readNullable,
  update: item.update,
});

/** Whether the default of a NOT NULL column is usable: omission is then allowed. */
const usable = (type: string, defaultValue: string, options = ""): boolean => {
  const { insert } = column(`${type} NOT NULL DEFAULT ${defaultValue}`, options);
  if (insert.omission.status === "known" && insert.omission.value === "allowed") {
    return true;
  }
  assert.deepEqual(insert.omission, { reason, status: "conditional" }, `${type} ${defaultValue}`);
  return false;
};

const assertUsable = (cases: readonly (readonly [string, string, boolean])[], options = "") => {
  for (const [type, value, expected] of cases) {
    assert.equal(usable(type, value, options), expected, `${type} DEFAULT ${value}`);
  }
};

test("columns carry their identity, name and resolved type", () => {
  const { columns } = resolve("CREATE TABLE t (c smallint)");
  assert.deepEqual(columns[0]?.identity, {
    key: "c",
    table: tableOf("CREATE TABLE t (c int)").identity,
  });
  assert.equal(columns[0]?.name, "c");
  assert.deepEqual(
    columns[0]?.type.declared,
    known({
      kind: "integer",
      maximum: "32767",
      minimum: "-32768",
      precision: { digits: 16, radix: 2 },
    }),
  );
});

test("nullability: NOT NULL, primary keys and AUTO_INCREMENT make a column non-nullable", () => {
  assert.deepEqual(column("int").readNullable, known(true));
  assert.deepEqual(column("int NULL").readNullable, known(true));
  assert.deepEqual(column("int UNIQUE").readNullable, known(true));
  assert.deepEqual(column("int NOT NULL").readNullable, known(false));
  assert.deepEqual(column("int PRIMARY KEY").readNullable, known(false));
  assert.deepEqual(
    resolve("CREATE TABLE t (c int, PRIMARY KEY (c))").columns[0]?.readNullable,
    known(false),
  );
  assert.deepEqual(column("int AUTO_INCREMENT UNIQUE").readNullable, known(false));
  assert.deepEqual(column("int NULL AUTO_INCREMENT UNIQUE").readNullable, known(false));
  assert.deepEqual(column("int AUTO_INCREMENT PRIMARY KEY").readNullable, known(false));
  assert.deepEqual(column("timestamp").readNullable, known(true));
  assert.deepEqual(column("timestamp NOT NULL").readNullable, known(false));
  assert.deepEqual(column("int AS (1) VIRTUAL").readNullable, known(true));
  assert.deepEqual(column("int AS (1) STORED NOT NULL").readNullable, known(false));
});

test("default kinds: none, null, expression and unknown", () => {
  assert.deepEqual(column("int").default, known("none"));
  assert.deepEqual(column("int DEFAULT NULL").default, known("null"));
  assert.deepEqual(column("int DEFAULT (NULL)").default, known("null"));
  assert.deepEqual(column("int DEFAULT 1").default, known("expression"));
  assert.deepEqual(column("int DEFAULT (1 + 1)").default, known("expression"));
  assert.deepEqual(column("datetime DEFAULT CURRENT_TIMESTAMP").default, known("expression"));
  assert.deepEqual(column("int AUTO_INCREMENT UNIQUE").default, known("none"));
  assert.deepEqual(column("int AS (1) STORED").default, known("none"));
  for (const properties of [{}, { now: 7 }, { literal: "1" }, { expression: null }]) {
    const item = handWritten("int NOT NULL", [
      { kind: "NotNull", properties: {} },
      { kind: "Default", properties },
    ]);
    assert.deepEqual(item.default, unknown, JSON.stringify(properties));
    assert.deepEqual(item.insert.omission, unknown, JSON.stringify(properties));
  }
});

test("usable literals: integer types and boolean, within their possible bounds", () => {
  assertUsable([
    ["tinyint", "127", true],
    ["tinyint", "-128", true],
    ["tinyint", "+5", true],
    ["tinyint", "128", false],
    ["tinyint", "300", false],
    ["tinyint", "-129", false],
    ["tinyint unsigned", "255", true],
    ["tinyint unsigned", "-1", false],
    ["smallint", "-32768", true],
    ["smallint", "32768", false],
    ["mediumint unsigned", "16777215", true],
    ["mediumint unsigned", "16777216", false],
    ["int", "'0'", true],
    ["int", "'-5'", true],
    ["int", "'2.0'", true],
    ["int", "'1e3'", false],
    ["int", "' 1'", false],
    ["int", "'abc'", false],
    ["int", "2.0", true],
    ["int", "1.5", false],
    ["int", "1e3", true],
    ["int", "TRUE", true],
    ["int", "FALSE", true],
    ["int", "(-5)", true],
    ["int", "(+5)", true],
    ["int", "(5)", true],
    ["int", "(- -5)", false],
    ["int", "(1 + 1)", false],
    ["int", "4294967296", false],
    ["int unsigned", "4294967295", true],
    ["bigint", "-9223372036854775808", true],
    ["bigint", "9223372036854775808", false],
    ["bigint unsigned", "18446744073709551615", true],
    ["bigint unsigned", "18446744073709551616", false],
    ["boolean", "5", true],
    ["boolean", "-128", true],
    ["boolean", "FALSE", true],
    ["boolean", "128", false],
  ]);
});

test("usable literals: decimal, float, double and year", () => {
  assertUsable([
    ["decimal(5, 2)", "999.99", true],
    ["decimal(5, 2)", "-999.99", true],
    ["decimal(5, 2)", "999.994", true],
    ["decimal(5, 2)", "'999.99'", true],
    ["decimal(5, 2)", "999.995", false],
    ["decimal(5, 2)", "1000", false],
    ["decimal(5, 2)", "'1000'", false],
    ["decimal", "TRUE", true],
    ["float", "1.5", true],
    ["float", "0", true],
    ["float", "-3e38", true],
    ["float", "1e39", false],
    ["float", "1e-50", false],
    ["double", "1e308", true],
    ["double", "1e309", false],
    ["year", "1901", true],
    ["year", "2155", true],
    ["year", "'2000'", true],
    ["year", "1900", false],
    ["year", "2156", false],
    ["year", "0", false],
    ["year", "'0'", false],
    ["year", "99", false],
  ]);
});

test("usable literals: char and varchar, by code points and the column charset", () => {
  assertUsable([
    ["varchar(3)", "'abc'", true],
    ["varchar(3)", "'abcd'", false],
    ["char(3)", "''", true],
    ["char(3)", "'abcd'", false],
    ["varchar(3)", "('abc')", true],
    ["varchar(3)", "1", false],
    ["varchar(3)", "'é'", false],
    ["varchar(3) CHARACTER SET ascii", "'abc'", true],
    ["varchar(3) CHARACTER SET ascii", "'é'", false],
    ["varchar(3) CHARACTER SET latin1", "'é'", false],
    ["varchar(3) CHARACTER SET utf8mb3", "'é'", true],
    ["varchar(3) CHARACTER SET utf8mb3", "'😀'", false],
    ["varchar(1) CHARACTER SET utf8mb4", "'😀'", true],
    ["varchar(1) CHARACTER SET utf8mb4", "'😀😀'", false],
  ]);
  // An inherited table charset is resolved into the column.
  assertUsable([["varchar(1)", "'😀'", true]], " DEFAULT CHARSET=utf8mb4");
  assertUsable([["varchar(1)", "'😀'", false]], " DEFAULT CHARSET=utf8mb3");
});

test("usable literals: text types, expression defaults only, by UTF-8 bytes", () => {
  const ascii = (count: number) => `('${"a".repeat(count)}')`;
  const accents = (count: number) => `('${"é".repeat(count)}')`;
  assertUsable([
    ["text", "('abc')", true],
    ["text", "('é')", false],
    ["text CHARACTER SET utf8mb4", "('😀')", true],
    ["tinytext", ascii(255), true],
    ["tinytext", ascii(256), false],
    ["tinytext CHARACTER SET utf8mb4", accents(127), true],
    ["tinytext CHARACTER SET utf8mb4", accents(128), false],
    ["mediumtext", "('abc')", true],
    ["longtext", "('abc')", true],
    ["text", "(1)", false],
  ]);
  // A literal default on a text type, which MySQL rejects, is not usable.
  const literal = handWritten("text NOT NULL", [
    { kind: "NotNull", properties: {} },
    { kind: "Default", properties: { literal: { _tag: "StringLiteral", value: "abc" } } },
  ]);
  assert.deepEqual(literal.insert.omission, { reason, status: "conditional" });
});

test("usable literals: binary types are ASCII and bounded by bytes", () => {
  assertUsable([
    ["varbinary(3)", "'abc'", true],
    ["varbinary(3)", "'abcd'", false],
    ["varbinary(3)", "'é'", false],
    ["binary(3)", "'ab'", true],
    ["binary(3)", "('abc')", true],
    ["binary(3)", "'abcd'", false],
    ["blob", "('ab')", true],
    ["blob", "('é')", false],
    ["tinyblob", `('${"a".repeat(255)}')`, true],
    ["tinyblob", `('${"a".repeat(256)}')`, false],
    ["mediumblob", "('ab')", true],
    ["longblob", "('ab')", true],
  ]);
  const literal = handWritten("blob NOT NULL", [
    { kind: "NotNull", properties: {} },
    { kind: "Default", properties: { literal: { _tag: "StringLiteral", value: "ab" } } },
  ]);
  assert.deepEqual(literal.insert.omission, { reason, status: "conditional" });
});

test("usable literals: exact enum members and set items", () => {
  assertUsable([
    ["enum('a', 'b')", "'b'", true],
    ["enum('a', 'b')", "('a')", true],
    ["enum('a')", "'b'", false],
    ["enum('a', 'b')", "'B'", false],
    ["enum('a', 'b')", "1", false],
    ["enum('a', 'b')", "''", false],
    ["set('a', 'b')", "''", true],
    ["set('a', 'b')", "'a'", true],
    ["set('a', 'b')", "'a,b'", true],
    ["set('a', 'b')", "'a,c'", false],
    ["set('a', 'b')", "'A'", false],
    ["set('a', 'b')", "'a, b'", false],
    ["set('a', 'b')", "1", false],
  ]);
});

test("usable literals: temporal formats, ranges and fraction digits", () => {
  assertUsable([
    ["date", "'2024-02-29'", true],
    ["date", "'1000-01-01'", true],
    ["date", "'9999-12-31'", true],
    ["date", "'2023-02-29'", false],
    ["date", "'0999-12-31'", false],
    ["date", "'2024-1-1'", false],
    ["date", "'2024-13-01'", false],
    ["date", "20240101", false],
    ["datetime", "'2024-01-01 12:00:00'", true],
    ["datetime", "'2024-01-01 23:59:59'", true],
    ["datetime", "'2024-01-01 24:00:00'", false],
    ["datetime", "'2024-01-01 12:60:00'", false],
    ["datetime", "'2024-01-01'", false],
    ["datetime", "'2024-02-30 00:00:00'", false],
    ["datetime", "'2024-01-01 12:00:00.1'", false],
    ["datetime(3)", "'2024-01-01 12:00:00.123'", true],
    ["datetime(3)", "'2024-01-01 12:00:00.1234'", false],
    ["timestamp", "'1970-01-02 00:00:00'", true],
    ["timestamp", "'2038-01-18 23:59:59'", true],
    ["timestamp", "'1970-01-01 12:00:00'", false],
    ["timestamp", "'2038-01-19 00:00:00'", false],
    ["timestamp(6)", "'2000-01-01 00:00:00.123456'", true],
    ["time", "'838:59:59'", true],
    ["time", "'-838:59:59'", true],
    ["time", "'0:00:00'", true],
    ["time", "'839:00:00'", false],
    ["time", "'1000:00:00'", false],
    ["time", "'12:60:00'", false],
    ["time", "'12:00:00.5'", false],
    ["time(1)", "'12:00:00.5'", true],
    ["time(1)", "'838:59:59.5'", false],
    ["time(1)", "'838:59:59.0'", true],
    ["time", "'12:00'", false],
    ["json", "('[]')", false],
    ["json", "(1)", false],
  ]);
});

test("usable now: datetime and timestamp with the column's precision", () => {
  assertUsable([
    ["datetime", "CURRENT_TIMESTAMP", true],
    ["datetime(3)", "CURRENT_TIMESTAMP(3)", true],
    ["timestamp", "NOW()", true],
    ["timestamp(6)", "LOCALTIMESTAMP(6)", true],
    ["datetime(3)", "CURRENT_TIMESTAMP", false],
    ["datetime", "CURRENT_TIMESTAMP(3)", false],
  ]);
  for (const name of ["date", "time", "varchar(40)", "int"]) {
    const item = handWritten(`${name} NOT NULL`, [
      { kind: "NotNull", properties: {} },
      { kind: "Default", properties: { now: 0 } },
    ]);
    assert.deepEqual(item.insert.omission, { reason, status: "conditional" }, name);
  }
});

test("usable expression defaults: the closed lists, case-insensitive and without arguments", () => {
  const types: Readonly<Record<string, string>> = {
    char: "char(36)",
    date: "date",
    datetime: "datetime",
    json: "json",
    time: "time",
    timestamp: "timestamp",
    varchar: "varchar(36)",
  };
  for (const [name, functions] of Object.entries(nonNullKeywordDefaults)) {
    for (const item of functions) {
      assertUsable([
        [types[name]!, `(${item})`, true],
        [types[name]!, `(${item.toLowerCase()}())`, true],
      ]);
    }
  }
  for (const [name, functions] of Object.entries(nonNullFunctionDefaults)) {
    for (const item of functions) {
      assertUsable([
        [types[name]!, `(${item}())`, true],
        [types[name]!, `(${item.toUpperCase()}())`, true],
      ]);
    }
  }
  assertUsable([
    ["datetime", "(CURRENT_TIMESTAMP(6))", true],
    ["time(2)", "(CURRENT_TIME(6))", true],
    ["varchar(35)", "(uuid())", false],
    ["char(35)", "(uuid())", false],
    ["text", "(uuid())", false],
    ["binary(36)", "(uuid())", false],
    ["json", "(json_array(1))", false],
    ["json", "(json_object('a', 1))", false],
    ["date", "(CURRENT_TIMESTAMP)", false],
    ["datetime", "(CURRENT_DATE)", false],
    ["date", "(now())", false],
    ["varchar(40)", "(now())", false],
    ["varchar(40)", "(CURRENT_USER)", false],
    ["datetime", "(db.now())", false],
    ["int", "(rand())", false],
    ["int", "(CAST(1 AS SIGNED))", false],
    ["date", "(DATE '2024-01-01')", false],
    ["datetime", "(now() + 1)", false],
  ]);
});

const autoIncrementNotNull = {
  insert: {
    allowed: known(true),
    explicitNull: known("generates-value"),
    omission: known("allowed"),
  },
  update: { allowed: known(true), explicitNull: known("rejected") },
};

test("write policies: AUTO_INCREMENT, generated and ordinary columns", () => {
  assert.deepEqual(policies(column("int AUTO_INCREMENT PRIMARY KEY")), {
    ...autoIncrementNotNull,
    computed: known(null),
    default: known("none"),
    identityGeneration: known("by-default"),
    readNullable: known(false),
  });
  // Declared without NOT NULL, the column is still stored NOT NULL (probe 10).
  for (const declaration of ["int AUTO_INCREMENT UNIQUE", "int NULL AUTO_INCREMENT UNIQUE"]) {
    assert.deepEqual(
      policies(column(declaration)),
      {
        ...autoIncrementNotNull,
        computed: known(null),
        default: known("none"),
        identityGeneration: known("by-default"),
        readNullable: known(false),
      },
      declaration,
    );
  }
  for (const [storage, value] of [
    ["VIRTUAL", "virtual"],
    ["STORED", "stored"],
  ] as const) {
    assert.deepEqual(policies(column(`int GENERATED ALWAYS AS (1) ${storage}`)), {
      computed: known({ storage: known(value) }),
      default: known("none"),
      identityGeneration: known("none"),
      insert: {
        allowed: known(false),
        explicitNull: known("rejected"),
        omission: known("allowed"),
      },
      readNullable: known(true),
      update: { allowed: known(false), explicitNull: known("rejected") },
    });
  }
  const storage = handWritten("int", [
    { kind: "Generated", properties: { expression: { _tag: "NumericLiteral", value: "1" } } },
  ]);
  assert.deepEqual(storage.computed, known({ storage: unknown }));

  const ordinary = (declaration: string) => {
    const item = column(declaration);
    assert.deepEqual(item.computed, known(null), declaration);
    assert.deepEqual(item.identityGeneration, known("none"), declaration);
    assert.deepEqual(item.insert.allowed, known(true), declaration);
    assert.deepEqual(item.update.allowed, known(true), declaration);
    assert.deepEqual(item.update.explicitNull, item.insert.explicitNull, declaration);
    return [item.insert.omission, item.insert.explicitNull];
  };
  const accepted = known("accepted");
  const rejected = known("rejected");
  const allowed = known("allowed");
  const required = known("required");
  const conditional = { reason, status: "conditional" };
  assert.deepEqual(ordinary("int"), [allowed, accepted]);
  assert.deepEqual(ordinary("int DEFAULT NULL"), [allowed, accepted]);
  assert.deepEqual(ordinary("int DEFAULT (rand())"), [allowed, accepted]);
  assert.deepEqual(ordinary("int NOT NULL"), [required, rejected]);
  assert.deepEqual(ordinary("int NOT NULL DEFAULT NULL"), [required, rejected]);
  assert.deepEqual(ordinary("int NOT NULL DEFAULT 1"), [allowed, rejected]);
  assert.deepEqual(ordinary("int NOT NULL DEFAULT (rand())"), [conditional, rejected]);
  assert.deepEqual(ordinary("tinyint NOT NULL DEFAULT 300"), [conditional, rejected]);
});

test("ON UPDATE changes no policy", () => {
  for (const declaration of [
    "datetime NOT NULL DEFAULT CURRENT_TIMESTAMP",
    "datetime NOT NULL",
    "timestamp(3) DEFAULT CURRENT_TIMESTAMP(3)",
    "datetime",
  ]) {
    const onUpdate = column(
      `${declaration} ON UPDATE CURRENT_TIMESTAMP${declaration.includes("(3)") ? "(3)" : ""}`,
    );
    assert.deepEqual(policies(onUpdate), policies(column(declaration)), declaration);
  }
});

test("conflicting AutoIncrement, Generated and Default give unknown facts and an error", () => {
  const table = tableOf("CREATE TABLE t (a int NOT NULL, b int)");
  const autoIncrement = { kind: "AutoIncrement", properties: {} };
  const generated = {
    kind: "Generated",
    properties: { expression: { _tag: "NumericLiteral", value: "1" }, storage: "STORED" },
  };
  const defaultValue = {
    kind: "Default",
    properties: { literal: { _tag: "NumericLiteral", value: "1" } },
  };
  const notNull = { kind: "NotNull", properties: {} };
  const conflicting: DatabaseTable = JSON.parse(
    JSON.stringify({
      ...table,
      columns: [
        { ...table.columns[0], constraints: [generated, notNull, defaultValue, autoIncrement] },
        { ...table.columns[1], constraints: [generated, defaultValue] },
      ],
    }),
  );
  const { columns, diagnostics } = resolveTableColumns(conflicting, []);
  for (const [index, item] of columns.entries()) {
    assert.deepEqual(policies(item), {
      computed: unknown,
      default: unknown,
      identityGeneration: unknown,
      insert: { allowed: unknown, explicitNull: unknown, omission: unknown },
      readNullable: known(index === 1),
      update: { allowed: unknown, explicitNull: unknown },
    });
  }
  const subject = (key: string) => [{ identity: { key, table: table.identity }, kind: "column" }];
  const prefix = table.identity.schema === undefined ? "" : `"${table.identity.schema}".`;
  assert.deepEqual(diagnostics, [
    {
      code: "mysql.column.conflicting-generation",
      message: `Column ${prefix}"t"."a" combines AutoIncrement, Generated and Default, which MySQL rejects. Keep at most one of an AUTO_INCREMENT, a generation expression and a default.`,
      severity: "error",
      subjects: subject("a"),
    },
    {
      code: "mysql.column.conflicting-generation",
      message: `Column ${prefix}"t"."b" combines Generated and Default, which MySQL rejects. Keep at most one of an AUTO_INCREMENT, a generation expression and a default.`,
      severity: "error",
      subjects: subject("b"),
    },
  ]);
});

test("type diagnostics carry the column subject", () => {
  const { diagnostics } = resolve("CREATE TABLE t (c time, d int)");
  assert.deepEqual(
    diagnostics.map(({ code, subjects }) => [code, subjects]),
    [
      [
        "mysql.type.opaque",
        [
          {
            identity: { key: "c", table: tableOf("CREATE TABLE t (c int)").identity },
            kind: "column",
          },
        ],
      ],
    ],
  );
});
