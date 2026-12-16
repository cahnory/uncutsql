import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect, Result } from "effect";

import { CodegenError, decodeGeneratorPlugin } from "@uncutsql/core";
import { typeScriptApplicationContract } from "@uncutsql/typescript";
import type {
  TypeScriptColumn,
  TypeScriptNamedType,
  TypeScriptValueType,
} from "@uncutsql/typescript";
import { printNode } from "@uncutsql/typescript";

import { renderColumnTypes as renderNodes } from "../src/column-types.ts";
import { generator } from "../src/index.ts";

/** Brands use the default string property. */
const renderColumnTypes = (
  mappedTypes: readonly TypeScriptNamedType[],
  mappedColumns: readonly TypeScriptColumn[],
  reservedNames: readonly string[] = [],
) => {
  const { columns, imports, namedTypes } = Result.getOrThrow(
    renderNodes(mappedTypes, mappedColumns, stringBrand, reservedNames),
  );
  return {
    columns: columns.map(printNode),
    imports: imports.map(printNode),
    namedTypes: namedTypes.map(printNode),
  };
};

const stringBrand = { kind: "string", name: "~uncutsql/brand" } as const;
const string = { kind: "primitive", name: "string" } as const;
const number = { kind: "primitive", name: "number" } as const;
const nullValue = { kind: "null" } as const;
const opaque = {
  kind: "external",
  reference: { exportName: "Generated", moduleSpecifier: "./opaque.mjs" },
} as const;
const forbidden = { allowed: false } as const;

const column = (
  key: string,
  select: TypeScriptValueType,
  insert: TypeScriptColumn["insert"],
  update: TypeScriptColumn["update"],
): TypeScriptColumn => ({
  database: { declared: { status: "unknown" } },
  identity: { key, table: { catalog: "db", name: "accounts", schema: "billing" } },
  insert,
  propertyName: key,
  select,
  update,
});

const required = (value: TypeScriptValueType) =>
  ({ allowed: true, omission: "required", value }) as const;
const omittable = (value: TypeScriptValueType) =>
  ({ allowed: true, omission: "allowed", value }) as const;

test("uses only the necessary Kysely imports and avoids binding collisions", () => {
  assert.deepEqual(
    renderColumnTypes([], [column("name", string, required(string), omittable(string))]),
    {
      columns: ["string"],
      imports: [],
      namedTypes: [],
    },
  );

  const id = { id: "id", kind: "named" } as const;
  assert.deepEqual(
    renderColumnTypes(
      [{ id: "id", name: "Generated", value: number }],
      [
        column("id", id, omittable(id), omittable(id)),
        column("readonly", string, forbidden, forbidden),
        column("external", opaque, forbidden, omittable(opaque)),
      ],
      ["ColumnType"],
    ),
    {
      columns: [
        "Generated<Generated_2>",
        "GeneratedAlways<string>",
        "ColumnType_2<Generated_3, never, Generated_3>",
      ],
      imports: [
        'import type { Generated as Generated_3 } from "./opaque.mjs";',
        'import type { ColumnType as ColumnType_2, Generated, GeneratedAlways } from "kysely";',
      ],
      namedTypes: ["export type Generated_2 = number;"],
    },
  );
});

test("reports qualified errors for insert types whose requiredness cannot be preserved", () => {
  const alias = { id: "alias", kind: "named" } as const;
  const reference = { id: "ref", kind: "named" } as const;
  const definitions: readonly TypeScriptNamedType[] = [
    { id: "alias", name: "Alias", value: reference },
    { id: "ref", name: "Reference", value: { kind: "union", members: [string, opaque] } },
  ];
  const conflictingBrand = {
    base: { base: number, identity: "account", kind: "brand" },
    identity: "customer",
    kind: "brand",
  } as const;
  const cases = [
    [nullValue, "nullable"],
    [{ kind: "union", members: [number, nullValue] }, "nullable"],
    [opaque, "opaque"],
    [alias, "opaque"],
    [{ base: alias, identity: "account", kind: "brand" }, "opaque"],
    [conflictingBrand, "empty"],
  ] as const;

  for (const [value, reason] of cases) {
    const mapped = column('input."value', string, required(value), forbidden);
    const code = `kysely-required-${reason}-insert`;
    assert.throws(
      () => renderColumnTypes(definitions, [mapped]),
      (error) => {
        assert.ok(error instanceof CodegenError);
        assert.equal(error.code, code);
        assert.ok(error.message.includes('"db"."billing"."accounts"."input.\\"value"'));
        assert.deepEqual(error.diagnostics, [
          {
            code,
            message: error.message,
            severity: "error",
            subjects: [{ identity: mapped.identity, kind: "column" }],
          },
        ]);
        return true;
      },
    );
  }
});

test("strictly compiles mapped column operations against Kysely", (t) => {
  const account = {
    base: number,
    identity: '["explicit","billing","account"]',
    kind: "brand",
  } as const;
  const accountId = { id: "account", kind: "named" } as const;
  const nullableAccount = { kind: "union", members: [accountId, nullValue] } as const;
  const date = { kind: "date", name: "Date" } as const;
  const columns = [
    column("name", string, required(string), omittable(string)),
    column("id", accountId, omittable(accountId), omittable(accountId)),
    column("parent", nullableAccount, required(accountId), omittable(nullableAccount)),
    column("createdAt", date, forbidden, forbidden),
    column("updatedAt", date, required(string), omittable(number)),
    column("secret", string, omittable(string), forbidden),
    column("note", string, forbidden, omittable(string)),
    column("reviewer", nullableAccount, omittable(nullableAccount), omittable(nullableAccount)),
    column("external", opaque, omittable(opaque), omittable(opaque)),
  ];
  const plugin = Effect.runSync(decodeGeneratorPlugin(generator));
  const moduleFor = (tableName: string, branded = true) =>
    Effect.runSync(
      plugin.generate(
        typeScriptApplicationContract,
        {
          brand: { kind: "string", name: "~uncutsql/brand" },
          contract: typeScriptApplicationContract,
          diagnostics: [],
          dialect: "sqlite",
          namedTypes: [{ id: "account", name: "AccountId", value: branded ? account : number }],
          relations: [
            {
              columns,
              foreignKeys: [],
              identity: { name: tableName },
              keys: [],
              kind: "table",
              propertyName: tableName,
              status: "mapped",
            },
          ],
        },
        {},
      ),
    ).artifacts[0]!.content;
  const directory = mkdtempSync(join(tmpdir(), "uncutsql-kysely-columns-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(directory, "node_modules"),
    "dir",
  );
  writeFileSync(join(directory, "columns.mts"), moduleFor("accounts"));
  writeFileSync(join(directory, "plain.mts"), moduleFor("plain", false));
  writeFileSync(join(directory, "other.mts"), moduleFor("other accounts"));
  writeFileSync(join(directory, "opaque.mts"), 'export type Generated = "external";\n');
  writeFileSync(
    join(directory, "consumer.mts"),
    `
import type { ColumnType, Insertable, Kysely, Selectable, Updateable } from "kysely";
import type { AccountId, AccountsTable as Accounts, Brand, DB } from "./columns.mjs";

import type { DB as PlainDB } from "./plain.mjs";
declare const plain: Kysely<PlainDB>;
plain.updateTable("plain").set({ id: 123 });

declare const id: Brand<number, '["explicit","billing","account"]'>;
declare const wrongId: Brand<number, '["explicit","billing","customer"]'>;
import type { DB as OtherDB } from "./other.mjs";
declare const other: Selectable<OtherDB["other accounts"]>;
declare const db: Kysely<DB>;
db.updateTable("accounts").set({ id: other.id });
declare const row: Selectable<Accounts>;
const parent: AccountId | null = row.parent;
const updatedAt: Date = row.updatedAt;
// @ts-expect-error The mapped parent read can be null.
const nonNullParent: AccountId = row.parent;

const requiredFields = { name: "new", parent: id, updatedAt: "2026-01-01" };
const minimal: Insertable<Accounts> = requiredFields;
const explicit: Insertable<Accounts> = {
  ...requiredFields, id, reviewer: null, external: "external", secret: "initial",
};
const undefinedId: Insertable<Accounts> = { ...requiredFields, id: undefined };
const update: Updateable<Accounts> = { id, parent: null, updatedAt: 123, note: "changed" };
db.selectFrom("accounts").select(["parent", "updatedAt"]);
db.insertInto("accounts").values(minimal);
db.updateTable("accounts").set(update);
db.updateTable("accounts").set({ note: "changed", createdAt: undefined }); // Kysely skips undefined object values.

// @ts-expect-error The plain name field is required.
const missingName: Insertable<Accounts> = { parent: id, updatedAt: "2026-01-01" };
// @ts-expect-error Read nullability does not make the parent insert omittable.
const missingParent: Insertable<Accounts> = { name: "new", updatedAt: "2026-01-01" };
// @ts-expect-error A required input excludes undefined.
db.insertInto("accounts").values({ ...requiredFields, parent: undefined });
// @ts-expect-error The parent insert requires a non-null brand.
db.insertInto("accounts").values({ ...requiredFields, parent: null });
// @ts-expect-error An unbranded number cannot set the generated ID.
db.insertInto("accounts").values({ ...requiredFields, id: 123 });
// @ts-expect-error A different canonical brand cannot set the parent.
db.updateTable("accounts").set({ parent: wrongId });
// @ts-expect-error The insert accepts a string instead of the selected Date.
db.insertInto("accounts").values({ ...requiredFields, updatedAt: new Date() });
// @ts-expect-error The update accepts a number.
db.updateTable("accounts").set({ updatedAt: "2026-01-01" });
// @ts-expect-error Writes to the generated timestamp are forbidden.
db.insertInto("accounts").values({ ...requiredFields, createdAt: new Date() });
// @ts-expect-error The forbidden column has no update value.
db.updateTable("accounts").set({ createdAt: new Date() });
// @ts-expect-error The key/value overload treats undefined as a value.
db.updateTable("accounts").set("createdAt", undefined);
// @ts-expect-error This column only permits inserts.
db.updateTable("accounts").set({ secret: "changed" });
// @ts-expect-error This column only permits updates.
db.insertInto("accounts").values({ ...requiredFields, note: "changed" });

// The target treats explicit null acceptance as permission to omit the column.
type NullableInput = { value: ColumnType<number | null, number | null, never> };
type RequiredInput = { value: ColumnType<number | null, number, never> };
const omittedNullable: Insertable<NullableInput> = {};
const explicitNull: Insertable<NullableInput> = { value: null };
declare const nullableDb: Kysely<{ sample: NullableInput }>;
nullableDb.insertInto("sample").values({});
// @ts-expect-error Removing null from the insert type makes the same column required.
const omittedRequired: Insertable<RequiredInput> = {};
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

test("limits and non-finite numbers leave the generated module unchanged", () => {
  type Atom = Extract<TypeScriptValueType, { kind: "brand" | "limited" | "named" | "primitive" }>;
  const plugin = Effect.runSync(decodeGeneratorPlugin(generator));
  const moduleFor = (limit: boolean) => {
    const base = { base: number, identity: "account", kind: "brand" } as const;
    const id = { id: "account", kind: "named" } as const;
    const wrap = (value: Atom): Atom =>
      limit ? { kind: "limited", limits: { integer: true }, value } : value;
    const read: Atom = limit ? { ...number, nonFinite: ["NaN"] } : number;
    const nullable = (value: TypeScriptValueType) =>
      ({ kind: "union", members: [value, nullValue] }) as TypeScriptValueType;
    return Effect.runSync(
      plugin.generate(
        typeScriptApplicationContract,
        {
          brand: { kind: "string", name: "~uncutsql/brand" },
          contract: typeScriptApplicationContract,
          diagnostics: [],
          dialect: "sqlite",
          namedTypes: [{ id: "account", name: "AccountId", value: base }],
          relations: [
            {
              columns: [
                column("id", id, omittable(wrap(id)), omittable(wrap(id))),
                column("score", read, required(wrap(number)), omittable(wrap(number))),
                column("rank", nullable(read), omittable(nullable(wrap(number))), forbidden),
                column("own", base, required(wrap(base)), forbidden),
              ],
              foreignKeys: [],
              identity: { name: "t" },
              keys: [],
              kind: "table",
              propertyName: "t",
              status: "mapped",
            },
          ],
        },
        {},
      ),
    ).artifacts[0]!.content;
  };
  assert.equal(moduleFor(true), moduleFor(false));
});

test("an inline brand differing only by nonFinite renders as the named brand", () => {
  const brand = (base: TypeScriptValueType) =>
    ({ base, identity: "account", kind: "brand" }) as TypeScriptValueType;
  const id = { id: "account", kind: "named" } as const;
  const inline = brand({ ...number, nonFinite: ["Infinity", "-Infinity"] });
  const namedTypes = [
    {
      id: "account",
      name: "AccountId",
      value: { base: number, identity: "account", kind: "brand" },
    },
  ] as const;
  const render = (...values: TypeScriptValueType[]) => {
    const [select, insert, update] = values as [
      TypeScriptValueType,
      TypeScriptValueType,
      TypeScriptValueType,
    ];
    return renderColumnTypes(namedTypes, [
      column("parent", select, required(insert), omittable(update)),
    ]);
  };
  const expected = render(id, id, id);
  assert.deepEqual(expected.columns, ["AccountId"]);
  assert.deepEqual(render(inline, inline, inline), expected);
  assert.deepEqual(render(inline, brand({ ...number, nonFinite: ["NaN"] }), inline), expected);
});
