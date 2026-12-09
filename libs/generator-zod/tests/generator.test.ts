import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Effect } from "effect";
import { z } from "zod";

import { decodeGeneratorPlugin } from "@uncutsql/core";
import type { CodegenError } from "@uncutsql/core";
import { generator } from "@uncutsql/generator-zod";
import { typeScriptApplicationContract as contract } from "@uncutsql/typescript";
import type { TypeScriptApplicationSchema, TypeScriptValueType } from "@uncutsql/typescript";

import { renderZodModule } from "../src/zod-module.ts";

const string = { kind: "primitive", name: "string" } as const;
const number = { kind: "primitive", name: "number" } as const;
const nullValue = { kind: "null" } as const;
const literal = (value: bigint | boolean | number | string) =>
  ({ kind: "literal", value }) as const;

const columnOf = (table: string, key: string, value: TypeScriptValueType) => ({
  identity: { key, table: { name: table } },
  insert: { allowed: true, omission: "required", value } as const,
  propertyName: key,
  select: value,
  update: { allowed: true, omission: "allowed", value } as const,
});
const tableOf = (name: string, columns: [string, TypeScriptValueType][]) =>
  ({
    columns: columns.map(([key, value]) => columnOf(name, key, value)),
    identity: { name },
    kind: "table",
    propertyName: name,
    status: "mapped",
  }) as const;
const schemaOf = (
  columns: [string, TypeScriptValueType][],
  namedTypes: TypeScriptApplicationSchema["namedTypes"] = [],
): TypeScriptApplicationSchema => ({
  contract,
  diagnostics: [],
  namedTypes,
  relations: [tableOf("docs", columns)],
});

const plugin = Effect.runSync(decodeGeneratorPlugin(generator));
const generate = (schema: TypeScriptApplicationSchema, options?: unknown) =>
  plugin.generate(contract, schema, options);
const contentOf = (schema: TypeScriptApplicationSchema) =>
  Effect.runSync(generate(schema)).artifacts[0]!.content;
const failure = (schema: TypeScriptApplicationSchema) =>
  Effect.runSync(Effect.flip(generate(schema)));

const workspace = (t: { after: (fn: () => void) => void }) => {
  const cwd = mkdtempSync(join(tmpdir(), "zod-schemas-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(cwd, "node_modules"),
    "dir",
  );
  return cwd;
};
const load = async (cwd: string, content: string, name = "schemas.mts") => {
  const path = join(cwd, name);
  writeFileSync(path, content);
  return await import(pathToFileURL(path).href);
};

const allKinds: [string, TypeScriptValueType][] = [
  ["big", { kind: "primitive", name: "bigint" }],
  ["bin", { kind: "binary", name: "Uint8Array" }],
  ["bool", { kind: "primitive", name: "boolean" }],
  ["date", { kind: "date", name: "Date" }],
  ["lit_big", literal(5n)],
  ["lit_neg", literal(-3)],
  ["lit_str", literal("a")],
  ["multi", { kind: "union", members: [string, number, nullValue] }],
  ["named", { id: "pair", kind: "named" }],
  ["nul", nullValue],
  ["num", number],
  ["nullable", { kind: "union", members: [string, nullValue] }],
  ["list", { element: number, kind: "array" }],
  [
    "obj",
    {
      kind: "object",
      properties: [
        { name: "a b", value: string },
        { name: "n", value: { kind: "union", members: [nullValue, number] } },
      ],
    },
  ],
  ["str", string],
];
const pair: TypeScriptApplicationSchema["namedTypes"] = [
  {
    id: "pair",
    name: "Pair",
    value: {
      kind: "object",
      properties: [
        { name: "first", value: number },
        { name: "second", value: string },
      ],
    },
  },
];

test("the installed Zod is the pinned version", () => {
  assert.equal(z.string().safeParse("a").success, true);
  const manifest = JSON.parse(
    readFileSync(fileURLToPath(import.meta.resolve("zod/package.json")), "utf8"),
  );
  assert.equal(manifest.version, "4.6.7");
});

test("the generator is named zod and writes schemas.ts", () => {
  assert.equal(Effect.runSync(generate(schemaOf([]))).artifacts[0]!.path, "schemas.ts");
  assert.equal(
    Effect.runSync(generate(schemaOf([]), { fileName: "x/zod.ts" })).artifacts[0]!.path,
    "x/zod.ts",
  );
});

test("each value kind accepts and rejects values at runtime", async (t) => {
  const cwd = workspace(t);
  const { tables } = await load(cwd, contentOf(schemaOf(allKinds, pair)));
  const select: z.ZodType = tables.docs.select;
  const valid = {
    big: 1n,
    bin: Buffer.from([1]),
    bool: true,
    date: new Date(0),
    list: [1, 2],

    lit_big: 5n,
    lit_neg: -3,
    lit_str: "a",
    multi: null,
    named: { first: 1, second: "s" },
    nul: null,
    nullable: null,
    num: 1,
    obj: { "a b": "x", n: null },
    str: "s",
  };
  assert.equal(select.safeParse(valid).success, true);
  const rejects: Record<string, unknown> = {
    big: 1,
    bin: [1],
    bool: "true",
    date: new Date(Number.NaN),
    list: [1, "2"],

    lit_big: 4n,
    lit_neg: 3,
    lit_str: "b",
    multi: true,
    named: { first: 1 },
    nul: undefined,
    nullable: undefined,
    num: "1",
    obj: { "a b": "x", extra: 1, n: null },
    str: 1,
  };
  for (const [key, bad] of Object.entries(rejects)) {
    assert.equal(select.safeParse({ ...valid, [key]: bad }).success, false, key);
  }
  for (const ok of ["s", 1, null]) {
    assert.equal(select.safeParse({ ...valid, multi: ok }).success, true);
  }
  assert.equal(select.safeParse({ ...valid, nullable: "s" }).success, true);
  assert.equal(select.safeParse({ ...valid, nullable: 1 }).success, false);
});

test("renders the nullable form, unions in member order and strict objects", () => {
  const content = contentOf(schemaOf(allKinds, pair));
  for (const text of [
    'import { z } from "zod";',
    '["nullable"]: z.string().nullable(),',
    '["multi"]: z.union([z.string(), z.number(), z.null()]),',
    '["n"]: z.number().nullable()',
    '["a b"]: z.string()',
    "z.strictObject({",
    '["lit_big"]: z.literal(5n),',
    '["lit_neg"]: z.literal(-3),',
    '["bin"]: z.instanceof(Uint8Array),',
    '["named"]: Pair,',
    "export const Pair = z.strictObject({",
    "export type Pair = z.output<typeof Pair>;",
    "export const Docs = {\n    select: z.object({",
    "export type Docs = z.output<typeof Docs.select>;",
    'export const tables = {\n    ["docs"]: Docs\n} as const;',
  ]) {
    assert.ok(content.includes(text), `${text}\nnot found in\n${content}`);
  }
  assert.ok(!content.includes('zod";\n\nimport'), content);
});

test("a module without named types or tables does not import zod", () => {
  const content = contentOf({ ...schemaOf([]), relations: [] });
  assert.ok(!content.includes("import"), content);
  assert.ok(content.includes("export const tables = {} as const;"), content);
});

test("named types are declared before first use, unused ones after the tables", () => {
  const schema: TypeScriptApplicationSchema = {
    ...schemaOf([["b", { id: "second", kind: "named" }]]),
    namedTypes: [
      { id: "unused", name: "Unused", value: string },
      { id: "second", name: "Second", value: { id: "first", kind: "named" } },
      { id: "first", name: "First", value: number },
    ],
  };
  const content = contentOf(schema);
  const at = (text: string) => {
    const index = content.indexOf(text);
    assert.notEqual(index, -1, text);
    return index;
  };
  assert.ok(at("export const First =") < at("export const Second ="));
  assert.ok(at("export const Second =") < at("export const Docs ="));
  assert.ok(at("export const Docs =") < at("export const Unused ="));
});

test("output is deterministic regardless of input order", () => {
  const a = tableOf("a", [
    ["y", string],
    ["x", { id: "pair", kind: "named" }],
  ]);
  const b = tableOf("b", [["z", number]]);
  const named = [
    ...pair,
    { id: "other", name: "Other", value: string },
  ] as TypeScriptApplicationSchema["namedTypes"];
  const base: TypeScriptApplicationSchema = {
    contract,
    diagnostics: [],
    namedTypes: named,
    relations: [a, b],
  };
  const first = contentOf(base);
  assert.equal(contentOf(base), first);
  assert.equal(
    contentOf({
      ...base,
      namedTypes: [...named].reverse(),
      relations: [b, { ...a, columns: [...a.columns].reverse() }],
    }),
    first,
  );
});

test("generation errors carry their code and qualified subjects", () => {
  const subject = (key: string) => [{ identity: { key, table: { name: "docs" } }, kind: "column" }];
  const external = failure(
    schemaOf([
      [
        "t",
        {
          kind: "external",
          reference: { exportName: "Token", moduleSpecifier: "./types" },
        },
      ],
    ]),
  );
  assert.equal(external.code, "zod-opaque-type");
  assert.deepEqual(external.diagnostics?.[0]?.subjects, subject("t"));
  assert.match(external.message, /"Token".*"\.\/types"/);

  // Input decoding already refuses non-finite numbers, so reach the renderer directly.
  assert.throws(
    () => renderZodModule(schemaOf([["n", literal(Number.POSITIVE_INFINITY)]])),
    (error: CodegenError) => {
      assert.equal(error.code, "zod-invalid-literal");
      assert.equal(error.message, "Expected a finite numeric literal.");
      assert.deepEqual(error.diagnostics?.[0]?.subjects, subject("n"));
      return true;
    },
  );

  const ref = { id: "self", kind: "named" } as const;
  const missing = failure(schemaOf([["n", ref]]));
  assert.equal(missing.code, "zod-missing-type");
  assert.deepEqual(missing.diagnostics?.[0]?.subjects, subject("n"));
  const cyclic = failure(schemaOf([["n", ref]], [{ id: "self", name: "Self", value: ref }]));
  assert.equal(cyclic.code, "zod-cyclic-type");
  assert.deepEqual(cyclic.diagnostics?.[0]?.subjects, subject("n"));

  const duplicateType = failure(
    schemaOf(
      [],
      [
        { id: "x", name: "X", value: string },
        { id: "x", name: "Y", value: string },
      ],
    ),
  );
  assert.equal(duplicateType.code, "zod-duplicate-type");

  const duplicateTable = failure({
    ...schemaOf([]),
    relations: [tableOf("docs", []), tableOf("docs", [])],
  });
  assert.equal(duplicateTable.code, "zod-duplicate-table");
  assert.deepEqual(duplicateTable.diagnostics?.[0]?.subjects, [
    { identity: { name: "docs" }, kind: "relation" },
  ]);

  const duplicateColumn = failure(
    schemaOf([
      ["k", string],
      ["k", number],
    ]),
  );
  assert.equal(duplicateColumn.code, "zod-duplicate-column");
  assert.deepEqual(duplicateColumn.diagnostics?.[0]?.subjects, subject("k"));
});

test("z.output of each value kind matches its TypeScript type", async (t) => {
  const cwd = workspace(t);
  writeFileSync(join(cwd, "schemas.mts"), contentOf(schemaOf(allKinds, pair)));
  writeFileSync(
    join(cwd, "consumer.mts"),
    `
import type { Docs, Pair } from "./schemas.mjs";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const equal = <A, B>(_: Equal<A, B>) => {};

equal<Docs["big"], bigint>(true);
equal<Docs["bin"], Uint8Array<ArrayBuffer>>(true);
equal<Docs["bool"], boolean>(true);
equal<Docs["date"], Date>(true);
equal<Docs["lit_big"], 5n>(true);
equal<Docs["lit_neg"], -3>(true);
equal<Docs["lit_str"], "a">(true);
equal<Docs["multi"], string | number | null>(true);
equal<Docs["named"], Pair>(true);
equal<Pair, { first: number; second: string }>(true);
equal<Docs["nul"], null>(true);
equal<Docs["nullable"], string | null>(true);
equal<Docs["num"], number>(true);
equal<Docs["list"], number[]>(true);
equal<Docs["obj"], { "a b": string; n: number | null }>(true);
equal<Docs["str"], string>(true);
// @ts-expect-error The helper rejects a wrong expectation.
equal<Docs["str"], number>(true);
`,
  );
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve("typescript/bin/tsc")),
      "--noEmit",
      "--strict",
      "--exactOptionalPropertyTypes",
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
