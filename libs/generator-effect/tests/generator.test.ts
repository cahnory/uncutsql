import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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

const table = (name: string, select: TypeScriptValueType): TypeScriptTable => ({
  columns: [
    {
      identity: { key: "x", table: { name } },
      insert: { allowed: true, omission: "required", value: { kind: "literal", value: 4n } },
      propertyName: "dotted.key",
      select,
      update: { allowed: true, omission: "allowed", value: { kind: "date", name: "Date" } },
    },
  ],
  identity: { name },
  kind: "table",
  propertyName: name,
  status: "mapped",
});
const input = (...relations: TypeScriptTable[]): TypeScriptApplicationSchema => ({
  contract,
  diagnostics: [],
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

test("limits and non-finite numbers leave the generated module unchanged", () => {
  type Atom = Extract<TypeScriptValueType, { kind: "brand" | "limited" | "named" | "primitive" }>;
  const number = { kind: "primitive", name: "number" } as const;
  const brand = { base: number, identity: "account", kind: "brand" } as const;
  const id = { id: "account", kind: "named" } as const;
  const contentFor = (limit: boolean) => {
    const wrap = (value: Atom): Atom =>
      limit ? { kind: "limited", limits: { integer: true }, value } : value;
    const read: Atom = limit ? { ...number, nonFinite: ["NaN"] } : number;
    const base = table("t", read);
    const columns = [read, id, brand].map((select, index) => {
      const value = wrap(index === 0 ? number : select);
      return {
        ...base.columns[0]!,
        insert: { allowed: true, omission: "required", value } as const,
        propertyName: String(index),
        select,
        update: { allowed: true, omission: "allowed", value } as const,
      };
    });
    const schema = {
      ...input({ ...base, columns }),
      namedTypes: [{ id: "account", name: "AccountId", value: brand }],
    };
    return Effect.runSync(generate(schema)).artifacts[0]!.content;
  };
  assert.equal(contentFor(true), contentFor(false));
});
