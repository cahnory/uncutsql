import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Effect, Result } from "effect";
import { z } from "zod";

import { decodeGeneratorPlugin } from "@uncutsql/core";
import type { CodegenError, SemanticColumn } from "@uncutsql/core";
import { generator } from "@uncutsql/generator-zod";
import { typeScriptApplicationContract as contract, mapper } from "@uncutsql/typescript";
import type {
  TypeScriptApplicationSchema,
  TypeScriptColumn,
  TypeScriptValueType,
} from "@uncutsql/typescript";
import { limitRows, limitSchema } from "@uncutsql/typescript/limit-values";

import { renderZodModule } from "../src/zod-module.ts";

const string = { kind: "primitive", name: "string" } as const;
const number = { kind: "primitive", name: "number" } as const;
const nullValue = { kind: "null" } as const;
const literal = (value: bigint | boolean | number | string) =>
  ({ kind: "literal", value }) as const;

const columnOf = (table: string, key: string, value: TypeScriptValueType) => ({
  database: { declared: { status: "unknown" } as const },
  identity: { key, table: { name: table } },
  insert: { allowed: true, omission: "required", value } as const,
  propertyName: key,
  select: value,
  update: { allowed: true, omission: "allowed", value } as const,
});
const tableOf = (name: string, columns: [string, TypeScriptValueType][]) =>
  ({
    columns: columns.map(([key, value]) => columnOf(name, key, value)),
    foreignKeys: [],
    identity: { name },
    keys: [],
    kind: "table",
    propertyName: name,
    status: "mapped",
  }) as const;
const schemaOf = (
  columns: [string, TypeScriptValueType][],
  namedTypes: TypeScriptApplicationSchema["namedTypes"] = [],
): TypeScriptApplicationSchema => ({
  brand: { kind: "string", name: "~uncutsql/brand" },
  contract,
  diagnostics: [],
  dialect: "sqlite",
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
const typecheck = (cwd: string, file = "consumer.mts") => {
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
    brand: { kind: "string", name: "~uncutsql/brand" },
    contract,
    diagnostics: [],
    dialect: "sqlite",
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
    () => Result.getOrThrow(renderZodModule(schemaOf([["n", literal(Number.POSITIVE_INFINITY)]]))),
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
  typecheck(cwd);
});

const writableColumn = (
  key: string,
  select: TypeScriptValueType,
  insert: TypeScriptColumn["insert"],
  update: TypeScriptColumn["update"],
  comment?: string,
): TypeScriptColumn => ({
  ...(comment ? { comment } : {}),
  database: { declared: { status: "unknown" } },
  identity: { key, table: { name: "items" } },
  insert,
  propertyName: key,
  select,
  update,
});
const allowed = <O extends "allowed" | "required">(value: TypeScriptValueType, omission: O) =>
  ({ allowed: true, omission, value }) as const;
const nullableString: TypeScriptValueType = { kind: "union", members: [string, nullValue] };

const itemsSchema = (): TypeScriptApplicationSchema => ({
  brand: { kind: "string", name: "~uncutsql/brand" },
  contract,
  diagnostics: [],
  dialect: "sqlite",
  namedTypes: [],
  relations: [
    {
      columns: [
        writableColumn("id", number, allowed(number, "allowed"), allowed(number, "allowed")),
        writableColumn(
          "label",
          string,
          allowed(string, "allowed"),
          allowed(string, "allowed"),
          "The label.",
        ),
        writableColumn(
          "note",
          nullableString,
          allowed(nullableString, "allowed"),
          allowed(nullableString, "allowed"),
        ),
        writableColumn("total", number, { allowed: false }, { allowed: false }),
        writableColumn(
          "owner",
          nullableString,
          allowed(nullableString, "required"),
          allowed(nullableString, "allowed"),
        ),
      ],
      comment: "The items.",
      foreignKeys: [],
      identity: { name: "items" },
      keys: [],
      kind: "table",
      propertyName: "items",
      status: "mapped",
    },
    {
      identity: { name: "item_view" },
      kind: "view",
      name: "item_view",
      status: "unsupported",
    },
  ],
});

test("insert and update schemas follow omission, prohibition and strictness", async (t) => {
  const cwd = workspace(t);
  const { tables } = await load(cwd, contentOf(itemsSchema()));
  const { insert, select, update } = tables.items as Record<string, z.ZodType>;
  assert.deepEqual(Object.keys(tables.items), ["select", "insert", "update"]);

  assert.equal(insert!.safeParse({ owner: null }).success, true);
  assert.equal(insert!.safeParse({ label: "a", owner: "x" }).success, true);
  assert.equal(insert!.safeParse({ id: undefined, owner: null }).success, false);
  assert.equal(insert!.safeParse({ label: "a" }).success, false, "required nullable insert");
  assert.equal(insert!.safeParse({ owner: undefined }).success, false);
  assert.equal(insert!.safeParse({ lable: "a", owner: null }).success, false);
  const generated = insert!.safeParse({ owner: null, total: 1 });
  assert.equal(generated.success, false);
  assert.deepEqual(generated.error?.issues[0]?.path, ["total"]);
  assert.equal(insert!.safeParse({ owner: null, total: undefined }).success, false);

  assert.equal(update!.safeParse({}).success, true);
  assert.equal(update!.safeParse({ owner: null }).success, true);
  assert.equal(update!.safeParse({ label: undefined }).success, false);
  assert.equal(update!.safeParse({ lable: "a" }).success, false);
  assert.equal(update!.safeParse({ total: 2 }).success, false);

  const row = { id: 1, label: "a", note: null, owner: null, total: 3 };
  assert.deepEqual(select!.parse({ ...row, extra: 1 }), row);
});

test("the module carries table and column comments", () => {
  const content = contentOf(itemsSchema());
  assert.equal(content.split("The items.").length - 1, 2, content);
  assert.equal(content.split("The label.").length - 1, 3, content);
});

test("a view is omitted with a zod-omitted-relation warning", () => {
  const result = Effect.runSync(generate(itemsSchema()));
  const warning = result.diagnostics?.find((d) => d.code === "zod-omitted-relation");
  assert.ok(warning, JSON.stringify(result.diagnostics));
  assert.ok(!result.artifacts[0]!.content.includes("item_view"));
});

test("a __proto__ key Zod cannot carry is a generation error", () => {
  const protoObject: TypeScriptValueType = {
    kind: "object",
    properties: [{ name: "__proto__", value: number }],
  };
  const subject = (key: string) => [{ identity: { key, table: { name: "docs" } }, kind: "column" }];

  const column = failure(schemaOf([["__proto__", string]]));
  assert.equal(column.code, "zod-unrepresentable-key");
  assert.deepEqual(column.diagnostics?.[0]?.subjects, subject("__proto__"));
  assert.match(column.message, /"__proto__".*Rename it or map it/);

  const nested = failure(schemaOf([["tags", { element: protoObject, kind: "array" }]]));
  assert.equal(nested.code, "zod-unrepresentable-key");
  assert.deepEqual(nested.diagnostics?.[0]?.subjects, subject("tags"));
  assert.ok(nested.message.includes('"tags"[]."__proto__"'), nested.message);

  const inUnion = failure(schemaOf([["u", { kind: "union", members: [string, protoObject] }]]));
  assert.ok(inUnion.message.includes('"u"."__proto__"'), inUnion.message);

  const branded = failure(schemaOf([["b", { base: protoObject, identity: "x", kind: "brand" }]]));
  assert.equal(branded.code, "zod-unrepresentable-key");
  assert.deepEqual(branded.diagnostics?.[0]?.subjects, subject("b"));
  assert.ok(branded.message.includes('"b"."__proto__"'), branded.message);

  const brandedNamed = failure(
    schemaOf(
      [],
      [{ id: "x", name: "X", value: { base: protoObject, identity: "x", kind: "brand" } }],
    ),
  );
  assert.equal(brandedNamed.code, "zod-unrepresentable-key");
  assert.deepEqual(brandedNamed.diagnostics?.[0]?.subjects, []);
  assert.ok(brandedNamed.message.includes('"x"."__proto__"'), brandedNamed.message);

  const onInsertOnly: TypeScriptApplicationSchema = {
    ...schemaOf([]),
    relations: [
      {
        ...tableOf("docs", []),
        columns: [
          {
            ...columnOf("docs", "w", string),
            insert: { allowed: true, omission: "required", value: protoObject },
          },
        ],
      },
    ],
  };
  assert.equal(failure(onInsertOnly).code, "zod-unrepresentable-key");

  const named = failure(
    schemaOf([], [{ id: "bad", name: "Bad", value: { element: protoObject, kind: "array" } }]),
  );
  assert.equal(named.code, "zod-unrepresentable-key");
  assert.deepEqual(named.diagnostics?.[0]?.subjects, []);
  assert.ok(named.message.includes('"bad"[]."__proto__"'), named.message);
});

test("a __proto__ table property is accepted and is an own property of tables", async (t) => {
  const cwd = workspace(t);
  const schema: TypeScriptApplicationSchema = {
    ...schemaOf([]),
    relations: [{ ...tableOf("docs", [["a", string]]), propertyName: "__proto__" }],
  };
  const { tables } = await load(cwd, contentOf(schema));
  assert.equal(Object.hasOwn(tables, "__proto__"), true);
  assert.deepEqual(Object.keys(tables.__proto__), ["select", "insert", "update"]);
});

test("a table alias never shadows the global Uint8Array used by binary columns", async (t) => {
  const cwd = workspace(t);
  const schema: TypeScriptApplicationSchema = {
    ...schemaOf([]),
    relations: [tableOf("uint8Array", [["col", { kind: "binary", name: "Uint8Array" }]])],
  };
  const content = contentOf(schema);
  const mod = await load(cwd, content);
  const select: z.ZodType = mod.tables.uint8Array.select;
  assert.equal(select.safeParse({ col: Buffer.from([1]) }).success, true);
  assert.equal(select.safeParse({ col: [1] }).success, false);
  assert.ok(content.includes("export const Uint8Array_2 ="), content);
  assert.equal(Object.hasOwn(mod, "Uint8Array"), false);
  assert.equal(Object.hasOwn(mod, "Uint8Array_2"), true);
});

test("insert input types follow exactOptionalPropertyTypes", async (t) => {
  const cwd = workspace(t);
  writeFileSync(join(cwd, "schemas.mts"), contentOf(itemsSchema()));
  writeFileSync(
    join(cwd, "consumer.mts"),
    `
import type { z } from "zod";
import type { Items, tables } from "./schemas.mjs";

type Insert = z.input<typeof tables.items.insert>;
const ok: Insert = { owner: null };
// @ts-expect-error Explicit undefined is not omission.
const undef: Insert = { id: undefined, owner: null };
// @ts-expect-error The required nullable insert cannot be omitted.
const missing: Insert = {};
// @ts-expect-error A generated column accepts no value.
const total: Insert = { owner: null, total: 1 };
const never: Insert["total"] = undefined as never;
// @ts-expect-error The key is typed never, not number.
const notNever: Insert["total"] = 1 as number;
const row: Items["total"] = 1;
export { ok, undef, missing, total, never, notNever, row };
`,
  );
  typecheck(cwd);
});

const keyedSchema = () => {
  const known = <T>(value: T) => ({ status: "known", value }) as const;
  const identity = { catalog: "main", name: "accounts" };
  const id: SemanticColumn = {
    computed: known(null),
    default: known("none"),
    identity: { key: "id", table: identity },
    identityGeneration: known("by-default"),
    insert: {
      allowed: known(true),
      explicitNull: known("generates-value"),
      omission: known("allowed"),
    },
    name: "id",
    readNullable: known(false),
    type: {
      declared: known({ kind: "integer" }),
      enforcement: known("enforced"),
      possibleValues: known([{ kind: "integer" }]),
    },
    update: { allowed: known(true), explicitNull: known("rejected") },
  };
  return Effect.runSync(
    mapper.map(
      {
        dialect: "sqlite",
        relations: [
          {
            columns: [id],
            foreignKeys: [],
            identity,
            keys: [{ columns: ["id"], kind: "primary" }],
            kind: "table",
            name: "accounts",
            status: "resolved",
          },
        ],
      },
      {},
    ),
  ).schema;
};

test("a brand renders canonicalBrand with Brand declared in place and never .brand()", () => {
  const content = contentOf(keyedSchema());
  assert.match(
    content,
    /import \{ z \} from "zod";\n\nexport type Brand<Base, Identity extends string> = Base & \{ readonly "~uncutsql\/brand": Identity; \};\n\nconst canonicalBrand = <S extends z\.ZodType, const Id extends string>\(base: S, _id: Id\) => base as unknown as z\.ZodType<Brand<z\.output<S>, Id>, z\.input<S>>;\n\nexport const AccountsId = canonicalBrand\(z\.number\(\), /,
  );
  assert.match(content, /export type AccountsId = z\.output<typeof AccountsId>;/);
  assert.doesNotMatch(content, /\.brand\(/);
  assert.doesNotMatch(contentOf(schemaOf([["a", string]])), /canonicalBrand|Brand/);
  // The symbol property imports the Brand of @uncutsql/typescript, and exports it alike.
  assert.match(
    contentOf({ ...keyedSchema(), brand: { kind: "symbol" } }),
    /import \{ z \} from "zod";\n\nimport type \{ Brand \} from "@uncutsql\/typescript";\nexport type \{ Brand \};\n\nconst canonicalBrand/,
  );
});

test("a branded key parses to the base value and is typed as the canonical Brand", async (t) => {
  const cwd = workspace(t);
  const schemas = await load(cwd, contentOf(keyedSchema()));
  assert.equal(schemas.Accounts.select.parse({ id: 7 }).id, 7);
  assert.equal(schemas.Accounts.select.safeParse({ id: "7" }).success, false);
  writeFileSync(
    join(cwd, "consumer.mts"),
    `
import type { z } from "zod";
import { Accounts, type AccountsId, type Brand, tables } from "./schemas.mjs";

const id = Accounts.select.parse({ id: 1 }).id;
export const branded: Brand<number, "${JSON.stringify(["column", null, "main", null, "accounts", "id"]).replaceAll('"', '\\"')}"> = id;
export const named: AccountsId = id;
// @ts-expect-error A plain number is not a key.
export const plain: AccountsId = 1;
export const insert: z.input<typeof tables.accounts.insert> = { id: 1 };
export const unbranded: number = id;
`,
  );
  typecheck(cwd);
});

test("the shared limit table gives the expected result for every row", async (t) => {
  const cwd = workspace(t);
  const { tables } = await load(cwd, contentOf(limitSchema));
  for (const { accepted, column, value } of limitRows) {
    for (const operation of ["insert", "update"] as const) {
      const schema: z.ZodType = tables.Limits[operation];
      assert.equal(
        schema.safeParse({ [column]: value }).success,
        accepted,
        `${operation} ${column} ${String(value)}`,
      );
    }
  }
  typecheck(cwd, "schemas.mts");
});

test("checks are printed in a fixed order, with bigint bounds on a bigint", () => {
  const content = contentOf(limitSchema);
  for (const text of [
    "z.number().check(z.int(), z.gte(-32768), z.lte(32767))",
    "z.bigint().check(z.gte(-9223372036854775808n), z.lte(9223372036854775807n))",
    "z.string().check(z.maxLength(3))",
    "z.string().check(z.regex(/^(?=[+-]?\\.?\\d)[+-]?0*\\d{0,10}(?:\\.\\d{0,2})?$/))",
    "z.union([z.number(), z.nan()]).check(z.refine(fitsDecimal(12, 2)))",
    "z.union([z.number(), z.nan(), z.literal(Infinity), z.literal(-Infinity)])",
    "z.union([z.number(), z.literal(Infinity), z.literal(-Infinity)])",
  ]) {
    assert.ok(content.includes(text), `${text}\nnot found in\n${content}`);
  }
  const [table] = limitSchema.relations;
  assert.ok(table?.status === "mapped");
  const reversed = { ...table, columns: [...table.columns].reverse() };
  assert.equal(contentOf({ ...limitSchema, relations: [reversed] }), content);
});

test("fitsDecimal is declared once when a number has a decimal limit, otherwise not", () => {
  // Two number columns with a decimal limit, each in insert and update.
  const amount: TypeScriptValueType = {
    kind: "limited",
    limits: { decimal: { digits: 4, scale: 2 } },
    value: number,
  };
  const twice = contentOf(
    schemaOf([
      ["a", amount],
      ["b", amount],
    ]),
  );
  assert.equal(twice.split("const fitsDecimal =").length, 2, twice);
  const text = contentOf(schemaOf([["a", { ...amount, value: string }]]));
  assert.doesNotMatch(text, /fitsDecimal/);
});

test("select schemas carry no checks and differ only in their numbers", () => {
  const selectOf = (content: string) =>
    content.slice(content.indexOf("select: z.object("), content.indexOf("insert:"));
  const [table] = limitSchema.relations;
  assert.ok(table?.status === "mapped");
  // The same table without limits or non-finite numbers.
  const plain = contentOf({
    ...limitSchema,
    relations: [
      {
        ...table,
        columns: table.columns.map((column) => {
          assert.ok(column.select.kind === "primitive");
          const select = { kind: "primitive", name: column.select.name } as const;
          return { ...column, insert: { allowed: false }, select, update: { allowed: false } };
        }),
      },
    ],
  });
  const select = selectOf(contentOf(limitSchema));
  assert.doesNotMatch(select, /\.check\(/);
  assert.equal(
    select.replaceAll(/z\.union\(\[z\.number\(\)[^\]]*\]\)/g, "z.number()"),
    selectOf(plain),
  );
});

test("a table alias never shadows the globals used by number checks", async (t) => {
  const cwd = workspace(t);
  const value: TypeScriptValueType = {
    kind: "limited",
    limits: { decimal: { digits: 4, scale: 2 } },
    value: { ...number, nonFinite: ["Infinity"] },
  };
  const names = ["infinity", "math", "number", "string"];
  const { tables } = await load(
    cwd,
    contentOf({ ...schemaOf([]), relations: names.map((name) => tableOf(name, [["a", value]])) }),
  );
  for (const name of names) {
    const insert: z.ZodType = tables[name].insert;
    assert.equal(insert.safeParse({ a: Infinity }).success, true, name);
    assert.equal(insert.safeParse({ a: 1.005 }).success, false, name);
  }
});

test("checked brands stay one named type, keep their brand and leave NULL alone", async (t) => {
  const cwd = workspace(t);
  const bases = { big: "bigint", num: "number", text: "string" } as const;
  const limits = {
    big: { maximum: "5", minimum: "-5" },
    num: { integer: true, maximum: "5", minimum: "-5" },
    text: { maxLength: 2 },
  } as const;
  const keys = ["big", "num", "text"] as const;
  const columns = keys.map((key) => {
    const select = { id: key, kind: "named" } as const;
    const value = { kind: "limited", limits: limits[key], value: select } as const;
    return {
      ...columnOf("docs", key, select),
      insert: allowed(value, "required"),
      update: allowed({ kind: "union", members: [value, nullValue] }, "allowed"),
    };
  });
  const content = contentOf({
    ...schemaOf(
      [],
      keys.map((key) => ({
        id: key,
        name: `${key}Id`,
        value: {
          base: { kind: "primitive", name: bases[key] },
          identity: key,
          kind: "brand",
        },
      })),
    ),
    relations: [{ ...tableOf("docs", []), columns }],
  });
  assert.equal(content.split("canonicalBrand(").length, 4, content);
  const { tables } = await load(cwd, content);
  const update: z.ZodType = tables.docs.update;
  assert.equal(update.safeParse({ big: null, num: null, text: null }).success, true);
  assert.equal(update.safeParse({ num: 6 }).success, false);
  assert.equal(update.safeParse({ big: 6n }).success, false);
  assert.equal(update.safeParse({ text: "abc" }).success, false);
  writeFileSync(
    join(cwd, "consumer.mts"),
    `
import { type Brand, tables } from "./schemas.mjs";

const row = tables.docs.insert.parse({});
export const big: Brand<bigint, "big"> = row.big;
export const num: Brand<number, "num"> = row.num;
export const text: Brand<string, "text"> = row.text;
// @ts-expect-error A checked key keeps its identity.
export const other: Brand<number, "other"> = row.num;
`,
  );
  typecheck(cwd);
});
