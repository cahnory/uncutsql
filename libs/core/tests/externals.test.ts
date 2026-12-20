// ADR 0024 Decisions 1 and 3: external objects and the managed scope.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  checkManagedScope,
  decodeDatabaseSchema,
  diffDatabases,
  externalObjects,
  validateDatabase,
} from "../src/index.ts";
import type { DatabaseFunction, DatabaseSchema, DatabaseTable } from "../src/index.ts";

const table = (schema: string, columns: readonly string[] = ["id"]): DatabaseTable => ({
  columns: columns.map((name) => ({ constraints: [], dataType: "integer", key: name, name })),
  constraints: [],
  identity: { name: "users", schema },
  name: "users",
  options: {},
});
const fn = (schema: string): DatabaseFunction => ({
  definition: { returns: "uuid" },
  identity: { name: "uid", schema },
  name: "uid",
  signature: ["integer"],
});
const namespaces = (...names: string[]) =>
  names.map((name) => ({ identity: { name }, name, options: {} }));
const base: DatabaseSchema = { namespaces: namespaces("public"), tables: [] };
const external: DatabaseSchema = {
  ...base,
  externals: { functions: [fn("auth")], tables: [table("auth")] },
};

test("externals decode with strict fields, and absent equals empty", () => {
  for (const value of [base, external, { ...base, externals: {} }]) {
    assert.deepEqual(
      Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(value)))),
      value,
    );
  }
  for (const [bad, path] of [
    [{ externals: [], tables: [] }, "externals"],
    [{ externals: { views: [] }, tables: [] }, "externals.views"],
    [{ externals: { tables: "bad" }, tables: [] }, "externals.tables"],
    [{ externals: { tables: [{ ...table("auth"), extra: 1 }] }, tables: [] }, "extra"],
    [{ externals: { functions: [{ ...fn("auth"), signature: 1 }] }, tables: [] }, "signature"],
  ] as const) {
    assert.throws(
      () => Effect.runSync(decodeDatabaseSchema(bad)),
      (error: Error) => error.message.includes(path),
    );
  }
});

test("externals are exempt from UndeclaredNamespace", () => {
  assert.deepEqual(validateDatabase(external, "after"), []);
});

test("duplicate externals and duplicate external columns are reported", () => {
  const database: DatabaseSchema = {
    ...base,
    externals: {
      functions: [fn("auth"), fn("auth"), { ...fn("auth"), signature: ["text"] }],
      tables: [table("auth", ["id", "id"]), table("auth")],
    },
  };
  assert.deepEqual(
    validateDatabase(database, "after").map((item) => item.code),
    ["DuplicateColumn", "DuplicateExternal", "DuplicateExternal"],
  );
});

test("an external in a managed schema is refused", () => {
  const database: DatabaseSchema = {
    ...base,
    externals: { functions: [fn("public")], tables: [table("public")] },
  };
  assert.deepEqual(
    validateDatabase(database, "after").map(({ code, message }) => [code, message]),
    [
      [
        "ExternalInManagedNamespace",
        "External table public.users is in managed schema public; declare it with CREATE TABLE, or move it out of the managed scope",
      ],
      [
        "ExternalInManagedNamespace",
        "External function public.uid(integer) is in managed schema public; declare it with CREATE FUNCTION, or move it out of the managed scope",
      ],
    ],
  );
});

test("models that differ only in externals have no change", () => {
  for (const [before, after] of [
    [base, external],
    [external, base],
    [external, { ...external, externals: { tables: [table("auth", ["id", "email"])] } }],
  ] as const) {
    assert.deepEqual(Effect.runSync(diffDatabases(before, after)).changes, []);
  }
});

test("externalObjects lists each external once", () => {
  assert.deepEqual(
    externalObjects(base, external, external).map((item) => item.label),
    ["External table auth.users", "External function auth.uid(integer)"],
  );
});

test("checkManagedScope compares catalog names", () => {
  const model: DatabaseSchema = { namespaces: namespaces("public", "App"), tables: [] };
  assert.deepEqual(checkManagedScope(model, ["public", "App"]), []);
  assert.deepEqual(checkManagedScope(base, ["public"]), []);
  assert.deepEqual(
    checkManagedScope(model, ["public", "app"]).map(({ code, message }) => [code, message]),
    [
      [
        "UnmanagedSchema",
        "Schema App is created by the schema files but is not in managedSchemas; add it to managedSchemas or declare its objects external",
      ],
      ["ManagedSchemaNotCreated", "Schema app is in managedSchemas but no schema file creates it"],
    ],
  );
});

test("checkManagedScope defaults are byte-identical to the explicit PostgreSQL rules", () => {
  const model: DatabaseSchema = { namespaces: namespaces("public", "App"), tables: [] };
  for (const managed of [["public"], ["public", "App"], ["public", "app"], []]) {
    assert.deepEqual(
      checkManagedScope(model, managed, undefined),
      checkManagedScope(model, managed),
    );
    assert.deepEqual(
      checkManagedScope(model, managed, { noun: "Schema", predefined: ["public"] }),
      checkManagedScope(model, managed),
    );
  }
});

test("checkManagedScope rules fields default independently", () => {
  const model: DatabaseSchema = { namespaces: namespaces("public", "app"), tables: [] };
  // The noun alone keeps the predefined `public` exemption.
  assert.deepEqual(
    checkManagedScope(model, ["app"], { noun: "Database" }).map(({ code, message }) => [
      code,
      message,
    ]),
    [
      [
        "UnmanagedSchema",
        "Database public is created by the schema files but is not in managedSchemas; add it to managedSchemas or declare its objects external",
      ],
    ],
  );
  // The predefined list alone keeps the `Schema` noun.
  assert.deepEqual(
    checkManagedScope(model, ["app"], { predefined: [] }).map(({ code, message }) => [
      code,
      message,
    ]),
    [
      [
        "UnmanagedSchema",
        "Schema public is created by the schema files but is not in managedSchemas; add it to managedSchemas or declare its objects external",
      ],
    ],
  );
  // A listed name no file creates is exempt exactly when the rules predefine it: the noun alone
  // keeps the default predefined `["public"]`, while `predefined: []` removes the exemption and
  // keeps the default `Schema` noun.
  assert.deepEqual(checkManagedScope({ tables: [] }, ["public"], { noun: "Database" }), []);
  assert.deepEqual(
    checkManagedScope({ tables: [] }, ["public"], { predefined: [] }).map(({ code, message }) => [
      code,
      message,
    ]),
    [
      [
        "ManagedSchemaNotCreated",
        "Schema public is in managedSchemas but no schema file creates it",
      ],
    ],
  );
});

test("checkManagedScope with MySQL rules: no predefined names, Database noun", () => {
  const mysql = { noun: "Database", predefined: [] } as const;
  const created: DatabaseSchema = { namespaces: namespaces("app"), tables: [] };
  // Connection only: nothing created, so the empty list manages the connection database alone.
  assert.deepEqual(checkManagedScope({ tables: [] }, [], mysql), []);
  assert.deepEqual(checkManagedScope(created, ["app"], mysql), []);
  // A created database outside the list is unmanaged, with the Database noun.
  assert.deepEqual(
    checkManagedScope(created, [], mysql).map(({ code, message }) => [code, message]),
    [
      [
        "UnmanagedSchema",
        "Database app is created by the schema files but is not in managedSchemas; add it to managedSchemas or declare its objects external",
      ],
    ],
  );
  // A listed database must be created by a schema file.
  assert.deepEqual(
    checkManagedScope({ tables: [] }, ["app"], mysql).map(({ code, message }) => [code, message]),
    [
      [
        "ManagedSchemaNotCreated",
        "Database app is in managedSchemas but no schema file creates it",
      ],
    ],
  );
  // `public` has no exemption without the PostgreSQL rules, created or listed.
  assert.deepEqual(
    checkManagedScope({ namespaces: namespaces("public"), tables: [] }, [], mysql).map(
      ({ code }) => code,
    ),
    ["UnmanagedSchema"],
  );
  assert.deepEqual(
    checkManagedScope({ tables: [] }, ["public"], mysql).map(({ code, message }) => [
      code,
      message,
    ]),
    [
      [
        "ManagedSchemaNotCreated",
        "Database public is in managedSchemas but no schema file creates it",
      ],
    ],
  );
  // Names stay case-sensitive catalog names.
  assert.deepEqual(
    checkManagedScope(created, ["App"], mysql).map(({ code }) => code),
    ["UnmanagedSchema", "ManagedSchemaNotCreated"],
  );
});
