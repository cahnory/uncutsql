// MYF-03 S2a: external tables are a MySQL-only capability in this roadmap. MariaDB's grammar
// refuses `DECLARE EXTERNAL TABLE` (grammar.test.ts); the model refuses it too, so a caller that
// bypasses the grammar hook and hands the model a declaration AST directly is still refused.
// MYF-03 S3: the shared writer and canonical paths refuse a model with nonempty externals under
// MariaDB's closed profile, and lowering still refuses it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";
import { MigrationPlanError } from "@uncutsql/mysql";
import type { DeclareExternalTable } from "@uncutsql/mysql";

import {
  canonicalDatabaseSchema,
  fromDatabaseSchema,
  lowerMigration,
  toDatabaseSchema,
} from "../src/index.ts";
import { mariadbModelProfile } from "../src/model.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

/** A declaration AST, qualified by `database` when one is given, as a bypassing caller builds it. */
const declaration = (database?: string): DeclareExternalTable => ({
  _tag: "DeclareExternalTable",
  ...(database === undefined ? {} : { database }),
  elements: [{ _tag: "Column", name: "id", type: { name: "int" } }],
  name: "t",
});

test("the profile closes external tables", () => {
  assert.equal(mariadbModelProfile.supportsExternalTables, false);
});

test("the model refuses a declaration AST handed to it directly", () => {
  for (const ast of [declaration("app"), declaration()]) {
    const result = run(Effect.result(toDatabaseSchema([ast])));
    assert.ok(Result.isFailure(result), "the declaration is accepted");
    const diagnostics = (result.failure as SchemaDiffError).diagnostics;
    assert.deepEqual(
      diagnostics.map(({ code, statement, table }) => ({ code, statement, table })),
      [
        {
          code: "UnsupportedExternal",
          statement: 0,
          table: ast.database === undefined ? { name: "t" } : { name: "t", schema: "app" },
        },
      ],
    );
    assert.match(
      diagnostics[0]!.message,
      /DECLARE EXTERNAL TABLE (app\.)?t is not supported yet by the MariaDB model/,
    );
  }
});

/** A valid external table model, as a JSON-restored caller hands it over. */
const external: DatabaseSchema = {
  externals: {
    tables: [
      {
        columns: [{ constraints: [], dataType: { name: "int" }, key: "id", name: "id" }],
        constraints: [{ kind: "PrimaryKey", properties: { columns: ["id"] } }],
        identity: { name: "users", schema: "auth" },
        name: "users",
        options: {},
      },
    ],
  },
  namespaces: [],
  tables: [],
};

const refusal =
  "External table auth.users cannot be written: the MariaDB subset has no external objects yet";

test("fromDatabaseSchema refuses external tables by name (MYF-03 S3)", () => {
  const result = run(Effect.result(fromDatabaseSchema(external)));
  assert.ok(Result.isFailure(result), "the model is accepted");
  assert.equal(result.failure.message, refusal);
});

test("canonicalDatabaseSchema refuses external tables by name (MYF-03 S3)", () => {
  const pair = { charset: "utf8mb4", collation: "utf8mb4_uca1400_ai_ci" };
  const result = run(
    Effect.result(canonicalDatabaseSchema(external, { connection: pair, server: pair })),
  );
  assert.ok(Result.isFailure(result), "the model is accepted");
  assert.equal(result.failure.message, refusal);
});

test("lowerMigration still refuses external tables (MYF-03 S3)", () => {
  const result = run(Effect.result(lowerMigration({ procedures: [] }, external, external)));
  assert.ok(Result.isFailure(result), "the migration lowers");
  assert.ok(result.failure instanceof MigrationPlanError);
  assert.deepEqual(
    result.failure.diagnostics.map(({ code, table }) => ({ code, table })),
    [{ code: "UnsupportedExternal", table: { name: "users", schema: "auth" } }],
  );
});

// Review turn 8: the shared external-validation gateway runs before the capability refusal, so
// unsupported objects are refused by name and malformed shapes fail as EncodeError — never a
// defect, never a silent drop — in fromDatabaseSchema and canonicalDatabaseSchema alike.

const pair = { charset: "utf8mb4", collation: "utf8mb4_uca1400_ai_ci" };
const defaults = { connection: pair, server: pair };

const bothRefuse = (model: DatabaseSchema, pattern: RegExp): void => {
  const results: Result.Result<unknown, Error>[] = [
    run(Effect.result(fromDatabaseSchema(model))),
    run(Effect.result(canonicalDatabaseSchema(model, defaults))),
  ];
  for (const result of results) {
    assert.ok(Result.isFailure(result), "the model is accepted");
    assert.match(result.failure.message, pattern);
  }
};

test("valid unsupported externals are refused by name in from and canonical (review turn 8)", () => {
  const fn = { definition: {}, identity: { name: "f", schema: "auth" }, name: "f", signature: [] };
  bothRefuse(
    { externals: { functions: [fn] }, namespaces: [], tables: [] },
    /External function auth\.f\(\) cannot be written: the MariaDB subset has no external functions yet/,
  );
  bothRefuse(
    { externals: { extensions: [{ name: "hstore" }] }, namespaces: [], tables: [] },
    /Extension hstore cannot be written: the MariaDB subset has no extensions yet/,
  );
  bothRefuse(
    {
      externals: { enums: [{ identity: { name: "s", schema: "app" }, name: "s", values: ["a"] }] },
      namespaces: [],
      tables: [],
    },
    /UnsupportedEnum: External enum app\.s cannot be written: the MariaDB subset has no enum types yet/,
  );
});

test("malformed externals fail as EncodeError, never a defect (review turn 8)", () => {
  const shapes: DatabaseSchema[] = [
    { externals: { tables: [null as never] }, namespaces: [], tables: [] },
    { externals: { tables: {} as never }, namespaces: [], tables: [] },
    { externals: { functions: [{} as never] }, namespaces: [], tables: [] },
    { externals: null as never, namespaces: [], tables: [] },
  ];
  for (const model of shapes) {
    const results: Result.Result<unknown, Error>[] = [
      run(Effect.result(fromDatabaseSchema(model))),
      run(Effect.result(canonicalDatabaseSchema(model, defaults))),
    ];
    for (const result of results) {
      assert.ok(Result.isFailure(result), "the model is accepted");
      assert.ok(result.failure instanceof Error);
      assert.match(result.failure.message, /malformed externals/);
    }
  }
});

test("repeated key columns and unknown keys are refused before the capability refusal (review turn 8)", () => {
  const repeated: DatabaseSchema = {
    externals: {
      tables: [
        {
          columns: [{ constraints: [], dataType: { name: "int" }, key: "id", name: "id" }],
          constraints: [{ kind: "PrimaryKey", properties: { columns: ["id", "id"] } }],
          identity: { name: "users", schema: "auth" },
          name: "users",
          options: {},
        },
      ],
    },
    namespaces: [],
    tables: [],
  };
  bothRefuse(repeated, /has a key naming the column id more than once/);
  bothRefuse(
    {
      externals: { futureObjects: [], tables: [] },
      namespaces: [],
      tables: [],
    } as unknown as DatabaseSchema,
    /malformed externals: unknown key "futureObjects"/,
  );
});

// Review turn 9: the case-aware external/namespace scope check is MySQL's and runs only for open
// profiles. Under MariaDB's closed profile a case-variant managed namespace changes nothing: the
// capability refusal by name is unchanged, in from and canonical alike, in both spelling
// directions.
const scopedExternal = (schema: string, managed: string): DatabaseSchema => ({
  externals: {
    tables: [
      {
        columns: [{ constraints: [], dataType: { name: "int" }, key: "id", name: "id" }],
        constraints: [{ kind: "PrimaryKey", properties: { columns: ["id"] } }],
        identity: { name: "users", schema },
        name: "users",
        options: {},
      },
    ],
  },
  namespaces: [{ identity: { name: managed }, name: managed, options: {} }],
  tables: [],
});

test("a case-variant managed namespace changes nothing under the closed profile (review turn 9)", () => {
  for (const [schema, managed] of [
    ["auth", "Auth"],
    ["Auth", "auth"],
  ] as const) {
    const model = scopedExternal(schema, managed);
    for (const value of [model, JSON.parse(JSON.stringify(model)) as DatabaseSchema]) {
      const results: Result.Result<unknown, Error>[] = [
        run(Effect.result(fromDatabaseSchema(value))),
        run(Effect.result(canonicalDatabaseSchema(value, defaults))),
      ];
      for (const result of results) {
        assert.ok(Result.isFailure(result), "the model is accepted");
        assert.equal(
          result.failure.message,
          `External table ${schema}.users cannot be written: the MariaDB subset has no external objects yet`,
        );
        assert.doesNotMatch(result.failure.message, /spellings differ only by case/);
      }
    }
  }
});
