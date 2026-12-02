import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";

import { decodeGeneratorPlugin } from "@uncutsql/core";
import { typeScriptApplicationContract } from "@uncutsql/typescript";
import type { TypeScriptColumn, TypeScriptValueType } from "@uncutsql/typescript";

import { generator, renderColumnTypes, renderValueTypes } from "../src/index.ts";
import { printNode } from "../src/print.ts";

const string = { kind: "primitive", name: "string" } as const;
const number = { kind: "primitive", name: "number" } as const;
const nullValue = { kind: "null" } as const;
const token = {
  kind: "external",
  reference: { exportName: "Token", moduleSpecifier: "./opaque.mjs" },
} as const;
const array = (element: TypeScriptValueType) => ({ element, kind: "array" }) as const;
const object = (...entries: [string, TypeScriptValueType][]) =>
  ({ kind: "object", properties: entries.map(([name, value]) => ({ name, value })) }) as const;
const nullable = (value: Exclude<TypeScriptValueType, { readonly kind: "union" }>) =>
  ({ kind: "union", members: [value, nullValue] }) as const;

// Fresh objects, so sameValue cannot rely on reference equality.
const entries = () =>
  array(nullable(object(["key", string], ["value", nullable(array(nullable(number)))])));

test("renders readonly arrays and single-line object literals with quoted keys", () => {
  const { imports, namedTypes, values } = renderValueTypes(
    [{ id: "pair", name: "Pair", value: object(["first", number], ["second", string]) }],
    [
      array(string),
      array(nullable(string)),
      array(array(number)),
      nullable(array(number)),
      object(["a b", string], ["__proto__", nullable(number)], ['q"', array(token)]),
      object(),
      array({ id: "pair", kind: "named" }),
      object(["id", { base: array(string), identity: "tags", kind: "brand" }]),
      entries(),
    ],
  );
  assert.deepEqual(imports.map(printNode), [
    'import type { Token } from "./opaque.mjs";',
    'import type { Brand } from "@uncutsql/typescript";',
  ]);
  assert.deepEqual(namedTypes.map(printNode), [
    'export type Pair = { readonly "first": number; readonly "second": string; };',
  ]);
  assert.deepEqual(values.map(printNode), [
    "readonly string[]",
    "readonly (string | null)[]",
    "readonly (readonly number[])[]",
    "readonly number[] | null",
    '{ readonly "a b": string; readonly "__proto__": number | null; readonly "q\\"": readonly Token[]; }',
    "{}",
    "readonly Pair[]",
    '{ readonly "id": Brand<readonly string[], "tags">; }',
    'readonly ({ readonly "key": string; readonly "value": readonly (number | null)[] | null; } | null)[]',
  ]);
});

test("prints allowed values as a union of string literals", () => {
  const plans = {
    kind: "union",
    members: [
      { kind: "literal", value: "free" },
      { kind: "literal", value: "pro" },
    ],
  } as const;
  const { values } = renderValueTypes([], [plans, array(plans)]);
  assert.deepEqual(values.map(printNode), ['"free" | "pro"', 'readonly ("free" | "pro")[]']);
});

const forbidden = { allowed: false } as const;
const required = (value: TypeScriptValueType) =>
  ({ allowed: true, omission: "required", value }) as const;
const omittable = (value: TypeScriptValueType) =>
  ({ allowed: true, omission: "allowed", value }) as const;
const column = (
  key: string,
  select: TypeScriptValueType,
  insert: TypeScriptColumn["insert"],
  update: TypeScriptColumn["update"],
): TypeScriptColumn => ({
  identity: { key, table: { name: "documents" } },
  insert,
  propertyName: key,
  select,
  update,
});

const columns = [
  column("entries", entries(), required(entries()), omittable(entries())),
  column("tags", array(string), omittable(array(string)), omittable(array(string))),
  column(
    "point",
    object(["x", number], ["y", number]),
    required(object(["y", number], ["x", number])),
    omittable(object(["x", number], ["y", number])),
  ),
  column("scores", array(number), required(array(nullable(number))), omittable(array(number))),
  column("tokens", array(token), required(array(token)), omittable(array(token))),
  column("labels", object(["a b", string]), forbidden, forbidden),
];

test("chooses Generated and ColumnType by structural equality, in property order", () => {
  const { columns: rendered } = renderColumnTypes([], columns);
  assert.deepEqual(rendered.map(printNode), [
    'readonly ({ readonly "key": string; readonly "value": readonly (number | null)[] | null; } | null)[]',
    "Generated<readonly string[]>",
    'ColumnType<{ readonly "x": number; readonly "y": number; }, { readonly "y": number; readonly "x": number; }, { readonly "x": number; readonly "y": number; }>',
    "ColumnType<readonly number[], readonly (number | null)[], readonly number[]>",
    "readonly Token[]",
    'GeneratedAlways<{ readonly "a b": string; }>',
  ]);
});

test("strictly compiles composite columns against Kysely", (t) => {
  const plugin = Effect.runSync(decodeGeneratorPlugin(generator));
  const content = Effect.runSync(
    plugin.generate(
      typeScriptApplicationContract,
      {
        contract: typeScriptApplicationContract,
        diagnostics: [],
        namedTypes: [],
        relations: [
          {
            columns,
            identity: { name: "documents" },
            kind: "table",
            propertyName: "documents",
            status: "mapped",
          },
        ],
      },
      {},
    ),
  ).artifacts[0]!.content;
  const directory = mkdtempSync(join(tmpdir(), "uncutsql-kysely-composites-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(directory, "node_modules"),
    "dir",
  );
  writeFileSync(join(directory, "database.mts"), content);
  writeFileSync(join(directory, "opaque.mts"), 'export type Token = "token";\n');
  writeFileSync(
    join(directory, "consumer.mts"),
    `
import type { Insertable, Kysely, Selectable, Updateable } from "kysely";
import type { DB } from "./database.mjs";

declare const db: Kysely<DB>;
declare const row: Selectable<DB["documents"]>;
const first: string | undefined = row.entries[0]?.key;
const values: readonly (number | null)[] | null | undefined = row.entries[0]?.value;
const label: string = row.labels["a b"];
const x: number = row.point.x;
// @ts-expect-error Selected arrays are readonly.
row.tags.push("tag");
// @ts-expect-error Selected object properties are readonly.
row.point.x = 1;

const minimal: Insertable<DB["documents"]> = {
  entries: [null, { key: "k", value: null }, { key: "k", value: [1, null] }],
  point: { x: 1, y: 2 },
  scores: [1, null],
  tokens: ["token"],
};
const mutable: string[] = ["a"];
const update: Updateable<DB["documents"]> = { tags: mutable, scores: [1] };
db.insertInto("documents").values(minimal);
db.updateTable("documents").set(update);

// @ts-expect-error Entries are required on insert.
const missing: Insertable<DB["documents"]> = { point: { x: 1, y: 2 }, scores: [], tokens: [] };
// @ts-expect-error Every object property is required.
db.insertInto("documents").values({ ...minimal, point: { x: 1 } });
// @ts-expect-error Elements keep their type.
db.insertInto("documents").values({ ...minimal, tags: [1] });
// @ts-expect-error The update excludes null elements.
db.updateTable("documents").set({ scores: [null] });
// @ts-expect-error External elements keep their opaque type.
db.insertInto("documents").values({ ...minimal, tokens: ["other"] });
// @ts-expect-error The labels column is never written.
db.updateTable("documents").set({ labels: { "a b": "label" } });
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
    { cwd: directory, encoding: "utf8" },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
