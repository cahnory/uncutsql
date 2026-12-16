import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Effect, Schema } from "effect";

import { decodeGeneratorPlugin } from "@uncutsql/core";
import { generator } from "@uncutsql/generator-effect";
import { typeScriptApplicationContract as contract } from "@uncutsql/typescript";
import type {
  TypeScriptApplicationSchema,
  TypeScriptTable,
  TypeScriptValueType,
} from "@uncutsql/typescript";
import { limitRows, limitSchema } from "@uncutsql/typescript/limit-values";

const table = (name: string, select: TypeScriptValueType): TypeScriptTable => ({
  columns: [
    {
      database: { declared: { status: "unknown" } },
      identity: { key: "x", table: { name } },
      insert: { allowed: true, omission: "required", value: { kind: "literal", value: 4n } },
      propertyName: "dotted.key",
      select,
      update: { allowed: true, omission: "allowed", value: { kind: "date", name: "Date" } },
    },
  ],
  foreignKeys: [],
  identity: { name },
  keys: [],
  kind: "table",
  propertyName: name,
  status: "mapped",
});
const input = (...relations: TypeScriptTable[]): TypeScriptApplicationSchema => ({
  brand: { kind: "string", name: "~uncutsql/brand" },
  contract,
  diagnostics: [],
  dialect: "sqlite",
  namedTypes: [],
  relations,
});
const plugin = Effect.runSync(decodeGeneratorPlugin(generator));
const generate = (schema: TypeScriptApplicationSchema, options?: unknown) =>
  plugin.generate(contract, schema, options);

test("generated classes retain mapped SQL keys, named dependencies and distinct operation codecs", async (t) => {
  const a = table("a-b", { id: "blob", kind: "named" });
  const b = table("a b", {
    kind: "union",
    members: [{ kind: "literal", value: "raw" }, { kind: "null" }],
  });
  const schema: TypeScriptApplicationSchema = {
    ...input(a, b),
    namedTypes: [
      { id: "blob", name: "Schema", value: { id: "bytes", kind: "named" } },
      { id: "bytes", name: "Bytes", value: { kind: "binary", name: "Uint8Array" } },
    ],
  };
  const options = { fileName: "types/sql.ts" };
  const result = Effect.runSync(generate(schema, options));
  const [file] = result.artifacts;
  assert.equal(file?.path, "types/sql.ts");
  assert.deepEqual(
    result,
    Effect.runSync(
      generate(
        { ...schema, namedTypes: [...schema.namedTypes].reverse(), relations: [b, a] },
        options,
      ),
    ),
  );
  const cwd = mkdtempSync(join(tmpdir(), "effect-models-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(cwd, "node_modules"),
    "dir",
  );
  const path = join(cwd, "models.mts");
  writeFileSync(path, file.content);
  const { tables } = await import(pathToFileURL(path).href);
  const A = tables["a-b"];
  const B = tables["a b"];
  assert.notEqual(A, B);
  const bytes = new Uint8Array([1, 2]);
  assert.deepEqual(
    Schema.decodeUnknownSync(A)({ "dotted.key": bytes }),
    new A({ "dotted.key": bytes }),
  );
  assert.equal(Schema.is(A.insert)({ "dotted.key": 4n }), true);
  assert.equal(Schema.is(A.insert)({}), false);
  assert.equal(Schema.is(A.update)({}), true);
  assert.equal(Schema.is(A.update)({ "dotted.key": new Date() }), true);
  assert.equal(Schema.is(A.update)({ "dotted.key": "2026-01-01" }), false);
  assert.doesNotThrow(() => Schema.decodeUnknownSync(B)({ "dotted.key": null }));
});

test("writes table comments on the class and tables entry, column comments on fields", async (t) => {
  const plain = table("accounts", { kind: "primitive", name: "string" });
  const commented: TypeScriptTable = {
    ...plain,
    columns: [{ ...plain.columns[0]!, comment: "Billing */ plan\rPaid" }],
    comment: "Registered accounts",
  };
  const content = Effect.runSync(generate(input(commented))).artifacts[0]!.content;
  for (const text of [
    "\n\n/** Registered accounts */\nexport class Accounts extends Model.Class<Accounts>",
    '({\n    /**\n     * Billing *\\/ plan\n     * Paid\n     */\n    ["dotted.key"]: sqlField(',
    'export const tables = {\n    /** Registered accounts */\n    ["accounts"]: Accounts\n} as const;',
  ]) {
    assert.ok(content.includes(text), `${text}\nnot found in\n${content}`);
  }
  assert.equal(
    content.replaceAll(/ *\/\*\*(?:[^*]|\*(?!\/))*\*\/\n/g, ""),
    Effect.runSync(generate(input(plain))).artifacts[0]!.content,
  );
  const cwd = mkdtempSync(join(tmpdir(), "effect-comments-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(cwd, "node_modules"),
    "dir",
  );
  const path = join(cwd, "models.mts");
  writeFileSync(path, content);
  const { tables } = await import(pathToFileURL(path).href);
  assert.equal(Schema.is(tables.accounts)(new tables.accounts({ "dotted.key": "a" })), true);
});

test("opaque values and invalid named references produce explicit failures", () => {
  const opaque = table("sample", {
    kind: "external",
    reference: { exportName: "Token", moduleSpecifier: "./types" },
  });
  const error = Effect.runSync(Effect.flip(generate(input(opaque))));
  assert.equal(error.code, "effect-opaque-type");
  assert.deepEqual(error.diagnostics?.[0]?.subjects, [
    { identity: opaque.columns[0]!.identity, kind: "column" },
  ]);
  const ref = { id: "self", kind: "named" } as const;
  const invalid = input(table("sample", ref));
  assert.equal(Effect.runSync(Effect.flip(generate(invalid))).code, "effect-missing-type");
  assert.equal(
    Effect.runSync(
      Effect.flip(generate({ ...invalid, namedTypes: [{ id: "self", name: "Self", value: ref }] })),
    ).code,
    "effect-cyclic-type",
  );
  assert.equal(Effect.runSync(Effect.flip(generate(input(), "bad"))).code, "invalid-options");
});

const contentOf = (schema: TypeScriptApplicationSchema) =>
  Effect.runSync(generate(schema)).artifacts[0]!.content;

const load = async (t: TestContext, content: string) => {
  const cwd = mkdtempSync(join(tmpdir(), "effect-limits-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(cwd, "node_modules"),
    "dir",
  );
  writeFileSync(join(cwd, "models.mts"), content);
  const { tables } = await import(pathToFileURL(join(cwd, "models.mts")).href);
  return { cwd, tables };
};

const typecheck = (cwd: string, file: string) => {
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve("typescript/bin/tsc")),
      "--noEmit",
      "--allowImportingTsExtensions",
      "--strict",
      "--exactOptionalPropertyTypes",
      "--module",
      "NodeNext",
      "--target",
      "ES2023",
      "--skipLibCheck",
      file,
    ],
    { cwd, encoding: "utf8" },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
};

const number = { kind: "primitive", name: "number" } as const;

/** One table whose columns write `value` and read `select`. */
const written = (
  name: string,
  columns: readonly [string, TypeScriptValueType, TypeScriptValueType][],
): TypeScriptTable => ({
  ...table(name, number),
  columns: columns.map(([key, select, value]) => ({
    database: { declared: { status: "unknown" } },
    identity: { key, table: { name } },
    insert: { allowed: true, omission: "required", value },
    propertyName: key,
    select,
    update: { allowed: true, omission: "allowed", value },
  })),
});

test("the shared limit table gives the expected result for every row", async (t) => {
  const { cwd, tables } = await load(t, contentOf(limitSchema));
  for (const { accepted, column, value } of limitRows) {
    for (const operation of ["insert", "update"] as const) {
      assert.equal(
        Schema.is(tables.Limits[operation])({ [column]: value }),
        accepted,
        `${operation} ${column} ${String(value)}`,
      );
    }
  }
  typecheck(cwd, "models.mts");
});

test("checks are printed in a fixed order, with bigint bounds on a bigint", () => {
  const content = contentOf(limitSchema);
  for (const text of [
    "Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(-32768), Schema.isLessThanOrEqualTo(32767))",
    "Schema.BigInt.check(Schema.isGreaterThanOrEqualToBigInt(-9223372036854775808n), Schema.isLessThanOrEqualToBigInt(9223372036854775807n))",
    "Schema.String.check(Schema.isMaxCodePoints(3))",
    "Schema.String.check(Schema.isPattern(/^(?=[+-]?\\.?\\d)[+-]?0*\\d{0,10}(?:\\.\\d{0,2})?$/))",
    "Schema.Number.check(Schema.makeFilter(v => Number.isFinite(v) || Number.isNaN(v))).check(Schema.makeFilter(fitsDecimal(12, 2)))",
    "Schema.Number.check(Schema.makeFilter(v => Number.isFinite(v) || v === Infinity || v === -Infinity))",
    "sqlField(Schema.Number, Schema.optionalKey(Schema.Number), Schema.optionalKey(Schema.Number))",
  ]) {
    assert.ok(content.includes(text), `${text}\nnot found in\n${content}`);
  }
  const [limits] = limitSchema.relations;
  assert.ok(limits?.status === "mapped");
  const reversed = { ...limits, columns: [...limits.columns].reverse() };
  assert.equal(contentOf({ ...limitSchema, relations: [reversed] }), content);
});

test("fitsDecimal is declared once when a number has a decimal limit, otherwise not", () => {
  const amount: TypeScriptValueType = {
    kind: "limited",
    limits: { decimal: { digits: 4, scale: 2 } },
    value: number,
  };
  const twice = contentOf(
    input(
      written("t", [
        ["a", number, amount],
        ["b", number, amount],
      ]),
    ),
  );
  assert.equal(twice.split("const fitsDecimal =").length, 2, twice);
  const text: TypeScriptValueType = { ...amount, value: { kind: "primitive", name: "string" } };
  assert.doesNotMatch(contentOf(input(written("t", [["a", number, text]]))), /fitsDecimal/);
});

test("select schemas carry no checks beyond their non-finite numbers", async (t) => {
  const { tables } = await load(t, contentOf(limitSchema));
  const decode = Schema.decodeUnknownSync(tables.Limits);
  const row = {
    amount_number: 1.005,
    amount_string: "not decimal",
    any_float: NaN,
    code: "too long",
    finite_float: 1,
    infinite_float: Infinity,
    int64_bigint: 2n ** 70n,
    int64_number: 1.5,
    int64_string: "x",
    small_string: "x",
    smallint: 1e9,
  };
  assert.doesNotThrow(() => decode(row));
  assert.throws(() => decode({ ...row, finite_float: Infinity }));
  assert.throws(() => decode({ ...row, infinite_float: NaN }));
});

test("a table alias never shadows the globals used by number checks", async (t) => {
  const value: TypeScriptValueType = {
    kind: "limited",
    limits: { decimal: { digits: 4, scale: 2 } },
    value: { ...number, nonFinite: ["Infinity"] },
  };
  const names = ["infinity", "math", "number", "string"];
  const { tables } = await load(
    t,
    contentOf(input(...names.map((name) => written(name, [["a", number, value]])))),
  );
  for (const name of names) {
    assert.equal(Schema.is(tables[name].insert)({ a: Infinity }), true, name);
    assert.equal(Schema.is(tables[name].insert)({ a: 1.005 }), false, name);
  }
});

test("checked brands stay one named type and keep their brand", async (t) => {
  const keys = ["big", "num", "text"] as const;
  const bases = { big: "bigint", num: "number", text: "string" } as const;
  const limits = {
    big: { maximum: "5", minimum: "-5" },
    num: { integer: true, maximum: "5", minimum: "-5" },
    text: { maxLength: 2 },
  } as const;
  const columns = keys.map((key): [string, TypeScriptValueType, TypeScriptValueType] => {
    const select = { id: key, kind: "named" } as const;
    const value = { kind: "limited", limits: limits[key], value: select } as const;
    return [key, select, { kind: "union", members: [value, { kind: "null" }] }];
  });
  const content = contentOf({
    ...input(written("docs", columns)),
    namedTypes: keys.map((key) => ({
      id: key,
      name: `${key}Id`,
      value: { base: { kind: "primitive", name: bases[key] }, identity: key, kind: "brand" },
    })),
  });
  assert.equal(content.split("canonicalBrand(").length, 4, content);
  const { cwd, tables } = await load(t, content);
  const update = Schema.is(tables.docs.update);
  assert.equal(update({ big: null, num: null, text: null }), true);
  assert.equal(update({ num: 6 }), false);
  assert.equal(update({ big: 6n }), false);
  assert.equal(update({ text: "abc" }), false);
  writeFileSync(
    join(cwd, "consumer.mts"),
    `
import { Schema } from "effect";
import { type Brand, tables } from "./models.mjs";

const row = Schema.decodeUnknownSync(tables.docs.insert)({});
export const big: Brand<bigint, "big"> | null = row.big;
export const num: Brand<number, "num"> | null = row.num;
export const text: Brand<string, "text"> | null = row.text;
// @ts-expect-error A checked key keeps its identity.
export const other: Brand<number, "other"> | null = row.num;
`,
  );
  typecheck(cwd, "consumer.mts");
});

test("repositories gives makeRepository's ID column and table name, for a key of one column", async (t) => {
  const keyed = (name: string, keys: TypeScriptTable["keys"]): TypeScriptTable => ({
    ...table(name, number),
    keys,
  });
  const content = contentOf(
    input(
      keyed("accounts", [
        { columns: ["dotted.key"], kind: "primary" },
        { columns: ["other"], kind: "unique" },
      ]),
      keyed("memberships", [{ columns: ["a", "b"], kind: "primary" }]),
      keyed("events", [{ columns: ["dotted.key"], kind: "unique" }]),
    ),
  );
  const cwd = mkdtempSync(join(tmpdir(), "effect-repositories-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(cwd, "node_modules"),
    "dir",
  );
  writeFileSync(join(cwd, "models.mts"), content);
  const { repositories } = await import(pathToFileURL(join(cwd, "models.mts")).href);
  // A composite primary key, or only a unique key, gives no entry.
  assert.deepEqual(repositories, {
    accounts: { idColumn: "dotted.key", tableName: "accounts" },
  });
});
