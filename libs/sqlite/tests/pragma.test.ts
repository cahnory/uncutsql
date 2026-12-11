// PRAGMA (ADR 0053 Decisions 2, 4.3 and 6).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { ParseError } from "@uncutsql/codec";
import type { SchemaDiffError } from "@uncutsql/core";

import { dialect, languageService, toDatabaseSchema } from "../src/index.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const print = (sql: string) => Effect.runSync(dialect.format(parse(sql)));
const model = (sql: string) => Effect.runSync(toDatabaseSchema(parse(sql)));
const refusals = (sql: string) =>
  (Effect.runSync(Effect.flip(toDatabaseSchema(parse(sql)))) as SchemaDiffError).diagnostics.map(
    ({ code, message, statement }) => ({ code, message, statement }),
  );

test("every PRAGMA shape and value kind round-trips canonically", () => {
  for (const [sql, printed = sql] of [
    ["PRAGMA user_version"],
    ["PRAGMA aux.user_version"],
    ["PRAGMA user_version = 7", "PRAGMA user_version=7"],
    ["PRAGMA user_version(7)"],
    ["PRAGMA user_version = -3", "PRAGMA user_version=-3"],
    ["PRAGMA user_version = +3", "PRAGMA user_version=+3"],
    ["PRAGMA user_version(-4)"],
    ["PRAGMA optimize(0x10002)"],
    ["PRAGMA automatic_index = ON", "PRAGMA automatic_index=ON"],
    ["PRAGMA automatic_index = off", "PRAGMA automatic_index=off"],
    ["PRAGMA automatic_index = yes", "PRAGMA automatic_index=yes"],
    ["PRAGMA automatic_index = FALSE", "PRAGMA automatic_index=FALSE"],
    ["PRAGMA journal_mode = DELETE", "PRAGMA journal_mode=DELETE"],
    ["PRAGMA temp_store = DEFAULT", "PRAGMA temp_store=DEFAULT"],
    ["PRAGMA auto_vacuum = FULL", "PRAGMA auto_vacuum=FULL"],
    ["PRAGMA encoding = 'UTF-8'", "PRAGMA encoding='UTF-8'"],
    ["PRAGMA table_info('t')"],
    ['PRAGMA main.table_info("a b")'],
    ["PRAGMA 'main'.[user_version] == 1", "PRAGMA main.user_version=1"],
    ["pragma Foreign_Keys = off", "PRAGMA Foreign_Keys=off"],
    ["PRAGMA foreign_keys=ON"],
    ["PRAGMA foreign_keys=OFF"],
    ["PRAGMA an_unknown_name(x)"],
  ] as const) {
    assert.equal(print(`${sql};`), `${printed};`, sql);
    assert.deepEqual(parse(print(`${sql};`)), parse(`${sql};`), sql);
  }
  assert.deepEqual(parse("PRAGMA main.a; PRAGMA b = -1; PRAGMA c('x'); PRAGMA d = ON;"), [
    { _tag: "Pragma", name: "a", schema: "main" },
    {
      _tag: "Pragma",
      name: "b",
      value: {
        form: "=",
        value: {
          _tag: "UnaryExpression",
          operand: { _tag: "NumericLiteral", value: "1" },
          operator: "-",
        },
      },
    },
    {
      _tag: "Pragma",
      name: "c",
      value: { form: "()", value: { _tag: "StringLiteral", value: "x" } },
    },
    { _tag: "Pragma", name: "d", value: { form: "=", value: { _tag: "PragmaName", value: "ON" } } },
  ]);
});

test("forms that SQLite refuses are not read", () => {
  for (const sql of [
    "PRAGMA",
    "PRAGMA a =",
    "PRAGMA a()",
    "PRAGMA a(1",
    "PRAGMA a = NULL",
    "PRAGMA a = select",
    "PRAGMA a = 1 + 1",
    "PRAGMA a(1, 2)",
  ]) {
    assert.ok(Effect.runSync(Effect.flip(dialect.parse(`${sql};`))) instanceof ParseError, sql);
  }
});

test("a pragma without structural effect changes nothing and has no data-flow step", () => {
  const table = "CREATE TABLE t (a);";
  const pragmas = `PRAGMA user_version = 7; PRAGMA journal_mode = WAL; PRAGMA table_info(missing);
    PRAGMA an_unknown_name = 1; PRAGMA foreign_keys; PRAGMA legacy_alter_table;`;
  assert.deepEqual(model(`${table}\n${pragmas}`), model(table));
  const flows = Effect.runSync(dialect.toDataFlow!(parse(`BEGIN; ${pragmas} COMMIT;`)));
  assert.ok(flows.every((flow) => flow._tag === "StructureFlow" && flow.steps.length === 0));
});

test("setting foreign_keys inside the envelope fails, and querying it does not", () => {
  for (const setting of ["= 0", "= yes", "= 'ON'", "(1)"]) {
    for (const name of ["foreign_keys", "main.FOREIGN_KEYS"]) {
      const [diagnostic, ...others] = refusals(`BEGIN; PRAGMA ${name} ${setting}; COMMIT;`);
      assert.deepEqual(others, []);
      assert.equal(diagnostic!.code, "PragmaInTransaction", setting);
      assert.equal(diagnostic!.statement, 1);
    }
  }
  model("PRAGMA foreign_keys = 0; BEGIN; PRAGMA foreign_keys; COMMIT; PRAGMA foreign_keys = 1;");
});

test("turning legacy_alter_table on is not modelled yet", () => {
  const message = "PRAGMA legacy_alter_table=ON: legacy ALTER TABLE renames are not supported yet";
  for (const value of ["= ON", "= yes", "= TRUE", "= 1", "= +2", "= 0x1", "= 'on'", "('1')"]) {
    assert.deepEqual(
      refusals(`PRAGMA main.Legacy_Alter_Table ${value};`),
      [{ code: "NotModelledYet", message, statement: 0 }],
      value,
    );
  }
  for (const value of ["", "= OFF", "= no", "= FALSE", "= 0", "= -1", "= full", "('0')"]) {
    model(`PRAGMA legacy_alter_table ${value};`);
  }
});

test("every form of writable_schema is opaque", () => {
  for (const sql of [
    "PRAGMA writable_schema",
    "PRAGMA writable_schema = ON",
    "PRAGMA writable_schema = RESET",
    "PRAGMA main.Writable_Schema(0)",
  ]) {
    const [diagnostic, ...others] = refusals(`${sql};`);
    assert.deepEqual(others, []);
    assert.equal(diagnostic!.code, "OpaqueStatement", sql);
    assert.match(diagnostic!.message, /write the statements directly$/);
  }
});

test("the language service shows an opaque pragma at its statement", () => {
  const statement = "PRAGMA writable_schema = ON;";
  const source = `CREATE TABLE t (a);\n${statement}`;
  const { diagnostics, symbols } = languageService.analyze(source);
  assert.deepEqual(
    diagnostics.map(({ end, start }) => source.slice(start, end)),
    [statement],
  );
  assert.match(diagnostics[0]!.message, /write the statements directly$/);
  assert.deepEqual(
    symbols.map(({ name }) => name),
    ["t"],
  );
});
