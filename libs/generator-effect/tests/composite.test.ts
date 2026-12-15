import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Effect, Schema } from "effect";

import { decodeGeneratorPlugin } from "@uncutsql/core";
import { generator } from "@uncutsql/generator-effect";
import { typeScriptApplicationContract as contract } from "@uncutsql/typescript";
import type { TypeScriptApplicationSchema, TypeScriptValueType } from "@uncutsql/typescript";

const string = { kind: "primitive", name: "string" } as const;
const number = { kind: "primitive", name: "number" } as const;
const nullValue = { kind: "null" } as const;
const array = (element: TypeScriptValueType) => ({ element, kind: "array" }) as const;
const object = (...entries: [string, TypeScriptValueType][]) =>
  ({ kind: "object", properties: entries.map(([name, value]) => ({ name, value })) }) as const;
const nullable = (value: Exclude<TypeScriptValueType, { readonly kind: "union" }>) =>
  ({ kind: "union", members: [value, nullValue] }) as const;

const schemaWith = (...columns: [string, TypeScriptValueType][]): TypeScriptApplicationSchema => ({
  brand: { kind: "string", name: "~uncutsql/brand" },
  contract,
  diagnostics: [],
  dialect: "sqlite",
  namedTypes: [{ id: "pair", name: "Pair", value: object(["first", number], ["second", string]) }],
  relations: [
    {
      columns: columns.map(([key, value]) => ({
        database: { declared: { status: "unknown" } },
        identity: { key, table: { name: "documents" } },
        insert: { allowed: true, omission: "required", value },
        propertyName: key,
        select: value,
        update: { allowed: true, omission: "allowed", value },
      })),
      foreignKeys: [],
      identity: { name: "documents" },
      keys: [],
      kind: "table",
      propertyName: "documents",
      status: "mapped",
    },
  ],
});
const plugin = Effect.runSync(decodeGeneratorPlugin(generator));
const generate = (schema: TypeScriptApplicationSchema) => plugin.generate(contract, schema, {});

const schema = schemaWith(
  [
    "entries",
    array(nullable(object(["key", string], ["value", nullable(array(nullable(number)))]))),
  ],
  ["labels", object(["a b", string], ["__proto__", nullable(number)], ['q"', array(string)])],
  ["pairs", array({ id: "pair", kind: "named" })],
  ["tags", { base: array(string), identity: "tags", kind: "brand" }],
);

test("renders Schema.Array and Schema.Struct with computed string keys", () => {
  const content = Effect.runSync(generate(schema)).artifacts[0]!.content;
  for (const text of [
    "export const Pair = Schema.Struct({\n",
    '["first"]: Schema.Finite,',
    "Schema.Array(Schema.Union([Schema.Struct({",
    '["value"]: Schema.Union([Schema.Array(Schema.Union([Schema.Finite, Schema.Null])), Schema.Null])',
    '["__proto__"]: Schema.Union([Schema.Finite, Schema.Null]),',
    '["q\\""]: Schema.Array(Schema.String)',
    "Schema.Array(Pair)",
    'canonicalBrand(Schema.Array(Schema.String), "tags")',
  ]) {
    assert.ok(content.includes(text), `${text}\nnot found in\n${content}`);
  }
});

test("prints allowed values as a union of literal schemas", () => {
  const plans = {
    kind: "union",
    members: [
      { kind: "literal", value: "free" },
      { kind: "literal", value: "pro" },
    ],
  } as const;
  const content = Effect.runSync(generate(schemaWith(["plan", plans]))).artifacts[0]!.content;
  const expected = 'Schema.Union([Schema.Literal("free"), Schema.Literal("pro")])';
  assert.ok(content.includes(expected), content);
});

test("an external atom inside a composite fails as an opaque type", () => {
  const token = {
    kind: "external",
    reference: { exportName: "Token", moduleSpecifier: "./types" },
  } as const;
  for (const value of [array(token), object(["t", nullable(token)])]) {
    const error = Effect.runSync(Effect.flip(generate(schemaWith(["c", value]))));
    assert.equal(error.code, "effect-opaque-type");
    assert.deepEqual(error.diagnostics?.[0]?.subjects, [
      { identity: { key: "c", table: { name: "documents" } }, kind: "column" },
    ]);
  }
});

test("composite codecs validate at runtime and strictly compile", async (t) => {
  const content = Effect.runSync(generate(schema)).artifacts[0]!.content;
  const cwd = mkdtempSync(join(tmpdir(), "effect-composites-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(cwd, "node_modules"),
    "dir",
  );
  writeFileSync(join(cwd, "models.mts"), content);
  const { tables } = await import(pathToFileURL(join(cwd, "models.mts")).href);
  const insert = Schema.is(tables.documents.insert);
  const valid = {
    entries: [null, { key: "k", value: [1, null] }, { key: "k", value: null }],
    labels: Object.defineProperty({ "a b": "x", 'q"': [] }, "__proto__", {
      enumerable: true,
      value: 1,
    }),
    pairs: [{ first: 1, second: "s" }],
    tags: ["a"],
  };
  assert.equal(insert(valid), true);
  assert.equal(insert({ ...valid, entries: [{ key: "k" }] }), false);
  assert.equal(insert({ ...valid, pairs: [{ first: "1", second: "s" }] }), false);
  assert.equal(insert({ ...valid, tags: [1] }), false);

  writeFileSync(
    join(cwd, "consumer.mts"),
    `
import type { Documents } from "./models.mjs";

declare const row: Documents;
const key: string | undefined = row.entries[0]?.key;
const values: readonly (number | null)[] | null | undefined = row.entries[0]?.value;
const label: string = row.labels["a b"];
const quoted: readonly string[] = row.labels['q"'];
const first: number | undefined = row.pairs[0]?.first;
// @ts-expect-error Decoded arrays are readonly.
row.pairs.push({ first: 1, second: "s" });
// @ts-expect-error Struct properties are readonly.
row.labels["a b"] = "changed";
// @ts-expect-error Elements keep their type.
const wrong: readonly string[] = row.pairs;
`,
  );
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve("typescript/bin/tsc")),
      "--noEmit",
      "--strict",
      "--exactOptionalPropertyTypes",
      "--allowImportingTsExtensions",
      "--module",
      "NodeNext",
      "--target",
      "ES2023",
      "--skipLibCheck",
      "consumer.mts",
    ],
    { cwd, encoding: "utf8" },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
