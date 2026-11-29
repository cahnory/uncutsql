import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { typeScriptApplicationContract } from "@uncutsql/typescript";
import type {
  TypeScriptApplicationSchema,
  TypeScriptNamedType,
  TypeScriptValueType,
} from "@uncutsql/typescript";

import { renderValueTypes } from "../src/index.ts";
import { printNode } from "../src/print.ts";

const print = ({ imports, namedTypes, values }: ReturnType<typeof renderValueTypes>) => ({
  imports: imports.map(printNode),
  namedTypes: namedTypes.map(printNode),
  values: values.map(printNode),
});

const renderSchema = (schema: TypeScriptApplicationSchema) =>
  print(
    renderValueTypes(
      schema.namedTypes,
      schema.relations.flatMap((relation) =>
        relation.status === "mapped" ? relation.columns.map((column) => column.select) : [],
      ),
      ["DB"],
    ),
  );

const mappedSchema = (
  namedTypes: readonly TypeScriptNamedType[],
  values: readonly TypeScriptValueType[],
): TypeScriptApplicationSchema => ({
  contract: typeScriptApplicationContract,
  diagnostics: [],
  namedTypes,
  relations: [
    {
      columns: values.map((select, index) => ({
        identity: { key: String(index), table: { name: "records" } },
        insert: { allowed: false },
        propertyName: String(index),
        select,
        update: { allowed: false },
      })),
      identity: { name: "records" },
      kind: "table",
      propertyName: "records",
      status: "mapped",
    },
  ],
});

const external = (moduleSpecifier: string, exportName: string): TypeScriptValueType => ({
  kind: "external",
  reference: { exportName, moduleSpecifier },
});

test("renders unbranded mapped values and literal spellings", () => {
  const result = renderSchema(
    mappedSchema(
      [],
      [
        { kind: "primitive", name: "string" },
        { kind: "primitive", name: "number" },
        { kind: "primitive", name: "boolean" },
        { kind: "primitive", name: "bigint" },
        { kind: "binary", name: "Uint8Array" },
        { kind: "date", name: "Date" },
        { kind: "null" },
        {
          kind: "union",
          members: [
            { kind: "literal", value: 'a"\\\n\r\u2028\u2029\ud800' },
            { kind: "literal", value: -1e-7 },
            { kind: "literal", value: -9007199254740993n },
            { kind: "literal", value: false },
            { kind: "null" },
          ],
        },
        { kind: "literal", value: -0 },
      ],
    ),
  );
  assert.deepEqual(result, {
    imports: [],
    namedTypes: [],
    values: [
      "string",
      "number",
      "boolean",
      "bigint",
      "Uint8Array",
      "Date",
      "null",
      '"a\\"\\\\\\n\\r\\u2028\\u2029\\uD800" | -1e-7 | -9007199254740993n | false | null',
      "-0",
    ],
  });
});

test("allocates stable aliases across collisions and escapes import metadata", () => {
  const definitions: readonly TypeScriptNamedType[] = [
    { id: "c", name: "Date", value: { kind: "date", name: "Date" } },
    { id: "b", name: "row-key", value: { id: "a", kind: "named" } },
    { id: "a", name: "Row key", value: { kind: "primitive", name: "number" } },
    { id: "d", name: "DB", value: { kind: "binary", name: "Uint8Array" } },
  ];
  const values = [
    external("./a.mjs", "Row_key"),
    external("./b.mjs", "Row_key"),
    external("./a.mjs", "Row_key"),
    external('./quote"\\\n\u2028.mjs', 'name"\\\n'),
    external("./a.mjs", "default"),
    external("./a.mjs", "Date"),
  ];
  const result = renderSchema(mappedSchema(definitions, values));
  assert.deepEqual(result, {
    imports: [
      'import type { Date as Date_3 } from "./a.mjs";',
      'import type { Row_key as Row_key_3 } from "./a.mjs";',
      'import type { default as Default } from "./a.mjs";',
      'import type { Row_key as Row_key_4 } from "./b.mjs";',
      'import type { "name\\"\\\\\\n" as Name___ } from "./quote\\"\\\\\\n\\u2028.mjs";',
    ],
    namedTypes: [
      "export type Row_key = number;",
      "export type Row_key_2 = Row_key;",
      "export type Date_2 = Date;",
      "export type DB_2 = Uint8Array;",
    ],
    values: ["Row_key_3", "Row_key_4", "Row_key_3", "Name___", "Default", "Date_3"],
  });
  const reordered = renderSchema(mappedSchema([...definitions].reverse(), [...values].reverse()));
  assert.deepEqual(reordered, { ...result, values: [...result.values].reverse() });
});

test("reports invalid named references and numeric literals", () => {
  const named = { id: "ref", kind: "named" } as const;
  const definition = { id: "ref", name: "Ref", value: named };
  assert.throws(() => renderValueTypes([], [named]), { code: "missing-typescript-type" });
  assert.throws(() => renderValueTypes([definition, definition], []), {
    code: "duplicate-typescript-type",
  });
  assert.throws(() => renderValueTypes([definition], []), { code: "cyclic-typescript-type" });
  assert.throws(() => renderValueTypes([], [{ kind: "literal", value: Infinity }]), {
    code: "invalid-typescript-literal",
  });
});

test("strictly compiles independent outputs with shared brands, distinct brands and opaque imports", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "uncutsql-kysely-types-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(directory, "node_modules"),
    "dir",
  );

  const identity = '["explicit","sample","quoted\\"\\\\key"]\u2029';
  const branded = {
    base: {
      kind: "union",
      members: [
        { kind: "literal", value: "account" },
        { kind: "literal", value: -123n },
      ],
    },
    identity,
    kind: "brand",
  } as const;

  const a = renderSchema(
    mappedSchema(
      [
        { id: "alias", name: "Brand", value: branded },
        { id: "external-type", name: "Default", value: { kind: "primitive", name: "boolean" } },
      ],
      [
        { id: "alias", kind: "named" },
        external("./external.mjs", "default"),
        external("./external.mjs", "odd-name"),
      ],
    ),
  );
  const b = renderSchema(mappedSchema([], [branded, { ...branded, identity: identity + "other" }]));

  for (const [fileName, output] of [
    ["a.mts", a],
    ["b.mts", b],
  ] as const) {
    writeFileSync(
      join(directory, fileName),
      [
        ...output.imports,
        ...output.namedTypes,
        ...output.values.map((value, index) => `export type Value${index} = ${value};`),
      ].join("\n") + "\n",
    );
  }
  writeFileSync(
    join(directory, "external.mts"),
    "export default interface Opaque { readonly opaque: string }\n" +
      'type Odd = "odd";\nexport type { Odd as "odd-name" };\n',
  );
  writeFileSync(
    join(directory, "consumer.mts"),
    `
import type { Value0 as A, Value1 as DefaultImport, Value2 as QuotedImport } from "./a.mjs";
import type { Value0 as B, Value1 as Distinct } from "./b.mjs";
import type { Brand } from "@uncutsql/typescript";
declare const a: A;
declare const b: B;
declare const distinct: Distinct;
type Canonical = Brand<"account" | -123n, ${JSON.stringify(identity)}>;
declare const canonical: Canonical;
const fromA: B = a;
const fromB: A = b;
const fromCanonical: A = canonical;
const toCanonical: Canonical = a;
const base: "account" | -123n = a;
const opaque: DefaultImport = { opaque: "value" };
const odd: QuotedImport = "odd";
// @ts-expect-error Distinct brand identities are incompatible.
const wrongBrand: A = distinct;
// @ts-expect-error A plain value lacks the brand.
const unbranded: A = "account";
// @ts-expect-error The second imported type preserves its literal domain.
const wrongOpaque: QuotedImport = "other";
`,
  );
  const compiler = fileURLToPath(import.meta.resolve("typescript/bin/tsc"));
  const result = spawnSync(
    process.execPath,
    [
      compiler,
      "--noEmit",
      "--strict",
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
